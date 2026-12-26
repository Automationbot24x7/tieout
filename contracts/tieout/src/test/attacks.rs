//! Things that must fail, and the exact authorisations each call needs.

extern crate std;

use super::{mux, World};
use crate::{Books, Error, Terms};
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    vec, Address, IntoVal,
};

#[test]
fn collecting_an_empty_address_fails_and_deploys_nothing() {
    let w = World::new();
    let a = w.funded(100);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));

    assert_eq!(w.lockbox.try_collect(&1), Err(Ok(Error::NothingToCollect)));

    assert!(!w.lockbox.invoice_address(&1).exists());
    assert_eq!(w.lockbox.status().books.receipts, 0);
    assert_eq!(w.lockbox.try_collect(&99), Err(Ok(Error::InvoiceNotFound)));
}

#[test]
fn collecting_one_invoice_cannot_reach_another_invoices_money() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    let address_2 = w.lockbox.create_invoice(&2, &500, mux(&a, None));
    w.token.transfer(&a, &address_2, &500);

    assert_eq!(w.lockbox.try_collect(&1), Err(Ok(Error::NothingToCollect)));

    assert_eq!(w.lockbox.uncollected(&2), 500);
    assert_eq!(w.lockbox.invoice(&1).paid, 0);
}

#[test]
fn only_the_lockbox_can_call_a_collector() {
    let w = World::strict();
    let a = w.funded(1_000);
    w.env.mock_all_auths();
    let address = w.lockbox.create_invoice(&2, &500, mux(&a, None));
    w.token.transfer(&a, &address, &200);
    w.lockbox.collect(&2);
    w.token.transfer(&a, &address, &300);

    // With authorisation enforced, a direct call to the collector is refused,
    // so nobody can turn attributed money into parked money.
    w.env.set_auths(&[]);
    let collector = crate::CollectorClient::new(&w.env, &address);
    assert!(collector.try_sweep(&w.token.address).is_err());
    assert_eq!(w.lockbox.uncollected(&2), 300);

    assert_eq!(w.lockbox.collect(&2), 300);
}

#[test]
fn refund_goes_only_to_the_recorded_recipient() {
    let w = World::new();
    let payer = w.funded(1_000);
    let thief = Address::generate(&w.env);
    w.lockbox.create_invoice(&1, &100, mux(&payer, None));
    let receipt = w.lockbox.pay(&payer, &1, &150, &Some(7));
    let refund = |to: &Address, id: Option<u64>, amount: i128, request: u64| {
        w.lockbox
            .try_refund(&w.seller, &receipt, &request, &amount, mux(to, id))
    };

    assert_eq!(
        refund(&thief, Some(7), 50, 1),
        Err(Ok(Error::WrongRecipient))
    );
    assert_eq!(
        refund(&w.seller, Some(7), 50, 1),
        Err(Ok(Error::WrongRecipient))
    );
    assert_eq!(
        refund(&payer, Some(8), 50, 1),
        Err(Ok(Error::WrongRecipient)),
        "wrong sub-account"
    );
    assert_eq!(
        refund(&payer, None, 50, 1),
        Err(Ok(Error::WrongRecipient)),
        "missing sub-account"
    );
    assert_eq!(refund(&payer, Some(7), 0, 1), Err(Ok(Error::InvalidAmount)));
    assert_eq!(
        w.lockbox
            .try_refund(&w.seller, &99, &1, &1, mux(&payer, Some(7))),
        Err(Ok(Error::ReceiptNotFound))
    );

    assert_eq!(refund(&payer, Some(7), 20, 1), Ok(Ok(20)));
    assert_eq!(
        refund(&payer, Some(7), 20, 1),
        Err(Ok(Error::RequestUsed)),
        "a retry cannot pay twice"
    );
    // Asking for more than is left sends what is left, never more.
    assert_eq!(refund(&payer, Some(7), 31, 2), Ok(Ok(30)));
    assert_eq!(refund(&payer, Some(7), 1, 3), Err(Ok(Error::NoCredit)));
    assert_eq!(w.balance(&payer), 1_000 - 100);
    w.assert_tied_out();
}

#[test]
fn a_stranger_cannot_trigger_a_refund() {
    let w = World::new();
    let payer = w.funded(1_000);
    let stranger = Address::generate(&w.env);
    w.lockbox.create_invoice(&1, &100, mux(&payer, None));
    let receipt = w.lockbox.pay(&payer, &1, &150, &None);

    assert_eq!(
        w.lockbox
            .try_refund(&stranger, &receipt, &1, &50, mux(&payer, None)),
        Err(Ok(Error::NotAuthorized))
    );
}

