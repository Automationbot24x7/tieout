//! Credit notes: taking something off an invoice that was already sent, and
//! giving back what had been paid for it, out of the seller's own wallet.

use super::{attacks::sign, mux, World};
use crate::*;
use soroban_sdk::{testutils::MockAuthInvoke, IntoVal};

/// A lockbox with invoice 1 for 100, of which `paid` has been paid, and a
/// seller with 500 in a wallet of their own.
fn paid(paid: i128) -> (World<'static>, Address) {
    let w = World::new();
    let a = w.funded(1_000);
    w.asset.mint(&w.seller, &500);
    w.lockbox.create_invoice(&1, &100, mux(&a, Some(8)));
    if paid > 0 {
        w.lockbox.pay(&w.funded(paid), &1, &paid, &None);
    }
    (w, a)
}

/// Amount paid, amount credited and status of invoice 1.
fn stands(w: &World) -> (i128, i128, InvoiceStatus) {
    let inv = w.lockbox.invoice(&1);
    (inv.paid, inv.credited, inv.status)
}

#[test]
fn a_credit_note_lowers_what_is_still_owed() {
    let (w, a) = paid(0);
    assert_eq!(w.lockbox.credit_note(&1, &30, &0), 0);
    assert_eq!(stands(&w), (0, 30, InvoiceStatus::Open));
    // No money moved, so there is no receipt and nothing in the journal.
    let books = w.lockbox.status().books;
    assert_eq!((books.receipts, books.entries), (0, 0));

    // Its address stays what it was, and takes the rest.
    let address = w.lockbox.invoice_address(&1);
    assert_eq!(
        w.lockbox.derive_address(&1, &100, mux(&a, Some(8))),
        address
    );
    w.token.transfer(&a, &address, &60);
    w.lockbox.collect(&1);
    assert_eq!(stands(&w), (60, 30, InvoiceStatus::Partial));
    // A second note that takes off all that is left makes it paid.
    assert_eq!(w.lockbox.credit_note(&1, &40, &0), 0);
    assert_eq!(stands(&w), (60, 40, InvoiceStatus::Paid));
    // Anything more is too much, and goes back.
    w.token.transfer(&a, &address, &5);
    w.lockbox.collect(&1);
    assert_eq!(w.lockbox.receipt(&2).credit, 5);
    assert_eq!(w.lockbox.sweep(), 60);
    assert_eq!(w.balance(&w.seller), 500);
    w.assert_tied_out();
}

#[test]
fn what_was_paid_for_it_goes_back_to_the_invoices_customer() {
    let (w, a) = paid(100);
    assert_eq!(w.lockbox.credit_note(&1, &40, &40), 40);
    assert_eq!(stands(&w), (60, 40, InvoiceStatus::Paid));
    let books = w.lockbox.status().books;
    assert_eq!(
        (books.applied, books.credits, books.given_back),
        (100, 40, 40)
    );
    // Somebody else had paid. It is the customer on the invoice who is owed.
    let receipt = Receipt {
        invoice: 1,
        rail: Rail::CreditNote,
        amount: 40,
        applied: 0,
        credit: 40,
        refund_to: a.clone(),
        refund_id: Some(8),
    };
    assert_eq!(w.lockbox.receipt(&2), receipt);
    assert_eq!(
        w.journal(),
        [
            (KIND_PAY_LINK, 1, 100, 100, 0),
            (KIND_CREDIT_NOTE, 1, 40, 0, 0)
        ]
    );
    w.assert_tied_out();

    // The customer needs nobody to get it, and nobody can send it anywhere
    // else. What the invoice was paid goes where it always would have.
    let elsewhere = w
        .lockbox
        .try_refund(&w.seller, &2, &1, &40, mux(&w.seller, None));
    assert_eq!(elsewhere, Err(Ok(Error::WrongRecipient)));
    assert_eq!(w.lockbox.refund(&a, &2, &1, &40, mux(&a, Some(8))), 40);
    assert_eq!(w.lockbox.sweep(), 100);
    let held = [&a, &w.seller, &w.treasury].map(|who| w.balance(who));
    assert_eq!(held, [1_040, 460, 100]);
    w.assert_tied_out();
}

