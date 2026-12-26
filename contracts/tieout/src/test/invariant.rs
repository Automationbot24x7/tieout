//! Random sequences of every call, checked against an independent model.
//!
//! The model below re-implements the accounting rules, and the journal hash,
//! in plain Rust. After every step the contract's books and journal hash must
//! equal the model's, the token balance must equal the books, the treasury
//! must hold exactly what was swept, and the seller must have paid exactly
//! what credit notes gave back. At the end the lockbox must list every
//! invoice, every proposal that waits and every journal entry.

extern crate std;

use super::{mux, World};
use crate::{Error, InvoiceStatus, Terms};
use soroban_sdk::{
    testutils::Ledger as _, token::StellarAssetClient, vec, Address, Bytes, BytesN, Env,
};
use std::vec::Vec;

const SEQUENCES: u64 = 1_000;
const STEPS: u32 = 28;
/// What the seller has in a wallet of their own to begin with.
const SELLER_HAS: i128 = 1_000_000;

/// xorshift64*: small, deterministic, and good enough to mix call orders.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn amount(&mut self, max: u64) -> i128 {
        (1 + self.below(max)) as i128
    }
}

struct ModelInvoice {
    amount: i128,
    paid: i128,
    credited: i128,
    cancelled: bool,
    /// Sent to the invoice address and not yet collected.
    waiting: i128,
    address: Address,
}

impl ModelInvoice {
    fn due(&self) -> i128 {
        if self.cancelled {
            0
        } else {
            self.amount - self.credited - self.paid
        }
    }
    fn status(&self) -> InvoiceStatus {
        match (self.cancelled, self.due(), self.paid) {
            (true, ..) => InvoiceStatus::Cancelled,
            (_, 0, _) => InvoiceStatus::Paid,
            (.., 0) => InvoiceStatus::Open,
            _ => InvoiceStatus::Partial,
        }
    }
}

struct Model {
    env: Env,
    invoices: Vec<ModelInvoice>,
    /// Credit left on each receipt, in receipt order.
    receipts: Vec<i128>,
    applied: i128,
    credits: i128,
    parked: i128,
    reserved: i128,
    shortfall: i128,
    swept: i128,
    /// Paid in by the seller for credit notes.
    given_back: i128,
    /// Balance changes the contract has not seen yet: stray transfers in,
    /// clawbacks out. The next successful call books the net.
    drift: i128,
    /// How much of a token that is not the lockbox's own it has passed on.
    strange: i128,
    /// Proposals awaiting the checker: evidence number, invoice index, amount.
    pending: Vec<(u8, usize, i128)>,
    evidence: u8,
    requests: u64,
    /// Refund requests that went through: receipt, whether the seller asked, number.
    used: Vec<(u64, bool, u64)>,
    /// The journal: kind, reference, amount, applied, time.
    entries: Vec<(u8, u64, i128, i128, u64)>,
    hash: [u8; 32],
}

impl Model {
    fn new(env: &Env) -> Self {
        Model {
            env: env.clone(),
            invoices: Vec::new(),
            receipts: Vec::new(),
            applied: 0,
            credits: 0,
            parked: 0,
            reserved: 0,
            shortfall: 0,
            swept: 0,
            given_back: 0,
            drift: 0,
            strange: 0,
            pending: Vec::new(),
            evidence: 0,
            requests: 0,
            used: Vec::new(),
            entries: Vec::new(),
            hash: [0; 32],
        }
    }

    /// One journal entry: 49 bytes, hashed onto the last hash and a number.
    fn note(&mut self, kind: u8, reference: u64, amount: i128, applied: i128) {
        let time = self.env.ledger().timestamp();
        self.entries.push((kind, reference, amount, applied, time));
        let mut b = Bytes::from_array(&self.env, &self.hash);
        b.extend_from_array(&(self.entries.len() as u64).to_be_bytes());
        b.push_back(kind);
        b.extend_from_array(&reference.to_be_bytes());
        b.extend_from_array(&amount.to_be_bytes());
        b.extend_from_array(&applied.to_be_bytes());
        b.extend_from_array(&time.to_be_bytes());
        self.hash = self.env.crypto().sha256(&b).to_array();
    }

    /// The shortfall once the next call has booked any clawback.
    fn shortfall_once_booked(&self) -> i128 {
        self.shortfall + (-self.drift).max(0)
    }

