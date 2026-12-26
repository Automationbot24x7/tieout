//! One test for each thing the second independent review found (see
//! `docs/REVIEWS.md`), so that none of them can come back unnoticed.

extern crate std;

use super::{mux, World};
use crate::{Error, InvoiceStatus, Terms, TieOut, DAY, KEEP};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Deployer as _, Ledger as _},
    vec, Address, Vec,
};

#[test]
fn the_checker_approves_exactly_the_proposal_it_looked_at() {
    let w = World::new();
    let c = w.funded(1_000);
    w.lockbox.create_invoice(&4, &250, mux(&c, None));
    w.lockbox.create_invoice(&5, &250, mux(&c, None));
    w.token.transfer(&c, w.id(), &250);
    let ev = w.evidence(1);

    // The checker looks at a proposal of 100 for invoice 4. Before its
    // approval lands, the maker withdraws that and proposes 250 for invoice 5
    // under the same evidence.
    w.lockbox.propose(&ev, &0, &4, &100);
    w.lockbox.withdraw(&ev, &0);
    w.lockbox.propose(&ev, &0, &5, &250);

    assert_eq!(
        w.lockbox.try_approve(&ev, &0, &4, &100),
        Err(Ok(Error::ProposalChanged))
    );
    assert_eq!(
        w.lockbox.try_approve(&ev, &0, &5, &100),
        Err(Ok(Error::ProposalChanged))
    );
    assert_eq!(w.lockbox.invoice(&4).paid + w.lockbox.invoice(&5).paid, 0);
    assert_eq!(w.lockbox.status().books.reserved, 250);

    // Only an approval naming what is actually proposed goes through.
    w.lockbox.approve(&ev, &0, &5, &250);
    assert_eq!(w.lockbox.invoice(&5).status, InvoiceStatus::Paid);
    w.assert_tied_out();
}

#[test]
fn money_sent_for_terms_nobody_recorded_goes_back_to_the_customer_those_terms_name() {
    let w = World::new();
    let buyer = w.funded(1_000);
    let thief = Address::generate(&w.env);
    // The seller recorded invoice 9 for 120. The buyer was given, or worked
    // out, the address for 100 instead, and paid it.
    w.lockbox.create_invoice(&9, &120, mux(&buyer, None));
    let wrong = w.lockbox.derive_address(&9, &100, mux(&buyer, None));
    assert_ne!(wrong, w.lockbox.invoice_address(&9));
    w.token.transfer(&buyer, &wrong, &100);
    // And paid an invoice number that was never recorded at all.
    let unknown = w.lockbox.derive_address(&77, &50, mux(&buyer, Some(3)));
    w.token.transfer(&buyer, &unknown, &50);

    // Neither is a payment: nothing can collect it.
    assert_eq!(w.lockbox.try_collect(&9), Err(Ok(Error::NothingToCollect)));
    assert_eq!(w.lockbox.try_collect(&77), Err(Ok(Error::InvoiceNotFound)));

    // Nobody signs anything from here: anyone may send the money back.
    w.env.set_auths(&[]);
    let token = &w.token.address;
    // Naming another recipient names another address, which is empty.
    assert_eq!(
        w.lockbox.try_rescue(&9, &100, mux(&thief, None), token),
        Err(Ok(Error::NothingToCollect))
    );
    assert_eq!(
        w.lockbox.try_rescue(&77, &50, mux(&buyer, None), token),
        Err(Ok(Error::NothingToCollect))
    );
    assert_eq!(
        w.lockbox.try_rescue(&9, &100, mux(&w.id(), None), token),
        Err(Ok(Error::InvalidAddress))
    );
    assert_eq!(w.lockbox.rescue(&9, &100, mux(&buyer, None), token), 100);
    assert_eq!(w.lockbox.rescue(&77, &50, mux(&buyer, Some(3)), token), 50);
    assert_eq!(w.balance(&buyer), 1_000);
    assert_eq!(w.balance(&thief), 0);

    // The books never saw any of it.
    let s = w.lockbox.status();
    assert_eq!((s.balance, s.books.entries, s.books.receipts), (0, 0, 0));
    w.assert_tied_out();
}