#[test]
fn what_is_owed_shrinks_before_anything_is_given_back() {
    let (w, _) = paid(40);
    // 60 are still owed. All of that goes first, and then 10 of what was paid.
    assert_eq!(w.lockbox.credit_note(&1, &70, &10), 10);
    assert_eq!(stands(&w), (30, 70, InvoiceStatus::Paid));
    w.assert_tied_out();
    // Exactly what is owed gives nothing back.
    let (w, _) = paid(40);
    assert_eq!(w.lockbox.credit_note(&1, &60, &0), 0);
    assert_eq!(stands(&w), (40, 60, InvoiceStatus::Paid));
}

#[test]
fn an_invoice_credited_in_full_is_cancelled() {
    for before in [0, 40, 100] {
        let (w, a) = paid(before);
        assert_eq!(w.lockbox.credit_note(&1, &100, &before), before);
        assert_eq!(stands(&w), (0, 100, InvoiceStatus::Cancelled));
        // There is nothing left to take off, or to cancel, and what still
        // arrives is owed back.
        let refused = Err(Ok(Error::InvalidAmount));
        assert_eq!(w.lockbox.try_credit_note(&1, &101, &0), refused);
        let closed = Err(Ok(Error::InvoiceNotOpen));
        assert_eq!(w.lockbox.try_cancel_invoice(&1), closed);
        w.token.transfer(&a, w.lockbox.invoice_address(&1), &25);
        w.lockbox.collect(&1);
        assert_eq!(stands(&w), (0, 100, InvoiceStatus::Cancelled));
        assert_eq!(w.lockbox.status().books.credits, before + 25);
        w.assert_tied_out();
    }
}

#[test]
fn a_credit_note_made_twice_counts_once() {
    let (w, _) = paid(100);
    w.lockbox.credit_note(&1, &30, &30);
    // `total` is what they come to together. The same again, or less, or
    // nothing, or more than the invoice, is not another one.
    for total in [30, 29, 0, -5, 101] {
        let refused = Err(Ok(Error::InvalidAmount));
        assert_eq!(w.lockbox.try_credit_note(&1, &total, &500), refused);
    }
    // One unit more is one more, with a receipt of its own.
    assert_eq!(w.lockbox.credit_note(&1, &31, &1), 1);
    assert_eq!(stands(&w), (69, 31, InvoiceStatus::Paid));
    assert_eq!(w.lockbox.receipt(&3).credit, 1);
    assert_eq!(w.lockbox.status().books.credits, 31);
    let none = Err(Ok(Error::InvoiceNotFound));
    assert_eq!(w.lockbox.try_credit_note(&2, &10, &0), none);
    w.assert_tied_out();
}

#[test]
fn a_cancelled_invoice_can_be_credited_with_what_it_was_paid() {
    let (w, _) = paid(40);
    w.lockbox.cancel_invoice(&1);
    assert_eq!(w.lockbox.status().books.applied, 40);
    let too_much = Err(Ok(Error::InvalidAmount));
    assert_eq!(w.lockbox.try_credit_note(&1, &41, &41), too_much);
    assert_eq!(w.lockbox.credit_note(&1, &15, &15), 15);
    assert_eq!(w.lockbox.credit_note(&1, &40, &25), 25);
    assert_eq!(stands(&w), (0, 40, InvoiceStatus::Cancelled));
    assert_eq!(w.lockbox.try_credit_note(&1, &41, &41), too_much);
    assert_eq!(w.lockbox.status().books.credits, 40);
    w.assert_tied_out();
}