#[test]
fn the_lockbox_cannot_be_named_as_a_party() {
    let w = World::new();
    let a = w.funded(1_000);
    assert_eq!(
        w.lockbox.try_create_invoice(&1, &100, mux(&w.id(), None)),
        Err(Ok(Error::InvalidAddress))
    );
    assert_eq!(
        w.lockbox.try_create_invoice(&1, &0, mux(&a, None)),
        Err(Ok(Error::InvalidAmount))
    );
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    assert_eq!(
        w.lockbox.try_create_invoice(&1, &100, mux(&a, None)),
        Err(Ok(Error::InvoiceExists))
    );
    assert_eq!(
        w.lockbox.try_pay(&a, &1, &0, &None),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        w.lockbox.try_pay(&a, &2, &10, &None),
        Err(Ok(Error::InvoiceNotFound))
    );
}

#[test]
fn a_release_is_capped_at_what_the_invoice_owes_and_never_creates_credit() {
    let w = World::new();
    let c = w.funded(1_000);
    w.lockbox.create_invoice(&4, &250, mux(&c, None));
    w.token.transfer(&c, w.id(), &300);

    assert_eq!(
        w.lockbox.try_propose(&w.evidence(1), &0, &4, &301),
        Err(Ok(Error::ExceedsParked))
    );
    assert_eq!(
        w.lockbox.try_propose(&w.evidence(1), &0, &9, &10),
        Err(Ok(Error::InvoiceNotFound))
    );

    // 300 is parked but the invoice only owes 250.
    w.lockbox.propose(&w.evidence(1), &0, &4, &300);
    assert_eq!(
        w.lockbox.try_propose(&w.evidence(1), &0, &4, &1),
        Err(Ok(Error::ProposalExists))
    );
    assert_eq!(w.lockbox.try_close(), Err(Ok(Error::ProposalsPending)));
    let receipt = w.lockbox.approve(&w.evidence(1), &0, &4, &300);

    // 250 is applied; the other 50 goes back to parked, not to a credit.
    let r = w.lockbox.receipt(&receipt);
    assert_eq!((r.amount, r.applied, r.credit), (250, 250, 0));
    let books = w.lockbox.status().books;
    assert_eq!((books.credits, books.parked, books.reserved), (0, 50, 0));
    // The same transfer cannot back more than the 50 that release left over.
    assert_eq!(
        w.lockbox.try_propose(&w.evidence(1), &0, &4, &51),
        Err(Ok(Error::EvidenceUsed))
    );
    assert_eq!(
        w.lockbox.try_approve(&w.evidence(2), &0, &4, &1),
        Err(Ok(Error::ProposalNotFound))
    );
    w.assert_tied_out();
}

#[test]
fn a_one_stroop_payment_cannot_block_a_release() {
    let w = World::new();
    let c = w.funded(1_000);
    let pest = w.funded(1);
    w.lockbox.create_invoice(&4, &250, mux(&c, None));
    w.token.transfer(&c, w.id(), &250);
    w.lockbox.propose(&w.evidence(1), &0, &4, &250);

    // Someone pays one unit of the invoice before the checker acts.
    w.lockbox.pay(&pest, &4, &1, &None);
    w.lockbox.approve(&w.evidence(1), &0, &4, &250);

    assert_eq!(w.lockbox.invoice(&4).status, crate::InvoiceStatus::Paid);
    let books = w.lockbox.status().books;
    assert_eq!((books.applied, books.credits, books.parked), (250, 0, 1));
    w.assert_tied_out();
}

#[test]
fn refund_request_numbers_belong_to_their_receipt() {
    let w = World::new();
    let victim = w.funded(1_000);
    let pest = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&victim, None));
    w.lockbox.create_invoice(&2, &100, mux(&pest, None));
    let owed = w.lockbox.pay(&victim, &1, &150, &None);
    let dust = w.lockbox.pay(&pest, &2, &101, &None);

    // The pest uses up request number 77 on its own receipt first.
    w.lockbox.refund(&pest, &dust, &77, &1, mux(&pest, None));

    // The seller's refund to the victim under the same number still works.
    w.lockbox
        .refund(&w.seller, &owed, &77, &50, mux(&victim, None));
    assert_eq!(w.balance(&victim), 1_000 - 100);
    w.assert_tied_out();
}