#[test]
fn a_real_payment_is_never_sent_back() {
    let w = World::new();
    let buyer = w.funded(1_000);
    let address = w.lockbox.create_invoice(&9, &120, mux(&buyer, None));
    w.token.transfer(&buyer, &address, &120);

    assert_eq!(
        w.lockbox
            .try_rescue(&9, &120, mux(&buyer, None), &w.token.address),
        Err(Ok(Error::WrongToken))
    );
    assert_eq!(w.lockbox.collect(&9), 120);
    assert_eq!(w.lockbox.invoice(&9).status, InvoiceStatus::Paid);

    // Money sent to a cancelled invoice's address is not sent back this way
    // either. It is collected, and all of it is credit owed to the buyer.
    let cancelled = w.lockbox.create_invoice(&10, &80, mux(&buyer, None));
    w.lockbox.cancel_invoice(&10);
    w.token.transfer(&buyer, &cancelled, &80);
    assert_eq!(
        w.lockbox
            .try_rescue(&10, &80, mux(&buyer, None), &w.token.address),
        Err(Ok(Error::WrongToken))
    );
    assert_eq!(w.lockbox.collect(&10), 80);
    let books = w.lockbox.status().books;
    assert_eq!((books.applied, books.credits), (120, 80));
    w.assert_tied_out();
}

#[test]
fn an_address_emptied_before_its_invoice_was_recorded_still_collects() {
    let w = World::new();
    let buyer = w.funded(1_000);
    // The buyer pays before the seller has recorded the invoice, and someone
    // sends the money back. That deploys the collector at the address.
    let address = w.lockbox.derive_address(&9, &120, mux(&buyer, None));
    w.token.transfer(&buyer, &address, &120);
    w.lockbox
        .rescue(&9, &120, mux(&buyer, None), &w.token.address);

    // The seller records the invoice and the buyer pays again.
    assert_eq!(
        w.lockbox.create_invoice(&9, &120, mux(&buyer, None)),
        address
    );
    assert!(w.lockbox.invoice(&9).collector);
    w.token.transfer(&buyer, &address, &120);
    assert_eq!(w.lockbox.collect(&9), 120);
    assert_eq!(w.lockbox.invoice(&9).status, InvoiceStatus::Paid);
    w.assert_tied_out();
}

#[test]
fn covering_just_after_someone_elses_part_cover_still_clears_the_shortfall() {
    let w = World::new();
    let a = w.funded(1_000);
    let pest = w.funded(10);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &100, &None);
    w.asset.clawback(&w.id(), &40);

    // The seller is about to cover all 40. Someone covers 1 first.
    assert_eq!(w.lockbox.cover(&pest, &1), 1);
    let before = w.balance(&a);
    assert_eq!(w.lockbox.cover(&a, &40), 39);
    assert_eq!(w.balance(&a), before - 39);

    assert_eq!(w.lockbox.sweep(), 100);
    w.assert_tied_out();
}

#[test]
fn seller_and_recipient_each_have_their_own_refund_request_numbers() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    let receipt = w.lockbox.pay(&a, &1, &160, &None);

    // The recipient uses request number 5 for one unit of its own credit.
    assert_eq!(w.lockbox.refund(&a, &receipt, &5, &1, mux(&a, None)), 1);
    // The seller's request 5 on the same receipt is a different request.
    assert_eq!(
        w.lockbox
            .refund(&w.seller, &receipt, &5, &20, mux(&a, None)),
        20
    );
    // Each one's own retry is still refused.
    assert_eq!(
        w.lockbox
            .try_refund(&w.seller, &receipt, &5, &20, mux(&a, None)),
        Err(Ok(Error::RequestUsed))
    );
    assert_eq!(
        w.lockbox.try_refund(&a, &receipt, &5, &1, mux(&a, None)),
        Err(Ok(Error::RequestUsed))
    );
    assert_eq!(w.lockbox.receipt(&receipt).credit, 39);
    w.assert_tied_out();
}

