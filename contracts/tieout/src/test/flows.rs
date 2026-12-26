//! The ordinary paths: every way money comes in, moves and goes out.

extern crate std;

use super::{mux, World};
use crate::{Error, InvoiceStatus, Rail, Terms};
use soroban_sdk::{
    testutils::{Address as _, Events as _},
    vec, Address, Bytes, BytesN,
};

#[test]
fn pay_link_applies_at_once() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));

    let receipt = w.lockbox.pay(&a, &1, &100, &None);

    let inv = w.lockbox.invoice(&1);
    assert_eq!((inv.paid, inv.status), (100, InvoiceStatus::Paid));
    let r = w.lockbox.receipt(&receipt);
    assert_eq!((r.rail, r.applied, r.credit), (Rail::PayLink, 100, 0));
    assert_eq!(w.lockbox.status().books.applied, 100);
    w.assert_tied_out();
}

#[test]
fn plain_transfer_to_an_undeployed_address_is_collected_by_anyone() {
    let w = World::new();
    let b = w.funded(1_000);
    let address = w.lockbox.create_invoice(&2, &500, mux(&b, None));

    // Nothing is deployed at the invoice address; the transfer still lands.
    w.token.transfer(&b, &address, &500);
    assert_eq!(w.lockbox.uncollected(&2), 500);
    assert_eq!(w.lockbox.status().books.applied, 0);

    // No signature from the seller, the payer or anyone else is involved.
    w.env.set_auths(&[]);
    assert_eq!(w.lockbox.collect(&2), 500);

    let inv = w.lockbox.invoice(&2);
    assert_eq!(
        (inv.paid, inv.status, inv.collector),
        (500, InvoiceStatus::Paid, true)
    );
    assert_eq!(w.lockbox.receipt(&1).rail, Rail::InvoiceAddress);
    assert_eq!(w.lockbox.uncollected(&2), 0);
    w.assert_tied_out();
}

#[test]
fn a_second_payment_to_the_same_address_is_collected_without_redeploying() {
    let w = World::new();
    let b = w.funded(1_000);
    let address = w.lockbox.create_invoice(&2, &500, mux(&b, None));

    w.token.transfer(&b, &address, &200);
    assert_eq!(w.lockbox.collect(&2), 200);
    assert_eq!(w.lockbox.invoice(&2).status, InvoiceStatus::Partial);

    w.token.transfer(&b, &address, &300);
    assert_eq!(w.lockbox.collect(&2), 300);
    assert_eq!(w.lockbox.invoice(&2).status, InvoiceStatus::Paid);
    w.assert_tied_out();
}

#[test]
fn collect_many_skips_empty_addresses() {
    let w = World::new();
    let b = w.funded(1_000);
    let a1 = w.lockbox.create_invoice(&1, &100, mux(&b, None));
    w.lockbox.create_invoice(&2, &100, mux(&b, None));
    let a3 = w.lockbox.create_invoice(&3, &100, mux(&b, None));
    w.token.transfer(&b, &a1, &100);
    w.token.transfer(&b, &a3, &40);

    assert_eq!(w.lockbox.collect_many(&vec![&w.env, 1, 2, 3]), 140);

    assert!(
        !w.lockbox.invoice(&2).collector,
        "empty address must not get a collector"
    );
    assert_eq!(w.lockbox.status().books.receipts, 2);
    w.assert_tied_out();
}

#[test]
fn overpayment_becomes_credit_and_only_applied_cash_is_swept() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &130, &None);

    let books = w.lockbox.status().books;
    assert_eq!((books.applied, books.credits), (100, 30));

    assert_eq!(w.lockbox.sweep(), 100);
    assert_eq!(w.balance(&w.treasury), 100);
    assert_eq!(w.balance(&w.id()), 30, "the credit stays in the lockbox");
    assert_eq!(w.lockbox.try_sweep(), Err(Ok(Error::NothingToSweep)));
    w.assert_tied_out();
}

#[test]
fn refund_to_a_pooled_payer_lands_at_its_muxed_address() {
    let w = World::new();
    let pooled = w.funded(1_000);
    let alice = 9_007_199_254_740_993_u64; // 2^53 + 1: does not survive a JS Number
    w.lockbox.create_invoice(&3, &900, mux(&w.seller, None));
    let receipt = w.lockbox.pay(&pooled, &3, &950, &Some(alice));

    let r = w.lockbox.receipt(&receipt);
    assert_eq!(
        (r.credit, r.refund_to.clone(), r.refund_id),
        (50, pooled.clone(), Some(alice))
    );

    w.lockbox
        .refund(&w.seller, &receipt, &1, &50, mux(&pooled, Some(alice)));

    // The token's own event says for which of the pool's customers it is.
    let sent = w.env.events().all().filter_by_contract(&w.token.address);
    let said = std::format!("{:?}", sent.events().last().unwrap());
    assert!(said.contains(&std::format!("U64({alice})")), "{said}");
    assert_eq!(w.balance(&pooled), 1_000 - 950 + 50);
    assert_eq!(w.lockbox.receipt(&receipt).credit, 0);
    assert_eq!(w.lockbox.status().books.credits, 0);
    w.assert_tied_out();
}