#[test]
fn collect_many_refuses_more_than_ten_invoices() {
    let w = World::new();
    let mut ids = soroban_sdk::Vec::new(&w.env);
    for n in 1..=11_u64 {
        ids.push_back(n);
    }
    assert_eq!(w.lockbox.try_collect_many(&ids), Err(Ok(Error::TooMany)));
}

#[test]
fn create_many_records_all_of_a_list_or_none_of_it() {
    let w = World::new();
    let a = Address::generate(&w.env);
    w.lockbox.create_invoice(&5, &100, mux(&a, None));
    let books = w.lockbox.status().books;
    let terms = |invoice, amount, customer: &Address| Terms {
        invoice,
        amount,
        customer: mux(customer, None),
    };

    // Two good invoices, then one that cannot be recorded.
    for (bad, why) in [
        (terms(5, 100, &a), Error::InvoiceExists),
        (terms(1, 100, &a), Error::InvoiceExists), // twice in the same list
        (terms(3, 0, &a), Error::InvalidAmount),
        (terms(3, -1, &a), Error::InvalidAmount),
        (terms(3, 100, &w.id()), Error::InvalidAddress),
    ] {
        let list = vec![&w.env, terms(1, 100, &a), terms(2, 100, &a), bad];
        assert_eq!(w.lockbox.try_create_many(&list), Err(Ok(why)));
        for n in 1..=3_u64 {
            assert_eq!(
                w.lockbox.try_invoice(&n),
                Err(Ok(Error::InvoiceNotFound)),
                "invoice {n} was recorded by a call that failed"
            );
        }
    }

    // Twenty are recorded in one call. Twenty-one are refused.
    let mut list = vec![&w.env];
    for n in 100..120_u64 {
        list.push_back(terms(n, 100, &a));
    }
    assert_eq!(w.lockbox.create_many(&list).len(), 20);
    let mut list = vec![&w.env];
    for n in 200..221_u64 {
        list.push_back(terms(n, 100, &a));
    }
    assert_eq!(w.lockbox.try_create_many(&list), Err(Ok(Error::TooMany)));
    let books = Books {
        invoices: 21,
        ..books
    };
    let after = w.lockbox.status().books;
    assert_eq!(after, books, "recording invoices moves no money");
}

#[test]
fn nothing_is_released_to_an_invoice_that_owes_nothing() {
    let w = World::new();
    let c = w.funded(1_000);
    w.lockbox.create_invoice(&4, &250, mux(&c, None));
    w.token.transfer(&c, w.id(), &250);
    w.lockbox.propose(&w.evidence(1), &0, &4, &250);

    // The invoice is paid in full another way before the checker acts.
    w.lockbox.pay(&c, &4, &250, &None);

    assert_eq!(
        w.lockbox.try_approve(&w.evidence(1), &0, &4, &250),
        Err(Ok(Error::NothingDue))
    );
    w.lockbox.reject(&w.evidence(1), &0);
    assert_eq!(w.lockbox.status().books.parked, 250);
    w.assert_tied_out();
}

#[test]
fn a_clawback_is_booked_and_stops_money_leaving_until_it_is_covered() {
    let w = World::new();
    let a = w.funded(1_000);
    let lost = w.funded(100);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    let receipt = w.lockbox.pay(&a, &1, &150, &None);

    w.asset.clawback(&w.id(), &40);

    assert_eq!(w.lockbox.status().shortfall, 40);
    assert_eq!(w.lockbox.try_sweep(), Err(Ok(Error::Shortfall)));
    assert_eq!(
        w.lockbox
            .try_refund(&w.seller, &receipt, &1, &50, mux(&a, None)),
        Err(Ok(Error::Shortfall))
    );
    assert_eq!(w.lockbox.try_close(), Err(Ok(Error::Shortfall)));

    // Payments are still accepted and correctly booked, and the shortfall is
    // now in the books and the journal.
    w.lockbox.pay(&a, &1, &5, &None);
    let status = w.lockbox.status();
    assert_eq!((status.shortfall, status.books.shortfall), (40, 40));

    // Someone's stray transfer of exactly the missing amount is parked. It
    // does not quietly fill the hole.
    w.token.transfer(&lost, w.id(), &40);
    assert_eq!(w.lockbox.park(), 40);
    assert_eq!(w.lockbox.status().shortfall, 40);
    assert_eq!(w.lockbox.try_sweep(), Err(Ok(Error::Shortfall)));

    // Only `cover` clears it, and it never keeps more than is missing.
    assert_eq!(w.lockbox.try_cover(&a, &0), Err(Ok(Error::InvalidAmount)));
    assert_eq!(w.lockbox.cover(&a, &15), 15);
    assert_eq!(w.lockbox.try_sweep(), Err(Ok(Error::Shortfall)));
    let before = w.balance(&a);
    assert_eq!(w.lockbox.cover(&a, &100), 25);
    assert_eq!(w.balance(&a), before - 25);
    assert_eq!(w.lockbox.try_cover(&a, &1), Err(Ok(Error::NoShortfall)));

    assert_eq!(w.lockbox.sweep(), 100);
    w.lockbox
        .refund(&w.seller, &receipt, &1, &50, mux(&a, None));
    assert_eq!(w.lockbox.status().books.parked, 40);
    w.assert_tied_out();
}