    /// What every successful state-changing call does first.
    fn book(&mut self) {
        let drift = core::mem::take(&mut self.drift);
        if drift > 0 {
            self.parked += drift;
            self.note(6, 0, drift, 0);
        } else if drift < 0 {
            self.shortfall -= drift;
            self.note(7, 0, -drift, 0);
        }
    }

    fn receive(&mut self, i: usize, kind: u8, got: i128) {
        let applied = got.min(self.invoices[i].due());
        self.invoices[i].paid += applied;
        self.applied += applied;
        self.credits += got - applied;
        self.receipts.push(got - applied);
        self.note(kind, i as u64 + 1, got, applied);
    }
}

fn evidence(w: &World, n: u8) -> BytesN<32> {
    BytesN::from_array(&w.env, &[n; 32])
}

fn check(w: &World, m: &Model) {
    let s = w.lockbox.status();
    let b = &s.books;
    assert_eq!(
        (
            b.applied,
            b.credits,
            b.parked,
            b.reserved,
            b.shortfall,
            b.swept,
            b.given_back
        ),
        (
            m.applied,
            m.credits,
            m.parked,
            m.reserved,
            m.shortfall,
            m.swept,
            m.given_back
        ),
    );
    assert_eq!(
        (s.unbooked, s.shortfall),
        (m.drift.max(0), m.shortfall_once_booked())
    );
    // The money rule, from the token's own balance and the model's books:
    // what the lockbox holds is what the model says it tracks, less what was
    // clawed back, plus whatever has arrived or left since the last call.
    assert_eq!(
        w.balance(&w.id()),
        m.applied + m.credits + m.parked + m.reserved - m.shortfall + m.drift
    );
    assert_eq!(s.balance, w.balance(&w.id()));
    assert_eq!(w.balance(&w.treasury), b.swept);
    assert_eq!(w.balance(&w.seller), SELLER_HAS - b.given_back);
    // What the invoices were paid is in the lockbox or in the treasury, but
    // for what the seller has given back.
    let paid: i128 = m.invoices.iter().map(|i| i.paid).sum();
    assert_eq!(paid, b.applied + b.swept - b.given_back);
    assert_eq!(b.receipts as usize, m.receipts.len());
    assert_eq!(b.invoices as usize, m.invoices.len());
    assert_eq!(b.entries as usize, m.entries.len());
    assert_eq!(b.journal.to_array(), m.hash);
}