#[test]
fn the_recipient_can_pull_its_own_credit() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    let receipt = w.lockbox.pay(&a, &1, &160, &None);

    w.lockbox.refund(&a, &receipt, &7, &60, mux(&a, None));

    assert_eq!(w.balance(&a), 1_000 - 100);
    w.assert_tied_out();
}

#[test]
fn credit_on_an_invoice_address_goes_to_the_customer_the_address_commits_to() {
    let w = World::new();
    let pooled = w.funded(0);
    let payer = w.funded(1_000);
    let address = w.lockbox.create_invoice(&2, &500, mux(&pooled, Some(42)));

    w.token.transfer(&payer, &address, &520);
    w.lockbox.collect(&2);

    let r = w.lockbox.receipt(&1);
    assert_eq!(
        (r.credit, r.refund_to.clone(), r.refund_id),
        (20, pooled.clone(), Some(42))
    );
    w.lockbox
        .refund(&w.seller, &1, &1, &20, mux(&pooled, Some(42)));
    assert_eq!(w.balance(&pooled), 20);
    w.assert_tied_out();
}

#[test]
fn money_for_a_paid_or_cancelled_invoice_is_all_credit() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.create_invoice(&2, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &100, &None);
    w.lockbox.cancel_invoice(&2);

    let late = w.lockbox.pay(&a, &1, &10, &None);
    let cancelled = w.lockbox.pay(&a, &2, &25, &None);

    assert_eq!(w.lockbox.receipt(&late).credit, 10);
    assert_eq!(w.lockbox.receipt(&cancelled).credit, 25);
    assert_eq!(w.lockbox.invoice(&2).paid, 0);
    assert_eq!(w.lockbox.status().books.applied, 100);
    w.assert_tied_out();
}

#[test]
fn stray_money_is_parked_and_blocks_nothing() {
    let w = World::new();
    let a = w.funded(1_000);
    let stranger = w.funded(5);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &100, &None);

    w.token.transfer(&stranger, w.id(), &1); // dust, straight to the lockbox
    assert_eq!(w.lockbox.status().unbooked, 1);

    assert_eq!(w.lockbox.sweep(), 100, "parked money is not swept");
    assert_eq!(w.lockbox.status().books.parked, 1);
    w.lockbox.close();
    assert_eq!(w.balance(&w.id()), 1);
    w.assert_tied_out();
}

#[test]
fn parked_money_is_released_by_maker_and_checker_and_only_reaches_the_treasury() {
    let w = World::new();
    let c = w.funded(1_000);
    w.lockbox.create_invoice(&3, &70, mux(&c, None));
    w.lockbox.create_invoice(&4, &250, mux(&c, None));
    // The buyer paid the lockbox itself (for instance at one of its W addresses).
    w.token.transfer(&c, w.id(), &250);
    assert_eq!(w.lockbox.park(), 250);

    // The maker names the wrong invoice. The checker rejects.
    w.lockbox.propose(&w.evidence(1), &0, &3, &70);
    assert_eq!(w.lockbox.status().books.reserved, 70);
    w.lockbox.reject(&w.evidence(1), &0);
    assert_eq!(w.lockbox.status().books.parked, 250);
    assert_eq!(w.lockbox.invoice(&3).paid, 0);

    // The corrected proposal is approved.
    w.lockbox.propose(&w.evidence(1), &0, &4, &250);
    let receipt = w.lockbox.approve(&w.evidence(1), &0, &4, &250);

    let r = w.lockbox.receipt(&receipt);
    // The receipt says which transfer the two of them went by.
    let released = Rail::Released(w.evidence(1), 0);
    assert_eq!((r.rail, r.applied, r.credit), (released, 250, 0));
    assert_eq!(w.lockbox.invoice(&4).status, InvoiceStatus::Paid);
    assert_eq!(w.lockbox.sweep(), 250);
    assert_eq!(w.balance(&w.treasury), 250);
    w.assert_tied_out();
}