// ---- exact authorisations ------------------------------------------------------

/// Mocks a single authorisation: `who` signs `function(args)` on the lockbox,
/// with `sub` nested beneath it.
pub fn sign<'a>(
    w: &'a World,
    who: &'a Address,
    function: &'a str,
    args: soroban_sdk::Vec<soroban_sdk::Val>,
    sub: &'a [MockAuthInvoke<'a>],
) -> MockAuth<'a> {
    MockAuth {
        address: who,
        invoke: std::boxed::Box::leak(std::boxed::Box::new(MockAuthInvoke {
            contract: &w.lockbox.address,
            fn_name: function,
            args,
            sub_invokes: sub,
        })),
    }
}

#[test]
fn only_the_seller_creates_cancels_and_closes() {
    let w = World::strict();
    let stranger = Address::generate(&w.env);
    let a = Address::generate(&w.env);
    let args = (1_u64, 100_i128, mux(&a, None)).into_val(&w.env);

    w.env
        .mock_auths(&[sign(&w, &stranger, "create_invoice", args, &[])]);
    assert!(w
        .lockbox
        .try_create_invoice(&1, &100, mux(&a, None))
        .is_err());

    let args = (1_u64, 100_i128, mux(&a, None)).into_val(&w.env);
    w.env
        .mock_auths(&[sign(&w, &w.seller, "create_invoice", args, &[])]);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));

    // The same for a list, and a signature for one list is not good for another.
    let list = |amount| {
        let terms = |invoice| Terms {
            invoice,
            amount,
            customer: mux(&a, None),
        };
        vec![&w.env, terms(2), terms(3)]
    };
    for (who, signed) in [(&stranger, 100_i128), (&w.seller, 99)] {
        let args = (list(signed),).into_val(&w.env);
        w.env.mock_auths(&[sign(&w, who, "create_many", args, &[])]);
        assert!(w.lockbox.try_create_many(&list(100)).is_err());
    }
    let args = (list(100),).into_val(&w.env);
    w.env
        .mock_auths(&[sign(&w, &w.seller, "create_many", args, &[])]);
    assert_eq!(w.lockbox.create_many(&list(100)).len(), 2);

    w.env.mock_auths(&[sign(
        &w,
        &stranger,
        "cancel_invoice",
        (1_u64,).into_val(&w.env),
        &[],
    )]);
    assert!(w.lockbox.try_cancel_invoice(&1).is_err());
    w.env.mock_auths(&[sign(
        &w,
        &w.seller,
        "cancel_invoice",
        (1_u64,).into_val(&w.env),
        &[],
    )]);
    w.lockbox.cancel_invoice(&1);
    w.env
        .mock_auths(&[sign(&w, &stranger, "close", ().into_val(&w.env), &[])]);
    assert!(w.lockbox.try_close().is_err());
    w.env
        .mock_auths(&[sign(&w, &w.seller, "close", ().into_val(&w.env), &[])]);
    w.lockbox.close();
}