#[test]
fn a_transfer_backs_releases_only_up_to_the_amount_first_approved() {
    let w = World::new();
    let c = w.funded(1_000);
    w.lockbox.create_invoice(&4, &250, mux(&c, None));
    w.lockbox.create_invoice(&5, &100, mux(&c, None));
    // One stray transfer of 300, and another of 40 from someone else.
    w.token.transfer(&c, w.id(), &300);
    w.token.transfer(&c, w.id(), &40);
    let ev = w.evidence(1);

    // 300 is approved against the transfer; invoice 4 takes 250 of it.
    w.lockbox.propose(&ev, &0, &4, &300);
    w.lockbox.approve(&ev, &0, &4, &300);

    // The 50 it could not apply can be released under the same evidence,
    // but not a unit more, although 90 is parked.
    assert_eq!(w.lockbox.status().books.parked, 90);
    assert_eq!(
        w.lockbox.try_propose(&ev, &0, &5, &51),
        Err(Ok(Error::EvidenceUsed))
    );
    w.lockbox.propose(&ev, &0, &5, &50);
    w.lockbox.approve(&ev, &0, &5, &50);
    assert_eq!(w.lockbox.invoice(&5).paid, 50);
    assert_eq!(
        w.lockbox.try_propose(&ev, &0, &5, &1),
        Err(Ok(Error::EvidenceUsed))
    );
    assert_eq!(w.lockbox.status().books.parked, 40);
    w.assert_tied_out();
}

#[test]
fn cancelling_collects_what_is_already_waiting() {
    let w = World::new();
    let a = w.funded(1_000);
    let part = w.lockbox.create_invoice(&1, &100, mux(&a, None));
    let full = w.lockbox.create_invoice(&2, &100, mux(&a, None));
    w.token.transfer(&a, &part, &60);
    w.token.transfer(&a, &full, &100);

    // A part payment sent before the cancellation is applied, not credited.
    w.lockbox.cancel_invoice(&1);
    let inv = w.lockbox.invoice(&1);
    assert_eq!((inv.paid, inv.status), (60, InvoiceStatus::Cancelled));
    let books = w.lockbox.status().books;
    assert_eq!((books.applied, books.credits), (60, 0));

    // A full payment sent before the cancellation means there is nothing to
    // cancel. The call fails and changes nothing; collecting marks it paid.
    assert_eq!(
        w.lockbox.try_cancel_invoice(&2),
        Err(Ok(Error::InvoiceNotOpen))
    );
    assert_eq!(w.lockbox.uncollected(&2), 100);
    assert_eq!(w.lockbox.collect(&2), 100);
    assert_eq!(w.lockbox.invoice(&2).status, InvoiceStatus::Paid);
    w.assert_tied_out();
}

#[test]
fn no_party_and_no_token_can_be_the_lockbox_itself() {
    let w = World::new();
    let id = Address::generate(&w.env);
    let hash = w
        .env
        .deployer()
        .upload_contract_wasm(super::collector::WASM);
    let fresh = || Address::generate(&w.env);
    let attempt = |seller: &Address,
                   treasury: &Address,
                   token: &Address,
                   maker: &Address,
                   checker: &Address| {
        let args = (
            seller.clone(),
            treasury.clone(),
            token.clone(),
            maker.clone(),
            checker.clone(),
            hash.clone(),
        );
        super::deploying(|| w.env.register_at(&id, TieOut, args))
    };
    let token = &w.token.address;

    let refused = Err(Error::InvalidAddress as u32);
    assert_eq!(attempt(&id, &fresh(), token, &fresh(), &fresh()), refused);
    assert_eq!(attempt(&fresh(), &id, token, &fresh(), &fresh()), refused);
    assert_eq!(
        attempt(&fresh(), &fresh(), &id, &fresh(), &fresh()),
        refused
    );
    assert_eq!(attempt(&fresh(), &fresh(), token, &id, &fresh()), refused);
    assert_eq!(attempt(&fresh(), &fresh(), token, &fresh(), &id), refused);
    // The same arguments with nothing pointing at the lockbox are accepted.
    assert_eq!(
        attempt(&fresh(), &fresh(), token, &fresh(), &fresh()),
        Ok(id.clone())
    );
}

#[test]
fn a_clawback_is_booked_by_the_next_call_that_succeeds() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &100, &None);
    w.asset.clawback(&w.id(), &40);

    // A call that fails leaves no trace, so it books nothing. `status`
    // still reports the gap, because it compares balance and books itself.
    assert_eq!(w.lockbox.try_sweep(), Err(Ok(Error::Shortfall)));
    let s = w.lockbox.status();
    assert_eq!((s.shortfall, s.books.shortfall), (40, 0));

    // Any call that succeeds books it, including recording an invoice.
    w.lockbox.create_invoice(&2, &100, mux(&a, None));
    let s = w.lockbox.status();
    assert_eq!((s.shortfall, s.books.shortfall), (40, 40));
}

