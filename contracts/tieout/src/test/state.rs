//! What a lockbox's state says about it. Whoever opens a lockbox for the
//! first time, long after the network has forgotten its events, has to find
//! every invoice, every proposal that waits and every entry of the journal.

extern crate std;

use super::{mux, World};
use crate::*;
use soroban_sdk::{testutils::Ledger as _, vec, Vec};

#[test]
fn every_invoice_is_listed_in_the_order_it_was_recorded() {
    let w = World::new();
    let a = w.funded(0);
    let listed = |page: u32| {
        w.lockbox
            .invoices(&page)
            .iter()
            .collect::<std::vec::Vec<_>>()
    };
    assert!(listed(0).is_empty());
    assert_eq!(w.lockbox.status().books.invoices, 0);

    // Numbers as sellers use them, which nobody could guess.
    let mut numbers = std::vec![20_260_001_u64, 7, u64::MAX, 0];
    for number in &numbers {
        w.lockbox.create_invoice(number, &100, mux(&a, None));
    }
    // Two lists, the second of which goes over the end of a page, and a last one.
    for first in [300_u64, 500, 900] {
        let mut list: Vec<Terms> = Vec::new(&w.env);
        for invoice in first..first + if first == 900 { 7 } else { 20 } {
            numbers.push(invoice);
            list.push_back(Terms {
                invoice,
                amount: 5,
                customer: mux(&a, None),
            });
        }
        w.lockbox.create_many(&list);
        assert_eq!(w.lockbox.status().books.invoices, numbers.len() as u64);
        assert_eq!([listed(0), listed(1)].concat(), numbers);
    }
    assert_eq!([0, 1, 2].map(|page| listed(page).len()), [50, 1, 0]);

    // What was refused is not there, and neither is anything that came with it.
    let again = |invoice| Terms {
        invoice,
        amount: 5,
        customer: mux(&a, None),
    };
    let refused = Err(Ok(Error::InvoiceExists));
    assert_eq!(w.lockbox.try_create_invoice(&7, &5, mux(&a, None)), refused);
    let list = vec![&w.env, again(1_000), again(7)];
    assert!(w.lockbox.try_create_many(&list).is_err());
    assert_eq!(w.lockbox.status().books.invoices, 51);
    assert_eq!(listed(1), [906]);
    // A cancelled one is.
    w.lockbox.cancel_invoice(&7);
    assert_eq!(listed(0)[1], 7);
    assert_eq!(w.lockbox.close().invoices, 51);
}

#[test]
fn the_journal_can_be_read_back_and_gives_the_hash() {
    let w = World::new();
    let a = w.funded(10_000);
    let mut expected = std::vec![];
    assert_eq!(w.journal(), expected);
    // The page being filled is as long as a full one, and nothing comes after its last entry.
    let nothing_after = |entries: u32| {
        let kept = || w.env.storage().instance().get::<_, Bytes>(&Key::Page);
        let page = w.env.as_contract(&w.id(), kept).unwrap();
        page.len() == 50 * 49 && page.slice(entries * 49..).iter().all(|byte| byte == 0)
    };
    assert!(nothing_after(0));
    w.lockbox.create_invoice(&9, &100, mux(&a, None));
    for n in 1..=48_u64 {
        w.env.ledger().with_mut(|l| l.timestamp = 1_000 * n);
        w.lockbox.pay(&a, &9, &10, &None);
        let applied = if n <= 10 { 10 } else { 0 };
        expected.push((KIND_PAY_LINK, 9, 10, applied, 1_000 * n));
    }
    assert_eq!(w.journal(), expected);
    let pages = || [0, 1, 2].map(|page| w.lockbox.journal(&page).len());
    assert_eq!(pages(), [48 * 49, 0, 0]);
    assert!(nothing_after(48));

    // Five more, of other kinds, which go over the end of a page.
    let now = u64::MAX - 1;
    w.env.ledger().with_mut(|l| l.timestamp = now);
    w.token.transfer(&a, w.id(), &7);
    w.lockbox.sweep();
    assert_eq!(pages(), [50 * 49, 0, 0]);
    assert!(nothing_after(0));
    w.lockbox.refund(&w.seller, &11, &1, &10, mux(&a, None));
    w.asset.clawback(&w.id(), &3);
    w.lockbox.cover(&a, &3);
    expected.extend([
        (KIND_PARKED, 0, 7, 0, now),
        (KIND_SWEEP, 0, 100, 0, now),
        (KIND_REFUND, 11, 10, 0, now),
        (KIND_SHORTFALL, 0, 3, 0, now),
        (KIND_COVERED, 0, 3, 0, now),
    ]);
    assert_eq!(w.journal(), expected);
    assert_eq!(pages(), [50 * 49, 3 * 49, 0]);
    assert!(nothing_after(3));
}

#[test]
fn proposals_are_listed_for_as_long_as_they_wait() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.create_invoice(&2, &100, mux(&a, None));
    w.token.transfer(&a, w.id(), &90);
    let (one, two) = (w.evidence(1), w.evidence(2));
    let waits = |tx: &BytesN<32>, index, invoice, amount| Proposal {
        tx: tx.clone(),
        index,
        invoice,
        amount,
    };
    assert_eq!(w.lockbox.proposals(), vec![&w.env]);

    // One transaction can bring several transfers, so the place in it counts.
    w.lockbox.propose(&one, &0, &1, &10);
    w.lockbox.propose(&one, &1, &2, &20);
    w.lockbox.propose(&two, &0, &1, &30);
    let all = [
        waits(&one, 0, 1, 10),
        waits(&one, 1, 2, 20),
        waits(&two, 0, 1, 30),
    ];
    assert_eq!(w.lockbox.proposals(), Vec::from_array(&w.env, all.clone()));
    let exists = Err(Ok(Error::ProposalExists));
    assert_eq!(w.lockbox.try_propose(&one, &1, &1, &5), exists);
    // An approval of other terms takes nothing off the list.
    let changed = Err(Ok(Error::ProposalChanged));
    assert_eq!(w.lockbox.try_approve(&one, &1, &2, &21), changed);
    assert_eq!(w.lockbox.proposals().len(), 3);

    w.lockbox.reject(&one, &1);
    let left = vec![&w.env, all[0].clone(), all[2].clone()];
    assert_eq!(w.lockbox.proposals(), left);
    w.lockbox.approve(&one, &0, &1, &10);
    assert_eq!(w.lockbox.proposals(), vec![&w.env, all[2].clone()]);
    w.lockbox.withdraw(&two, &0);
    assert_eq!(w.lockbox.proposals(), vec![&w.env]);
    let none = Error::ProposalNotFound;
    assert_eq!(w.lockbox.try_withdraw(&two, &0), Err(Ok(none)));
    let again = w.lockbox.try_approve(&one, &0, &1, &10);
    assert_eq!(again, Err(Ok(none)));
    w.assert_tied_out();
}

#[test]
fn no_more_than_twenty_proposals_wait_at_a_time() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.token.transfer(&a, w.id(), &100);
    for n in 1..=20 {
        w.lockbox.propose(&w.evidence(n), &0, &1, &1);
    }
    let full = Err(Ok(Error::TooMany));
    assert_eq!(w.lockbox.try_propose(&w.evidence(21), &0, &1, &1), full);

    // The checker can always decide, which makes room.
    w.lockbox.reject(&w.evidence(12), &0);
    w.lockbox.propose(&w.evidence(21), &0, &1, &1);
    assert_eq!(w.lockbox.proposals().len(), 20);
    assert_eq!(w.lockbox.status().books.reserved, 20);
    w.assert_tied_out();
}