#[test]
fn pay_needs_the_payers_signature_over_the_exact_transfer() {
    let w = World::strict();
    let payer = w.funded(1_000);
    let args = (1_u64, 100_i128, mux(&payer, None)).into_val(&w.env);
    w.env
        .mock_auths(&[sign(&w, &w.seller, "create_invoice", args, &[])]);
    w.lockbox.create_invoice(&1, &100, mux(&payer, None));
    let pay_args = || (payer.clone(), 1_u64, 100_i128, None::<u64>).into_val(&w.env);
    let transfer = |amount: i128| MockAuthInvoke {
        contract: &w.token.address,
        fn_name: "transfer",
        args: (payer.clone(), w.id(), amount).into_val(&w.env),
        sub_invokes: &[],
    };

    // No signature at all.
    w.env.set_auths(&[]);
    assert!(w.lockbox.try_pay(&payer, &1, &100, &None).is_err());

    // A signature for `pay` that does not cover the token transfer.
    w.env
        .mock_auths(&[sign(&w, &payer, "pay", pay_args(), &[])]);
    assert!(w.lockbox.try_pay(&payer, &1, &100, &None).is_err());

    // A signature covering a transfer of a different amount.
    let wrong = [transfer(99)];
    w.env
        .mock_auths(&[sign(&w, &payer, "pay", pay_args(), &wrong)]);
    assert!(w.lockbox.try_pay(&payer, &1, &100, &None).is_err());

    // The exact tree: pay, with the transfer of 100 to the lockbox beneath it.
    let exact = [transfer(100)];
    w.env
        .mock_auths(&[sign(&w, &payer, "pay", pay_args(), &exact)]);
    w.lockbox.pay(&payer, &1, &100, &None);
    assert_eq!(w.lockbox.invoice(&1).paid, 100);
}

#[test]
fn maker_and_checker_cannot_stand_in_for_each_other() {
    let w = World::strict();
    let c = w.funded(1_000);
    w.env.mock_all_auths();
    w.lockbox.create_invoice(&4, &250, mux(&c, None));
    w.token.transfer(&c, w.id(), &250);
    let ev = w.evidence(1);
    let propose_args = || (ev.clone(), 0_u32, 4_u64, 250_i128).into_val(&w.env);
    let decide_args = || (ev.clone(), 0_u32).into_val(&w.env);
    let approve_args = || (ev.clone(), 0_u32, 4_u64, 250_i128).into_val(&w.env);

    // The checker cannot propose; nor can the seller.
    w.env
        .mock_auths(&[sign(&w, &w.checker, "propose", propose_args(), &[])]);
    assert!(w.lockbox.try_propose(&ev, &0, &4, &250).is_err());
    w.env
        .mock_auths(&[sign(&w, &w.seller, "propose", propose_args(), &[])]);
    assert!(w.lockbox.try_propose(&ev, &0, &4, &250).is_err());

    w.env
        .mock_auths(&[sign(&w, &w.maker, "propose", propose_args(), &[])]);
    w.lockbox.propose(&ev, &0, &4, &250);

    // The maker cannot approve its own proposal.
    w.env
        .mock_auths(&[sign(&w, &w.maker, "approve", approve_args(), &[])]);
    assert!(w.lockbox.try_approve(&ev, &0, &4, &250).is_err());

    // The checker cannot withdraw for the maker; the maker cannot reject.
    w.env
        .mock_auths(&[sign(&w, &w.checker, "withdraw", decide_args(), &[])]);
    assert!(w.lockbox.try_withdraw(&ev, &0).is_err());
    w.env
        .mock_auths(&[sign(&w, &w.maker, "reject", decide_args(), &[])]);
    assert!(w.lockbox.try_reject(&ev, &0).is_err());

    // Each can do its own with that one signature, and it is proposed again.
    for (who, call) in [(&w.maker, "withdraw"), (&w.checker, "reject")] {
        w.env.mock_auths(&[sign(&w, who, call, decide_args(), &[])]);
        match call {
            "withdraw" => w.lockbox.withdraw(&ev, &0),
            _ => w.lockbox.reject(&ev, &0),
        };
        w.env
            .mock_auths(&[sign(&w, &w.maker, "propose", propose_args(), &[])]);
        w.lockbox.propose(&ev, &0, &4, &250);
    }

    w.env
        .mock_auths(&[sign(&w, &w.checker, "approve", approve_args(), &[])]);
    // A signature over one invoice and amount approves nothing else.
    assert!(w.lockbox.try_approve(&ev, &0, &4, &249).is_err());
    w.lockbox.approve(&ev, &0, &4, &250);
    assert_eq!(w.lockbox.invoice(&4).paid, 250);
}