/// A documented limit, pinned by a test: the contract sees its balance only
/// when it is called. If a clawback and a stray transfer of the same size
/// both land before any successful call, it sees no change at all.
#[test]
fn a_clawback_and_a_stray_transfer_between_two_calls_are_seen_as_their_net() {
    let w = World::new();
    let a = w.funded(1_000);
    let lost = w.funded(100);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &100, &None);

    w.asset.clawback(&w.id(), &40);
    w.token.transfer(&lost, w.id(), &25);

    assert_eq!(w.lockbox.park(), 0);
    let books = w.lockbox.status().books;
    assert_eq!((books.shortfall, books.parked), (15, 0));
}

#[test]
fn collect_many_fails_whole_on_an_unknown_invoice_and_tolerates_repeats() {
    let w = World::new();
    let a = w.funded(10_000);
    for n in 1..=2_u64 {
        let address = w.lockbox.create_invoice(&n, &100, mux(&a, None));
        w.token.transfer(&a, &address, &100);
    }
    w.env.set_auths(&[]);

    // An unknown invoice fails the whole call and collects nothing.
    assert_eq!(
        w.lockbox.try_collect_many(&vec![&w.env, 1, 2, 99]),
        Err(Ok(Error::InvoiceNotFound))
    );
    assert_eq!(w.lockbox.uncollected(&1), 100);

    // A repeated number is collected once.
    assert_eq!(w.lockbox.collect_many(&vec![&w.env, 1, 1, 2]), 200);
    assert_eq!(w.lockbox.status().books.receipts, 2);
    w.assert_tied_out();
}

/// Ten invoice addresses, none collected before, in one call. The test
/// harness cannot record a call tree this wide under its default budget, so
/// the budget is lifted and the measured cost is compared with the network's
/// per-transaction limits instead. `npm run playground -- --batch` does the
/// same thing in one real testnet transaction.
#[test]
fn ten_first_time_collections_fit_one_transaction() {
    let w = World::new();
    let a = w.funded(10_000);
    let mut ids: Vec<u64> = Vec::new(&w.env);
    for n in 1..=10_u64 {
        let address = w.lockbox.create_invoice(&n, &100, mux(&a, None));
        w.token.transfer(&a, &address, &100);
        ids.push_back(n);
    }
    w.env.cost_estimate().budget().reset_unlimited();

    assert_eq!(w.lockbox.collect_many(&ids), 1_000);

    let used = w.env.cost_estimate().resources();
    // Limits per transaction on Stellar: 100 million instructions, 50
    // entries written. Leave a wide margin on instructions, because here the
    // lockbox runs as native code and on the network it runs as Wasm.
    assert!(used.instructions < 50_000_000, "{used:?}");
    assert!(used.write_entries <= 50, "{used:?}");
    assert_eq!(w.lockbox.status().books.applied, 1_000);
    w.assert_tied_out();
}

/// The most `create_many` accepts, with every field at its largest, measured
/// against the network's limits for one transaction. `npm run seller` does
/// the same thing in one real testnet transaction.
#[test]
fn twenty_invoices_are_recorded_in_one_transaction() {
    let w = World::new();
    let a = Address::generate(&w.env);
    let mut list: Vec<Terms> = Vec::new(&w.env);
    for n in 0..20_u64 {
        list.push_back(Terms {
            invoice: u64::MAX - n,
            amount: i128::MAX,
            customer: mux(&a, Some(u64::MAX - n)),
        });
    }

    assert_eq!(w.lockbox.create_many(&list).len(), 20);

    let used = w.env.cost_estimate().resources();
    // Limits per transaction on Stellar: 16,384 bytes of events, and at
    // least 50 entries and 129 KB written. Each invoice publishes one event.
    assert!(used.contract_events_size_bytes < 10_000, "{used:?}");
    assert!(used.write_entries <= 25, "{used:?}");
    assert!(used.write_bytes < 30_000, "{used:?}");
    assert!(used.instructions < 50_000_000, "{used:?}");
}