#[test]
fn the_seller_pays_for_it_and_never_more_than_they_allowed() {
    let (w, a) = paid(100);
    let before = w.lockbox.status();
    // One unit too little does not do, and nothing has happened.
    for limit in [39, 0, -1] {
        let refused = Err(Ok(Error::LimitExceeded));
        assert_eq!(w.lockbox.try_credit_note(&1, &40, &limit), refused);
    }
    // Nor can anybody allow for more than their wallet holds.
    assert!(w.lockbox.try_credit_note(&1, &40, &501).is_err());
    assert_eq!(stands(&w), (100, 0, InvoiceStatus::Paid));
    assert_eq!((w.lockbox.status(), w.balance(&w.seller)), (before, 500));

    // What was allowed for and not needed is back in the same call.
    assert_eq!(w.lockbox.credit_note(&1, &40, &500), 40);
    assert_eq!(w.balance(&w.seller), 460);
    // Whether what was paid has gone to the treasury makes no difference.
    assert_eq!(w.lockbox.sweep(), 100);
    assert_eq!(w.lockbox.credit_note(&1, &41, &1), 1);
    assert_eq!(w.balance(&w.seller), 459);
    let books = w.lockbox.status().books;
    assert_eq!(
        (books.swept, books.given_back, books.credits),
        (100, 41, 41)
    );
    w.assert_tied_out();

    // Less than nothing is not a limit, even where nothing would be needed.
    w.lockbox.create_invoice(&2, &100, mux(&a, None));
    let refused = Err(Ok(Error::LimitExceeded));
    assert_eq!(w.lockbox.try_credit_note(&2, &10, &-1), refused);
}

/// Whoever steals the seller's key can name themself as a customer. It gets
/// them nothing that is in the lockbox, or that comes to it.
#[test]
fn the_sellers_key_takes_nothing_out_of_a_lockbox() {
    let w = World::new();
    let (buyer, thief) = (w.funded(10_000), w.funded(0));
    w.lockbox.create_invoice(&1, &700, mux(&buyer, None));
    w.lockbox.pay(&buyer, &1, &700, &None);

    // An invoice that says a refund is the thief's, paid in good faith, and
    // money that a deceived checker released to another one.
    let address = w.lockbox.create_invoice(&9_001, &5_000, mux(&thief, None));
    w.token.transfer(&buyer, &address, &5_000);
    w.lockbox.collect(&9_001);
    w.token.transfer(&buyer, w.id(), &300);
    w.lockbox.create_invoice(&9_002, &300, mux(&thief, None));
    w.lockbox.propose(&w.evidence(1), &0, &9_002, &300);
    w.lockbox.approve(&w.evidence(1), &0, &9_002, &300);

    for (invoice, amount) in [(9_001, 5_000), (9_002, 300)] {
        let refused = Err(Ok(Error::LimitExceeded));
        let note = |limit: i128| w.lockbox.try_credit_note(&invoice, &amount, &limit);
        assert_eq!(note(0), refused);
        assert!(note(amount).is_err(), "the seller's wallet is empty");
    }
    assert_eq!(w.lockbox.status().books.credits, 0);
    assert_eq!(w.lockbox.sweep(), 6_000);
    assert_eq!((w.balance(&w.treasury), w.balance(&thief)), (6_000, 0));
    w.assert_tied_out();
}

#[test]
fn a_release_is_capped_at_what_a_credit_note_left() {
    let (w, a) = paid(0);
    w.token.transfer(&a, w.id(), &100);
    w.lockbox.propose(&w.evidence(1), &0, &1, &100);
    w.lockbox.credit_note(&1, &30, &0);
    w.lockbox.approve(&w.evidence(1), &0, &1, &100);
    assert_eq!(stands(&w), (70, 30, InvoiceStatus::Paid));
    assert_eq!(w.lockbox.status().books.parked, 30);
    w.assert_tied_out();
}