#[test]
fn close_stores_a_snapshot_the_contract_computed_itself() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &130, &None);
    w.lockbox.sweep();

    let snap = w.lockbox.close();

    assert_eq!(
        (snap.period, snap.applied, snap.credits, snap.swept),
        (1, 0, 30, 100)
    );
    assert_eq!((snap.entries, snap.receipts), (2, 1));
    assert_eq!(w.lockbox.snapshot(&1), Some(snap.clone()));
    assert_eq!(w.lockbox.status().books.period, 2);

    // The journal hash is reproducible from the two entries: a pay-link
    // receipt of 130 for invoice 1, of which 100 was applied, then a sweep
    // of 100. Both are from the ledger's first second, as time goes here.
    let entry =
        |prev: &BytesN<32>, n: u64, kind: u8, reference: u64, amount: i128, applied: i128| {
            let mut b = Bytes::from_array(&w.env, &prev.to_array());
            b.extend_from_array(&n.to_be_bytes());
            b.push_back(kind);
            b.extend_from_array(&reference.to_be_bytes());
            b.extend_from_array(&amount.to_be_bytes());
            b.extend_from_array(&applied.to_be_bytes());
            b.extend_from_array(&0_u64.to_be_bytes());
            assert_eq!(b.len(), 89);
            w.env.crypto().sha256(&b).to_bytes()
        };
    let zero = BytesN::from_array(&w.env, &[0; 32]);
    let first = entry(&zero, 1, crate::KIND_PAY_LINK, 1, 130, 100);
    assert_eq!(snap.journal, entry(&first, 2, crate::KIND_SWEEP, 0, 100, 0));
}

#[test]
fn the_address_commits_to_the_invoice_terms() {
    let w = World::new();
    let alice = Address::generate(&w.env);
    let mallory = Address::generate(&w.env);
    let address = w.lockbox.create_invoice(&7, &100, mux(&alice, Some(5)));

    assert_eq!(w.lockbox.invoice_address(&7), address);
    assert_eq!(
        w.lockbox.derive_address(&7, &100, mux(&alice, Some(5))),
        address
    );
    // Any other recipient, sub-account, amount or invoice gives another address.
    assert_ne!(
        w.lockbox.derive_address(&7, &100, mux(&mallory, Some(5))),
        address
    );
    assert_ne!(
        w.lockbox.derive_address(&7, &100, mux(&alice, Some(6))),
        address
    );
    assert_ne!(
        w.lockbox.derive_address(&7, &100, mux(&alice, None)),
        address
    );
    assert_ne!(
        w.lockbox.derive_address(&7, &101, mux(&alice, Some(5))),
        address
    );
    assert_ne!(
        w.lockbox.derive_address(&8, &100, mux(&alice, Some(5))),
        address
    );
}

#[test]
fn create_many_records_each_invoice_as_create_invoice_would() {
    let w = World::new();
    let a = w.funded(1_000);
    let list = vec![
        &w.env,
        Terms {
            invoice: 1,
            amount: 100,
            customer: mux(&a, None),
        },
        Terms {
            invoice: 40,
            amount: 250,
            customer: mux(&a, Some(7)),
        },
    ];

    let addresses = w.lockbox.create_many(&list);

    assert_eq!(addresses.len(), 2);
    for (terms, address) in list.iter().zip(addresses.iter()) {
        assert_eq!(address, w.lockbox.invoice_address(&terms.invoice));
        assert_eq!(
            address,
            w.lockbox
                .derive_address(&terms.invoice, &terms.amount, terms.customer)
        );
    }
    let inv = w.lockbox.invoice(&40);
    assert_eq!(
        (inv.amount, inv.customer, inv.customer_id, inv.status),
        (250, a.clone(), Some(7), InvoiceStatus::Open)
    );

    // And they are paid and collected like any other.
    w.token.transfer(&a, addresses.get_unchecked(1), &250);
    w.env.set_auths(&[]);
    assert_eq!(w.lockbox.collect(&40), 250);
    assert_eq!(w.lockbox.invoice(&40).status, InvoiceStatus::Paid);
    assert_eq!(w.lockbox.invoice(&1).status, InvoiceStatus::Open);
    w.assert_tied_out();
}