#[test]
fn every_call_tops_up_the_lifetime_of_what_it_touches() {
    let w = World::new();
    let a = w.funded(1_000);
    let address = w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.token.transfer(&a, &address, &100);
    w.lockbox.collect(&1);
    let id = w.id();
    let collector = || w.env.deployer().get_contract_instance_ttl(&address);
    // The list of invoices, one of them, a receipt and the proposals.
    w.token.transfer(&a, w.id(), &50);
    w.lockbox.propose(&w.evidence(1), &0, &1, &10);
    let kept = |key: crate::Key| {
        w.env
            .as_contract(&id, || w.env.storage().persistent().get_ttl(&key))
    };
    let records = || {
        use crate::Key::*;
        [Invoices(0), Invoice(1), Receipt(1), Proposals].map(kept)
    };
    assert_eq!((collector(), records()), (KEEP, [KEEP; 4]));

    // Twenty days pass with no call.
    w.env.ledger().with_mut(|l| l.sequence_number += 20 * DAY);
    let left = 10 * DAY;
    assert_eq!((collector(), records()), (left, [left; 4]));

    // A second payment to the same address tops up the collector there and
    // the invoice. What that call has no use for stays as it was.
    w.token.transfer(&a, &address, &5);
    w.lockbox.collect(&1);
    assert_eq!((collector(), records()), (KEEP, [left, KEEP, left, left]));
    w.lockbox.create_invoice(&2, &100, mux(&a, None));
    w.lockbox.reject(&w.evidence(1), &0);
    w.lockbox.refund(&w.seller, &2, &1, &5, mux(&a, None));
    assert_eq!(records(), [KEEP, KEEP, left, KEEP]);
    assert_eq!(kept(crate::Key::Receipt(2)), KEEP);
}

/// A call is prepared by a trial run, which finds out what it reads and
/// writes, and the network turns it down if it then needs more than that. The
/// SDK's test ledger does not, so this compares what each call wrote with and
/// without a stranger's dust, booked by the call itself or just before it.
#[test]
fn nothing_booked_in_between_makes_a_call_write_more_than_it_declared() {
    type Call = fn(&World, &Address);
    let calls: [(&str, Call); 13] = [
        ("create_invoice", |w, a| {
            w.lockbox.create_invoice(&3, &100, mux(a, None));
        }),
        ("cancel_invoice", |w, _| w.lockbox.cancel_invoice(&2)),
        ("credit_note, of what is owed", |w, _| {
            w.lockbox.credit_note(&2, &10, &0);
        }),
        ("credit_note, of what was paid", |w, _| {
            w.lockbox.credit_note(&1, &10, &10);
        }),
        ("pay", |w, a| {
            w.lockbox.pay(a, &2, &10, &None);
        }),
        ("collect", |w, _| {
            w.lockbox.collect(&1);
        }),
        ("sweep", |w, _| {
            w.lockbox.sweep();
        }),
        ("refund", |w, a| {
            w.lockbox.refund(a, &1, &1, &10, mux(a, None));
        }),
        ("propose", |w, _| {
            w.lockbox.propose(&w.evidence(2), &0, &2, &10);
        }),
        ("approve", |w, _| {
            w.lockbox.approve(&w.evidence(1), &0, &2, &10);
        }),
        ("reject", |w, _| w.lockbox.reject(&w.evidence(1), &0)),
        ("withdraw", |w, _| w.lockbox.withdraw(&w.evidence(1), &0)),
        ("close", |w, _| {
            w.lockbox.reject(&w.evidence(1), &0);
            w.lockbox.close();
        }),
    ];
    let written = |call: Call, dust: i128, booked: bool| {
        let w = World::new();
        let a = w.funded(1_000);
        w.asset.mint(&w.seller, &100);
        let address = w.lockbox.create_invoice(&1, &100, mux(&a, None));
        w.lockbox.create_invoice(&2, &100, mux(&a, None));
        w.lockbox.pay(&a, &1, &130, &None);
        w.token.transfer(&a, &address, &5);
        w.token.transfer(&a, w.id(), &50);
        w.lockbox.propose(&w.evidence(1), &0, &2, &10);
        w.asset.mint(&w.id(), &dust);
        if booked {
            w.lockbox.park();
        }
        call(&w, &a);
        let used = w.env.cost_estimate().resources();
        (used.write_entries, used.write_bytes)
    };
    for (name, call) in calls {
        let usual = written(call, 0, false);
        assert_eq!(written(call, 1, false), usual, "{name}, booking dust");
        assert_eq!(written(call, 1, true), usual, "{name}, after dust");
    }
}