fn run(seed: u64) {
    let w = World::new();
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let mut m = Model::new(&w.env);
    let payers = [
        w.funded(1_000_000),
        w.funded(1_000_000),
        w.funded(1_000_000),
    ];
    w.asset.mint(&w.seller, &SELLER_HAS);
    let other = w
        .env
        .register_stellar_asset_contract_v2(w.maker.clone())
        .address();
    let other = StellarAssetClient::new(&w.env, &other);

    for _ in 0..STEPS {
        w.env.ledger().with_mut(|l| l.timestamp += rng.below(9_000));
        let payer = &payers[rng.below(3) as usize];
        let pick = |rng: &mut Rng, m: &Model| rng.below(m.invoices.len().max(1) as u64) as usize;
        match rng.below(19) {
            // create an invoice, or two in one call, sometimes for a pooled customer
            0 | 1 => {
                let first = m.invoices.len() as u64 + 1;
                let mut list = vec![&w.env];
                for invoice in first..=first + rng.below(2) {
                    let sub = if rng.below(2) == 0 {
                        Some(rng.next())
                    } else {
                        None
                    };
                    list.push_back(Terms {
                        invoice,
                        amount: rng.amount(1_000),
                        customer: mux(payer, sub),
                    });
                }
                let addresses = if list.len() == 1 {
                    let t = list.get_unchecked(0);
                    vec![
                        &w.env,
                        w.lockbox.create_invoice(&t.invoice, &t.amount, t.customer),
                    ]
                } else {
                    w.lockbox.create_many(&list)
                };
                m.book();
                for (terms, address) in list.iter().zip(addresses.iter()) {
                    m.invoices.push(ModelInvoice {
                        amount: terms.amount,
                        paid: 0,
                        credited: 0,
                        cancelled: false,
                        waiting: 0,
                        address,
                    });
                }
            }
            // pay link
            2 | 3 if !m.invoices.is_empty() => {
                let i = pick(&mut rng, &m);
                let amount = rng.amount(1_500);
                w.lockbox.pay(payer, &(i as u64 + 1), &amount, &None);
                m.book();
                m.receive(i, 1, amount);
            }
            // plain transfer to an invoice address
            4 | 5 if !m.invoices.is_empty() => {
                let i = pick(&mut rng, &m);
                let amount = rng.amount(1_500);
                w.token.transfer(payer, &m.invoices[i].address, &amount);
                m.invoices[i].waiting += amount;
            }
            // collect one
            6 if !m.invoices.is_empty() => {
                let i = pick(&mut rng, &m);
                let waiting = m.invoices[i].waiting;
                let result = w.lockbox.try_collect(&(i as u64 + 1));
                if waiting > 0 {
                    assert_eq!(result, Ok(Ok(waiting)));
                    m.book();
                    m.invoices[i].waiting = 0;
                    m.receive(i, 2, waiting);
                } else {
                    assert!(result.is_err());
                }
            }
            // collect several
            7 if !m.invoices.is_empty() => {
                let picks = [pick(&mut rng, &m), pick(&mut rng, &m), pick(&mut rng, &m)];
                let ids = vec![
                    &w.env,
                    picks[0] as u64 + 1,
                    picks[1] as u64 + 1,
                    picks[2] as u64 + 1,
                ];
                w.lockbox.collect_many(&ids);
                m.book();
                for i in picks {
                    let waiting = core::mem::take(&mut m.invoices[i].waiting);
                    if waiting > 0 {
                        m.receive(i, 2, waiting);
                    }
                }
            }
            // stray money straight to the lockbox
            8 => {
                let amount = rng.amount(50);
                w.token.transfer(payer, w.id(), &amount);
                m.drift += amount;
            }
            // sweep: nothing leaves during a shortfall
            9 => {
                let result = w.lockbox.try_sweep();
                if m.applied > 0 && m.shortfall_once_booked() == 0 {
                    assert_eq!(result, Ok(Ok(m.applied)));
                    m.book();
                    let amount = core::mem::take(&mut m.applied);
                    m.swept += amount;
                    m.note(5, 0, amount, 0);
                } else {
                    assert!(result.is_err());
                }
            }
            // refund part of a receipt's credit to its recorded recipient
            10 if !m.receipts.is_empty() => {
                let n = rng.below(m.receipts.len() as u64) as usize;
                let credit = m.receipts[n];
                if credit > 0 {
                    // Sometimes ask for more than is owed: only that is sent.
                    let asked = rng.amount(credit as u64 + credit as u64 / 2 + 1);
                    let amount = asked.min(credit);
                    let receipt = n as u64 + 1;
                    let r = w.lockbox.receipt(&receipt);
                    // Sometimes the recipient asks, not the seller. Each has
                    // its own request numbers, so both can use the same one.
                    let by_seller = rng.below(3) > 0;
                    let caller = if by_seller {
                        w.seller.clone()
                    } else {
                        r.refund_to.clone()
                    };
                    m.requests += rng.below(2);
                    let request = (receipt, by_seller, m.requests);
                    let result = w.lockbox.try_refund(
                        &caller,
                        &receipt,
                        &m.requests,
                        &asked,
                        mux(&r.refund_to, r.refund_id),
                    );
                    if m.used.contains(&request) {
                        // A number this caller already used on this receipt.
                        assert_eq!(result, Err(Ok(Error::RequestUsed)));
                        check(&w, &m);
                        continue;
                    }
                    if m.shortfall_once_booked() == 0 {
                        assert_eq!(result, Ok(Ok(amount)));
                        m.used.push(request);
                        m.book();
                        m.receipts[n] -= amount;
                        m.credits -= amount;
                        m.note(4, receipt, amount, 0);
                    } else {
                        assert!(result.is_err());
                    }
                }
            }
            // propose releasing parked money
            11 if !m.invoices.is_empty() => {
                let i = pick(&mut rng, &m);
                w.lockbox.park();
                m.book();
                if m.parked > 0 {
                    let amount = rng.amount(m.parked as u64);
                    m.evidence += 1;
                    w.lockbox
                        .propose(&evidence(&w, m.evidence), &0, &(i as u64 + 1), &amount);
                    m.parked -= amount;
                    m.reserved += amount;
                    m.pending.push((m.evidence, i, amount));
                }
            }
            // the oldest proposal is approved, rejected or withdrawn
            12 if !m.pending.is_empty() => {
                let (ev, i, amount) = m.pending.remove(0);
                let ev = evidence(&w, ev);
                let due = m.invoices[i].due();
                let decision = rng.below(4);
                let id = i as u64 + 1;
                // An approval naming other terms than the proposal's does nothing.
                assert_eq!(
                    w.lockbox.try_approve(&ev, &0, &id, &(amount + 1)),
                    Err(Ok(Error::ProposalChanged))
                );
                if due == 0 {
                    assert!(w.lockbox.try_approve(&ev, &0, &id, &amount).is_err());
                }
                if due > 0 && decision < 2 {
                    w.lockbox.approve(&ev, &0, &id, &amount);
                    m.book();
                    // Capped at what is owed; the rest goes back to parked.
                    let released = amount.min(due);
                    m.reserved -= amount;
                    m.parked += amount - released;
                    m.receive(i, 3, released);
                } else {
                    if decision == 3 {
                        w.lockbox.withdraw(&ev, &0);
                    } else {
                        w.lockbox.reject(&ev, &0);
                    }
                    m.book();
                    m.reserved -= amount;
                    m.parked += amount;
                }
            }
            // the issuer claws some of the lockbox's balance back
            13 => {
                let held = w.balance(&w.id());
                if held > 0 {
                    let amount = rng.amount(held.min(60) as u64);
                    w.asset.clawback(&w.id(), &amount);
                    m.drift -= amount;
                }
            }
            // someone covers part of the shortfall
            14 => {
                let missing = m.shortfall_once_booked();
                if missing > 0 {
                    // Sometimes offer more than is missing: only that is taken.
                    let amount = rng.amount(missing as u64);
                    let offered = amount + (rng.below(3) / 2) as i128 * (missing - amount + 5);
                    let amount = offered.min(missing);
                    let held = w.balance(payer);
                    assert_eq!(w.lockbox.cover(payer, &offered), amount);
                    assert_eq!(w.balance(payer), held - amount);
                    m.book();
                    m.shortfall -= amount;
                    m.note(8, 0, amount, 0);
                } else {
                    assert!(w.lockbox.try_cover(payer, &1).is_err());
                }
            }
            // money sent for terms nobody recorded is sent back, books untouched
            15 => {
                let id = 1_000 + rng.below(3);
                let amount = rng.amount(500);
                let sent = rng.amount(500);
                let address = w.lockbox.derive_address(&id, &amount, mux(payer, None));
                w.token.transfer(payer, &address, &sent);
                let held = w.balance(payer);
                let back = w
                    .lockbox
                    .rescue(&id, &amount, mux(payer, None), &w.token.address);
                m.book();
                assert_eq!((back, w.balance(payer)), (sent, held + sent));
                // A recorded invoice's own payment never leaves this way.
                if !m.invoices.is_empty() {
                    let i = pick(&mut rng, &m);
                    let inv = w.lockbox.invoice(&(i as u64 + 1));
                    assert_eq!(
                        w.lockbox.try_rescue(
                            &(i as u64 + 1),
                            &inv.amount,
                            mux(&inv.customer, inv.customer_id),
                            &w.token.address
                        ),
                        Err(Ok(Error::WrongToken))
                    );
                }
            }
            // take something off an invoice; what was paid for it is owed back
            16 if !m.invoices.is_empty() => {
                let i = pick(&mut rng, &m);
                let id = i as u64 + 1;
                let inv = &m.invoices[i];
                let left = inv.amount - inv.credited;
                // Sometimes one more than there is to take off.
                let more = rng.amount(left as u64 + 1);
                let total = inv.credited + more;
                let credit = more - more.min(inv.due());
                let possible = more <= left && credit <= inv.paid;
                // The seller allows for exactly that, for one less, or for more.
                let limit = credit - 1 + rng.below(3) as i128 * rng.amount(200);
                let result = w.lockbox.try_credit_note(&id, &total, &limit);
                if !possible {
                    assert_eq!(result, Err(Ok(Error::InvalidAmount)));
                } else if limit < credit {
                    assert_eq!(result, Err(Ok(Error::LimitExceeded)));
                } else {
                    assert_eq!(result, Ok(Ok(credit)));
                    m.book();
                    let inv = &mut m.invoices[i];
                    inv.credited = total;
                    inv.paid -= credit;
                    inv.cancelled |= total == inv.amount;
                    if credit > 0 {
                        m.credits += credit;
                        m.given_back += credit;
                        m.receipts.push(credit);
                        m.note(9, id, credit, 0);
                    }
                }
            }
            // another token arrives by mistake and goes to the treasury
            17 => {
                let amount = rng.below(3) as i128;
                other.mint(&w.id(), &amount);
                let result = w.lockbox.try_sweep_other(&other.address);
                if amount > 0 {
                    assert_eq!(result, Ok(Ok(amount)));
                    m.book();
                    m.strange += amount;
                } else {
                    assert_eq!(result, Err(Ok(Error::NothingToSweep)));
                }
                assert_eq!(other.balance(&w.treasury), m.strange);
            }
            // cancel, or close the period
            _ if !m.invoices.is_empty() => {
                let i = pick(&mut rng, &m);
                if rng.below(2) == 0 {
                    // Cancelling collects what already waits at the address.
                    // If that pays the invoice off there is nothing to cancel.
                    let waiting = m.invoices[i].waiting;
                    let open = m.invoices[i].due() > waiting;
                    assert_eq!(w.lockbox.try_cancel_invoice(&(i as u64 + 1)).is_ok(), open);
                    if open {
                        m.book();
                        if waiting > 0 {
                            m.invoices[i].waiting = 0;
                            m.receive(i, 2, waiting);
                        }
                        m.invoices[i].cancelled = true;
                    }
                } else {
                    let result = w.lockbox.try_close();
                    let allowed = m.reserved == 0 && m.shortfall_once_booked() == 0;
                    assert_eq!(result.is_ok(), allowed);
                    if allowed {
                        m.book();
                        let snapshot = result.unwrap().unwrap();
                        assert_eq!(snapshot.journal.to_array(), m.hash);
                    }
                }
            }
            _ => {}
        }
        check(&w, &m);
    }

    // Every invoice agrees with the model, and no invoice is over-applied.
    for (i, mi) in m.invoices.iter().enumerate() {
        let inv = w.lockbox.invoice(&(i as u64 + 1));
        assert_eq!((inv.paid, inv.credited), (mi.paid, mi.credited));
        assert!(inv.paid + inv.credited <= inv.amount);
        assert_eq!(inv.status, mi.status());
        assert_eq!(w.lockbox.uncollected(&(i as u64 + 1)), mi.waiting);
    }
    // Every receipt's remaining credit agrees, and they sum to the credits bucket.
    let mut total = 0;
    for (n, credit) in m.receipts.iter().enumerate() {
        assert_eq!(w.lockbox.receipt(&(n as u64 + 1)).credit, *credit);
        total += credit;
    }
    assert_eq!(total, w.lockbox.status().books.credits);
    // And whoever has seen nothing of all this can read it back.
    let listed: Vec<u64> = w.lockbox.invoices(&0).iter().collect();
    assert!(listed.into_iter().eq(1..=m.invoices.len() as u64));
    let waiting = w.lockbox.proposals().iter();
    let waiting: Vec<_> = waiting.map(|p| (p.tx, p.invoice, p.amount)).collect();
    let pending = m.pending.iter();
    let pending: Vec<_> = pending
        .map(|(n, i, amount)| (evidence(&w, *n), *i as u64 + 1, *amount))
        .collect();
    assert_eq!(waiting, pending);
    assert_eq!(w.journal(), m.entries);
}

// Four tests so the sequences run on four threads.
fn quarter(n: u64) {
    for seed in (n * SEQUENCES / 4 + 1)..=((n + 1) * SEQUENCES / 4) {
        run(seed);
    }
}

#[test]
fn the_money_rule_holds_over_random_sequences_1() {
    quarter(0);
}

#[test]
fn the_money_rule_holds_over_random_sequences_2() {
    quarter(1);
}

#[test]
fn the_money_rule_holds_over_random_sequences_3() {
    quarter(2);
}

#[test]
fn the_money_rule_holds_over_random_sequences_4() {
    quarter(3);
}