#[test]
fn a_wrong_token_sent_to_an_invoice_address_goes_back_to_its_customer() {
    let w = World::new();
    let pooled = w.funded(0);
    let payer = w.funded(1_000);
    let address = w.lockbox.create_invoice(&2, &500, mux(&pooled, Some(42)));
    // A second asset, sent to the invoice address by mistake.
    let euro = w
        .env
        .register_stellar_asset_contract_v2(Address::generate(&w.env));
    let euro_admin = soroban_sdk::token::StellarAssetClient::new(&w.env, &euro.address());
    let euro_token = soroban_sdk::token::TokenClient::new(&w.env, &euro.address());
    euro_admin.mint(&address, &75);
    w.token.transfer(&payer, &address, &500);
    let rescue = |token: &Address, to: &Address, id: Option<u64>| {
        w.lockbox.try_rescue(&2, &500, mux(to, id), token)
    };

    // Not to the seller, not to a stranger, not to another sub-account: the
    // recipient is part of what the address is derived from, so any other
    // recipient names a different address, with nothing at it.
    assert_eq!(
        rescue(&euro.address(), &w.seller, Some(42)),
        Err(Ok(Error::NothingToCollect))
    );
    assert_eq!(
        rescue(&euro.address(), &pooled, Some(43)),
        Err(Ok(Error::NothingToCollect))
    );
    assert_eq!(
        rescue(&euro.address(), &pooled, None),
        Err(Ok(Error::NothingToCollect))
    );
    // The lockbox's own token never leaves this way.
    assert_eq!(
        rescue(&w.token.address, &pooled, Some(42)),
        Err(Ok(Error::WrongToken))
    );

    // Anyone may send it home; no signature is needed.
    w.env.set_auths(&[]);
    assert_eq!(rescue(&euro.address(), &pooled, Some(42)), Ok(Ok(75)));
    assert_eq!(euro_token.balance(&pooled), 75);
    assert_eq!(euro_token.balance(&w.id()), 0);
    assert_eq!(
        rescue(&euro.address(), &pooled, Some(42)),
        Err(Ok(Error::NothingToCollect))
    );

    // The invoice's real payment is untouched and still collectable.
    assert_eq!(w.lockbox.uncollected(&2), 500);
    assert_eq!(w.lockbox.collect(&2), 500);
    assert_eq!(w.lockbox.invoice(&2).status, InvoiceStatus::Paid);
    w.assert_tied_out();
}

/// Nothing says who sent it, so it goes to the one party that can find out.
#[test]
fn a_wrong_token_sent_to_the_lockbox_itself_goes_to_the_treasury() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &130, &None);
    w.token.transfer(&a, w.id(), &20);
    let euro = w
        .env
        .register_stellar_asset_contract_v2(Address::generate(&w.env))
        .address();
    let euros = soroban_sdk::token::TokenClient::new(&w.env, &euro);
    let nothing = Err(Ok(Error::NothingToSweep));
    assert_eq!(w.lockbox.try_sweep_other(&euro), nothing);
    soroban_sdk::token::StellarAssetClient::new(&w.env, &euro).mint(&w.id(), &1);

    // Anyone may call. The lockbox's own token never leaves this way.
    w.env.set_auths(&[]);
    let own = Err(Ok(Error::WrongToken));
    assert_eq!(w.lockbox.try_sweep_other(&w.token.address), own);
    assert_eq!(w.lockbox.sweep_other(&euro), 1);
    assert_eq!((euros.balance(&w.treasury), euros.balance(&w.id())), (1, 0));
    assert_eq!(w.lockbox.try_sweep_other(&euro), nothing);
    let books = w.lockbox.status().books;
    assert_eq!((books.applied, books.credits, books.parked), (100, 30, 20));
    assert_eq!(w.balance(&w.treasury), 0);
    w.assert_tied_out();
}

#[test]
fn two_histories_with_the_same_amounts_but_different_books_hash_differently() {
    // Paid, or cancelled and then paid: the same 100 arrives either way, but
    // one is applied cash and the other is credit.
    let paid = World::new();
    let a = paid.funded(100);
    paid.lockbox.create_invoice(&1, &100, mux(&a, None));
    paid.lockbox.pay(&a, &1, &100, &None);

    let cancelled = World::new();
    let b = cancelled.funded(100);
    cancelled.lockbox.create_invoice(&1, &100, mux(&b, None));
    cancelled.lockbox.cancel_invoice(&1);
    cancelled.lockbox.pay(&b, &1, &100, &None);

    assert_eq!(paid.lockbox.status().books.applied, 100);
    assert_eq!(cancelled.lockbox.status().books.credits, 100);
    assert_ne!(
        paid.lockbox.status().books.journal,
        cancelled.lockbox.status().books.journal
    );
}

#[test]
fn the_maker_can_withdraw_a_proposal_the_checker_never_decided() {
    let w = World::new();
    let c = w.funded(1_000);
    w.lockbox.create_invoice(&4, &250, mux(&c, None));
    w.token.transfer(&c, w.id(), &250);
    w.lockbox.propose(&w.evidence(1), &0, &4, &250);
    assert_eq!(w.lockbox.try_close(), Err(Ok(Error::ProposalsPending)));

    w.lockbox.withdraw(&w.evidence(1), &0);

    assert_eq!(w.lockbox.proposals().len(), 0);
    assert_eq!(w.lockbox.status().books.parked, 250);
    w.lockbox.close();
    // The same transfer can be proposed again.
    w.lockbox.propose(&w.evidence(1), &0, &4, &250);
    w.lockbox.approve(&w.evidence(1), &0, &4, &250);
    assert_eq!(w.lockbox.invoice(&4).status, InvoiceStatus::Paid);
    w.assert_tied_out();
}
