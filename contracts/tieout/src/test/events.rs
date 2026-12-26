//! What each call publishes. The seller's desk, the journal export and any
//! indexer know a lockbox's past from its events alone, so what a call says
//! is compared whole: every event it publishes, every field, and no others.

extern crate std;

use super::{mux, World};
use crate::*;
use soroban_sdk::{testutils::Events as _, vec, Event as _};

/// Checks what the lockbox published in the call just made, in order.
macro_rules! said {
    ($w:expr $(, $event:expr)* $(,)?) => {{
        let events = $w.env.events().all().filter_by_contract(&$w.id());
        assert_eq!(events, std::vec![$($event.to_xdr(&$w.env, &$w.id())),*]);
    }};
}

#[test]
fn invoices_say_what_they_are_and_when_they_stop() {
    let w = World::new();
    let (a, b) = (w.funded(100), w.funded(100));
    let created =
        |invoice, amount, customer: &Address, customer_id, address: Address| InvoiceCreated {
            invoice,
            amount,
            customer: customer.clone(),
            customer_id,
            address,
        };

    let first = w.lockbox.create_invoice(&1, &100, mux(&a, Some(7)));
    said!(w, created(1, 100, &a, Some(7), first));

    let list = vec![
        &w.env,
        Terms {
            invoice: 2,
            amount: 20,
            customer: mux(&a, None),
        },
        Terms {
            invoice: 3,
            amount: 30,
            customer: mux(&b, Some(0)),
        },
    ];
    let addresses = w.lockbox.create_many(&list);
    said!(
        w,
        created(2, 20, &a, None, addresses.get_unchecked(0)),
        created(3, 30, &b, Some(0), addresses.get_unchecked(1)),
    );

    w.lockbox.cancel_invoice(&2);
    said!(w, InvoiceCancelled { invoice: 2 });
}

#[test]
fn a_credit_note_says_what_it_took_off_and_what_is_owed_back() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &80, &None);
    let note = |total, credit, receipt, entry| CreditNote {
        invoice: 1,
        total,
        credit,
        receipt,
        entry,
    };
    w.asset.mint(&w.seller, &1_000);
    w.lockbox.credit_note(&1, &15, &0);
    said!(w, note(15, 0, None, None));
    w.lockbox.credit_note(&1, &30, &10);
    said!(w, note(30, 10, Some(2), Some(2)));
    // One for all of it cancels the invoice, and `total` says so. What was
    // allowed for and not needed is in the token's events, not in these.
    w.lockbox.credit_note(&1, &100, &900);
    said!(w, note(100, 70, Some(3), Some(3)));
    assert_eq!(w.lockbox.invoice(&1).status, InvoiceStatus::Cancelled);
}

#[test]
fn a_wrong_token_says_that_it_went_to_the_treasury() {
    let w = World::new();
    let other = w
        .env
        .register_stellar_asset_contract_v2(w.seller.clone())
        .address();
    soroban_sdk::token::StellarAssetClient::new(&w.env, &other).mint(&w.id(), &5);
    w.lockbox.sweep_other(&other);
    said!(
        w,
        OtherSwept {
            token: other.clone(),
            amount: 5
        }
    );
}

#[test]
fn money_in_says_what_it_paid_and_what_was_left_over() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    let address = w.lockbox.create_invoice(&2, &50, mux(&a, None));
    let received = |invoice, receipt, rail, amount, applied, credit, entry| Received {
        invoice,
        receipt,
        rail,
        amount,
        applied,
        credit,
        entry,
    };

    w.lockbox.pay(&a, &1, &130, &Some(9));
    said!(w, received(1, 1, Rail::PayLink, 130, 100, 30, 1));

    // The first collection of an address deploys its collector and says where.
    w.token.transfer(&a, &address, &40);
    w.lockbox.collect(&2);
    said!(
        w,
        CollectorDeployed {
            invoice: 2,
            address: address.clone(),
        },
        received(2, 2, Rail::InvoiceAddress, 40, 40, 0, 2),
    );
    w.token.transfer(&a, &address, &15);
    w.lockbox.collect_many(&vec![&w.env, 1, 2]);
    said!(w, received(2, 3, Rail::InvoiceAddress, 15, 10, 5, 3));

    w.token.transfer(&a, w.id(), &50);
    w.lockbox.park();
    said!(
        w,
        Parked {
            amount: 50,
            entry: 4
        }
    );
    // With nothing new to book there is nothing to say.
    w.lockbox.park();
    said!(w);
}