#[test]
fn one_key_cannot_be_both_maker_and_checker() {
    use crate::TieOut;
    let w = World::new();
    let same = Address::generate(&w.env);
    let hash = w
        .env
        .deployer()
        .upload_contract_wasm(super::collector::WASM);
    let result = super::deploying(|| {
        w.env.register(
            TieOut,
            (
                w.seller.clone(),
                w.treasury.clone(),
                w.token.address.clone(),
                same.clone(),
                same.clone(),
                hash,
            ),
        )
    });
    assert_eq!(result, Err(Error::InvalidAddress as u32));
}

#[test]
fn a_pooled_contract_pays_with_only_its_owners_signature() {
    let w = World::strict();
    let owner = Address::generate(&w.env);
    let pooled = w.env.register(super::pooled_payer::WASM, (owner.clone(),));
    w.asset.mock_all_auths().mint(&pooled, &1_000);
    w.env.mock_all_auths();
    w.lockbox.create_invoice(&3, &900, mux(&w.seller, None));

    // Only the owner signs, and only for `pay_for`. The nested token transfer
    // is authorised by the pooled contract itself.
    let args = (w.id(), w.token.address.clone(), 3_u64, 950_i128, 77_u64).into_val(&w.env);
    w.env.mock_auths(&[MockAuth {
        address: &owner,
        invoke: &MockAuthInvoke {
            contract: &pooled,
            fn_name: "pay_for",
            args,
            sub_invokes: &[],
        },
    }]);
    let receipt = super::pooled_payer::Client::new(&w.env, &pooled).pay_for(
        &w.id(),
        &w.token.address,
        &3,
        &950,
        &77,
    );

    let r = w.lockbox.receipt(&receipt);
    assert_eq!(
        (r.credit, r.refund_to.clone(), r.refund_id),
        (50, pooled.clone(), Some(77))
    );
    w.env.mock_all_auths();
    w.lockbox
        .refund(&w.seller, &receipt, &1, &50, mux(&pooled, Some(77)));
    assert_eq!(w.balance(&pooled), 100);
    w.assert_tied_out();
}

#[test]
fn a_refund_needs_the_signature_of_the_caller_it_names() {
    let w = World::strict();
    let payer = w.funded(1_000);
    let stranger = Address::generate(&w.env);
    w.env.mock_all_auths();
    w.lockbox.create_invoice(&1, &100, mux(&payer, None));
    let receipt = w.lockbox.pay(&payer, &1, &150, &None);
    let args = || (w.seller.clone(), receipt, 1_u64, 50_i128, mux(&payer, None)).into_val(&w.env);

    // Naming the seller as caller is not enough: the seller must sign.
    w.env
        .mock_auths(&[sign(&w, &stranger, "refund", args(), &[])]);
    assert!(w
        .lockbox
        .try_refund(&w.seller, &receipt, &1, &50, mux(&payer, None))
        .is_err());

    w.env
        .mock_auths(&[sign(&w, &w.seller, "refund", args(), &[])]);
    w.lockbox
        .refund(&w.seller, &receipt, &1, &50, mux(&payer, None));
    assert_eq!(w.balance(&payer), 1_000 - 100);
}

#[test]
fn a_cover_signed_for_the_whole_shortfall_survives_a_part_cover_landing_first() {
    let w = World::strict();
    w.env.mock_all_auths();
    let a = w.funded(1_000);
    let pest = w.funded(10);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &100, &None);
    w.asset.clawback(&w.id(), &40);
    // The seller signs a cover of all 40. Before it lands, someone covers 1.
    w.lockbox.cover(&pest, &1);

    // From here the only signature is the one the seller made: `cover` of
    // 40, with the token transfer of exactly 40 beneath it.
    let transfer = [MockAuthInvoke {
        contract: &w.token.address,
        fn_name: "transfer",
        args: (a.clone(), w.id(), 40_i128).into_val(&w.env),
        sub_invokes: &[],
    }];
    let args = (a.clone(), 40_i128).into_val(&w.env);
    w.env.mock_auths(&[sign(&w, &a, "cover", args, &transfer)]);
    let before = w.balance(&a);
    assert_eq!(w.lockbox.cover(&a, &40), 39);

    // 40 was pulled as signed and the 1 not needed came straight back.
    assert_eq!(w.balance(&a), before - 39);
    assert_eq!(w.lockbox.status().shortfall, 0);
    w.env.set_auths(&[]);
    assert_eq!(w.lockbox.sweep(), 100);
    w.assert_tied_out();
}