/// Money that somebody sent to the lockbox itself can be made good to them
/// without a third way out: an invoice in their name, a release that two
/// people agree to, and a credit note. The treasury gets what they sent, and
/// the seller pays them as much.
#[test]
fn whoever_sent_unexplained_money_can_be_paid_back() {
    let w = World::new();
    let sender = w.funded(75);
    w.asset.mint(&w.seller, &75);
    w.token.transfer(&sender, w.id(), &75);
    w.lockbox.create_invoice(&9, &75, mux(&sender, None));
    w.lockbox.propose(&w.evidence(1), &0, &9, &75);
    w.lockbox.approve(&w.evidence(1), &0, &9, &75);
    assert_eq!(w.lockbox.credit_note(&9, &75, &75), 75);
    let back = w.lockbox.refund(&w.seller, &2, &1, &75, mux(&sender, None));
    assert_eq!((back, w.lockbox.sweep()), (75, 75));
    let held = [&sender, &w.seller, &w.treasury].map(|who| w.balance(who));
    assert_eq!(held, [75, 0, 75]);
    w.assert_tied_out();
}

#[test]
fn what_a_credit_note_gives_back_waits_for_a_shortfall_like_any_credit() {
    let (w, a) = paid(100);
    w.asset.clawback(&w.id(), &60);
    // The books can be put right at any time. Nothing leaves.
    assert_eq!(w.lockbox.credit_note(&1, &100, &100), 100);
    let short = Err(Ok(Error::Shortfall));
    let to = || mux(&a, Some(8));
    assert_eq!(w.lockbox.try_refund(&a, &2, &1, &100, to()), short);
    w.lockbox.cover(&a, &60);
    assert_eq!(w.lockbox.refund(&a, &2, &1, &100, to()), 100);
    w.assert_tied_out();
}

#[test]
fn only_the_seller_gives_credit_and_nobody_can_make_a_signed_note_fail() {
    let (w, a) = paid(100);
    let note = |total: i128, limit: i128| (1_u64, total, limit).into_val(&w.env);
    let transfer = |amount: i128| MockAuthInvoke {
        contract: &w.token.address,
        fn_name: "transfer",
        args: (w.seller.clone(), w.id(), amount).into_val(&w.env),
        sub_invokes: &[],
    };
    for who in [&a, &w.treasury, &w.maker, &w.checker] {
        let beneath = [transfer(40)];
        w.env
            .mock_auths(&[sign(&w, who, "credit_note", note(40, 40), &beneath)]);
        assert!(w.lockbox.try_credit_note(&1, &40, &40).is_err());
    }
    // A signature for one credit note is not good for another, and money is
    // taken only if the seller signed for that very amount.
    for (total, beneath) in [(41, &[transfer(40)][..]), (40, &[]), (40, &[transfer(39)])] {
        w.env
            .mock_auths(&[sign(&w, &w.seller, "credit_note", note(40, 40), beneath)]);
        assert!(w.lockbox.try_credit_note(&1, &total, &40).is_err());
    }
    assert_eq!(w.balance(&w.seller), 500);

    // Signed with 30 of 100 paid, allowing for ten more. By the time it gets
    // there somebody has paid five of those and swept the lot.
    let (w, _) = paid(30);
    w.lockbox.pay(&w.funded(5), &1, &5, &None);
    w.lockbox.sweep();
    let beneath = [MockAuthInvoke {
        contract: &w.token.address,
        fn_name: "transfer",
        args: (w.seller.clone(), w.id(), 40_i128).into_val(&w.env),
        sub_invokes: &[],
    }];
    let args = (1_u64, 100_i128, 40_i128).into_val(&w.env);
    w.env
        .mock_auths(&[sign(&w, &w.seller, "credit_note", args, &beneath)]);
    assert_eq!(w.lockbox.credit_note(&1, &100, &40), 35);
    assert_eq!(w.balance(&w.seller), 465);
    w.assert_tied_out();
}