#[test]
fn a_release_says_who_decided_what() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &30, mux(&a, None));
    w.token.transfer(&a, w.id(), &50);
    w.lockbox.park();
    let tx = w.evidence(1);
    let proposed = || Proposed {
        invoice: 1,
        tx: tx.clone(),
        index: 2,
        amount: 50,
    };
    let dropped = |by: &Address| Rejected {
        invoice: 1,
        tx: tx.clone(),
        index: 2,
        amount: 50,
        by: by.clone(),
    };

    w.lockbox.propose(&tx, &2, &1, &50);
    said!(w, proposed());
    w.lockbox.reject(&tx, &2);
    said!(w, dropped(&w.checker));
    w.lockbox.propose(&tx, &2, &1, &50);
    w.lockbox.withdraw(&tx, &2);
    said!(w, dropped(&w.maker));

    w.lockbox.propose(&tx, &2, &1, &50);
    w.lockbox.approve(&tx, &2, &1, &50);
    said!(
        w,
        Received {
            invoice: 1,
            receipt: 1,
            rail: Rail::Released(tx.clone(), 2),
            amount: 30,
            applied: 30,
            credit: 0,
            entry: 2,
        },
        Approved {
            invoice: 1,
            tx: tx.clone(),
            index: 2,
            receipt: 1,
            amount: 30,
            returned: 20,
        },
    );
}

#[test]
fn money_out_says_where_it_went() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &130, &Some(9));

    w.lockbox.sweep();
    said!(
        w,
        Swept {
            amount: 100,
            entry: 2
        }
    );
    w.lockbox.refund(&w.seller, &1, &5, &12, mux(&a, Some(9)));
    said!(
        w,
        Refunded {
            receipt: 1,
            request: 5,
            amount: 12,
            to: a.clone(),
            to_id: Some(9),
            entry: 3,
        }
    );

    // Money for terms nobody recorded goes home from an address deployed on the spot.
    let unknown = w.lockbox.derive_address(&8, &60, mux(&a, Some(4)));
    w.token.transfer(&a, &unknown, &60);
    w.lockbox
        .rescue(&8, &60, mux(&a, Some(4)), &w.token.address);
    said!(
        w,
        CollectorDeployed {
            invoice: 8,
            address: unknown,
        },
        Rescued {
            invoice: 8,
            token: w.token.address.clone(),
            amount: 60,
            to: a.clone(),
            to_id: Some(4),
        },
    );

    let snapshot = w.lockbox.close();
    said!(
        w,
        Closed {
            period: 1,
            entries: 3,
            journal: snapshot.journal,
        }
    );
}

#[test]
fn a_clawback_and_its_cover_are_both_on_record() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &100, &None);
    let covered = |amount, entry| Covered {
        from: a.clone(),
        amount,
        entry,
    };
    let transfers = || {
        let all = w.env.events().all();
        all.filter_by_contract(&w.token.address).events().len()
    };

    w.asset.clawback(&w.id(), &30);
    w.lockbox.park();
    said!(
        w,
        ShortfallBooked {
            amount: 30,
            entry: 2
        }
    );

    w.lockbox.cover(&a, &10);
    said!(w, covered(10, 3));
    // An exact cover is one transfer. Only one for too much needs a second, to give back the rest.
    w.lockbox.cover(&a, &20);
    assert_eq!(transfers(), 1);
    said!(w, covered(20, 4));
    w.asset.clawback(&w.id(), &5);
    w.lockbox.cover(&a, &8);
    assert_eq!(transfers(), 2);
    said!(
        w,
        ShortfallBooked {
            amount: 5,
            entry: 5
        },
        covered(5, 6),
    );
}
