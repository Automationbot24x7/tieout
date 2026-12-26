//! The edges: the smallest amount there is, the exact reason a call is
//! refused for, and the formats and lifetimes the rest of the system counts
//! on. Most of these came from breaking the contract on purpose, one place
//! at a time (`npm run mutants`), and looking at what no test noticed.

use super::{mux, World};
use crate::{Error, InvoiceStatus, Key, DAY, KEEP, KEEP_CODE};
use soroban_sdk::{
    testutils::{Address as _, Deployer as _, Ledger as _},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env,
};

#[test]
fn one_unit_is_money_like_any_other() {
    let w = World::new();
    let a = w.funded(1_000);
    // An invoice for one unit, paid with it, and a larger one part paid with it.
    let small = w.lockbox.create_invoice(&1, &1, mux(&a, None));
    let large = w.lockbox.create_invoice(&2, &100, mux(&a, None));
    w.token.transfer(&a, &small, &1);
    w.token.transfer(&a, &large, &1);
    assert_eq!(w.lockbox.collect(&1), 1);
    assert_eq!(w.lockbox.invoice(&1).status, InvoiceStatus::Paid);
    assert_eq!(w.lockbox.collect_many(&vec![&w.env, 2]), 1);
    let part = w.lockbox.invoice(&2);
    assert_eq!((part.paid, part.status), (1, InvoiceStatus::Partial));

    // One unit sent for terms nobody recorded goes home.
    let unknown = w.lockbox.derive_address(&3, &5, mux(&a, None));
    w.token.transfer(&a, &unknown, &1);
    assert_eq!(w.lockbox.rescue(&3, &5, mux(&a, None), &w.token.address), 1);

    // One unit waiting for a decision, or missing, is enough to keep a period open.
    w.token.transfer(&a, w.id(), &1);
    w.lockbox.propose(&w.evidence(1), &0, &2, &1);
    assert_eq!(w.lockbox.try_close(), Err(Ok(Error::ProposalsPending)));
    w.lockbox.reject(&w.evidence(1), &0);
    // One missing also keeps everything else where it is.
    w.token.transfer(&a, &small, &1);
    w.lockbox.collect(&1);
    w.asset.clawback(&w.id(), &1);
    assert_eq!(w.lockbox.try_close(), Err(Ok(Error::Shortfall)));
    assert_eq!(w.lockbox.try_sweep(), Err(Ok(Error::Shortfall)));
    let refund = w.lockbox.try_refund(&a, &3, &1, &1, mux(&a, None));
    assert_eq!(refund, Err(Ok(Error::Shortfall)));
    assert_eq!(w.lockbox.cover(&a, &1), 1);
    w.lockbox.close();
    w.assert_tied_out();
}

#[test]
fn a_refusal_names_the_rule_that_was_broken() {
    let w = World::new();
    let a = w.funded(1_000);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    let tx = w.evidence(1);
    // An amount that cannot be right is refused as that, whatever else is
    // wrong: invoice 9 does not exist, and there is no shortfall.
    for amount in [0, -1] {
        let wrong = Err(Ok(Error::InvalidAmount));
        assert_eq!(w.lockbox.try_pay(&a, &1, &amount, &None), wrong);
        assert_eq!(w.lockbox.try_pay(&a, &9, &amount, &None), wrong);
        assert_eq!(
            w.lockbox.try_cover(&a, &amount),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            w.lockbox.try_propose(&tx, &0, &9, &amount),
            Err(Ok(Error::InvalidAmount))
        );
    }
    // The lockbox cannot pay itself.
    assert_eq!(
        w.lockbox.try_pay(&w.id(), &1, &5, &None),
        Err(Ok(Error::InvalidAddress))
    );
    assert_eq!(
        w.lockbox.try_cover(&w.id(), &5),
        Err(Ok(Error::InvalidAddress))
    );
    // What is not there is said not to be.
    assert_eq!(w.lockbox.try_receipt(&1), Err(Ok(Error::ReceiptNotFound)));
    let none = Err(Ok(Error::ProposalNotFound));
    assert_eq!(w.lockbox.try_reject(&tx, &0), none);
    assert_eq!(w.lockbox.try_withdraw(&tx, &0), none);
}

/// The address a payer works out offline (`app/address.mjs`) depends on
/// every byte of this, so it is written out here a second time.
#[test]
fn an_address_is_derived_from_the_documented_bytes() {
    let w = World::new();
    let a = Address::generate(&w.env);
    let by_hand = |env: &Env, invoice: u64, amount: i128, id: Option<u64>| {
        let mut salt = Bytes::new(env);
        salt.extend_from_array(&invoice.to_be_bytes());
        salt.extend_from_array(&amount.to_be_bytes());
        match id {
            Some(id) => {
                salt.push_back(1);
                salt.extend_from_array(&id.to_be_bytes());
            }
            None => salt.extend_from_array(&[0; 9]),
        }
        salt.append(&a.clone().to_xdr(env));
        let salt: BytesN<32> = env.crypto().sha256(&salt).to_bytes();
        env.deployer().with_address(w.id(), salt).deployed_address()
    };
    for id in [None, Some(0), Some(1), Some(u64::MAX)] {
        assert_eq!(
            w.lockbox.derive_address(&7, &12_345, mux(&a, id)),
            by_hand(&w.env, 7, 12_345, id)
        );
    }
}

/// The code of a lockbox costs more to keep than all of its records. The
/// seller's calls pay for it, and nobody else's do.
#[test]
fn only_the_seller_pays_for_the_code() {
    let w = World::new();
    let a = w.funded(1_000);
    let pass = |days: u32| w.env.ledger().with_mut(|l| l.sequence_number += days * DAY);
    // How long the lockbox and its code are paid for.
    let paid_for = || {
        let deployer = w.env.deployer();
        (
            deployer.get_contract_instance_ttl(&w.id()),
            deployer.get_contract_code_ttl(&w.id()),
        )
    };
    let whole = (KEEP_CODE, KEEP_CODE);
    assert_eq!(paid_for(), whole, "from its first ledger");

    // What the seller does tops both up, whichever call it is.
    w.asset.mint(&w.seller, &100);
    let list = vec![
        &w.env,
        crate::Terms {
            invoice: 2,
            amount: 100,
            customer: mux(&a, None),
        },
    ];
    let calls: [&dyn Fn(); 5] = [
        &|| {
            w.lockbox.create_invoice(&1, &100, mux(&a, None));
        },
        &|| {
            w.lockbox.create_many(&list);
        },
        &|| w.lockbox.cancel_invoice(&2),
        &|| {
            w.lockbox.credit_note(&1, &10, &0);
        },
        &|| {
            w.lockbox.close();
        },
    ];
    for call in calls {
        pass(1);
        assert_eq!(paid_for(), (KEEP_CODE - DAY, KEEP_CODE - DAY));
        call();
        assert_eq!(paid_for(), whole);
    }

    // For a hundred days the seller does nothing. A customer pays too much,
    // and later takes that back. They keep the lockbox there, not its code.
    pass(50);
    w.lockbox.pay(&a, &1, &100, &None);
    assert_eq!(paid_for(), (KEEP_CODE - 50 * DAY, KEEP_CODE - 50 * DAY));
    pass(50);
    w.lockbox.refund(&a, &1, &1, &10, mux(&a, None));
    assert_eq!(paid_for(), (KEEP, KEEP_CODE - 100 * DAY));
}

/// Four months after the seller's last call the network archives what a
/// lockbox and its collectors keep. The next call brings it back, money and
/// books and all. The SDK's test ledger does what the network does here, and
/// counts what it has to bring back.
#[test]
fn a_lockbox_left_alone_for_months_carries_on() {
    let w = World::new();
    let a = w.funded(1_000);
    let address = w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.token.transfer(&a, &address, &60);
    w.lockbox.collect(&1);
    // Only what was archived, and the issuer's account, is read from disk.
    let from_disk = || w.env.cost_estimate().resources().disk_read_entries;
    let usual = from_disk();

    w.token.transfer(&a, &address, &50);
    let gone = KEEP_CODE + DAY;
    w.env.ledger().with_mut(|l| l.sequence_number += gone);
    assert_eq!(w.lockbox.collect(&1), 50);
    assert!(from_disk() > usual + 3, "{} and {usual}", from_disk());
    let status = w.lockbox.status();
    assert_eq!((status.books.applied, status.books.credits), (100, 10));
    w.assert_tied_out();
    // Neither the journal nor the list of invoices has a gap.
    w.lockbox.create_invoice(&2, &100, mux(&a, None));
    assert_eq!(w.lockbox.invoices(&0), vec![&w.env, 1, 2]);
    assert_eq!(w.journal().len(), 2);
}

/// Sending a wrong token home deploys the collector, and the invoice's
/// record says so.
#[test]
fn an_invoice_knows_that_its_collector_is_there() {
    let w = World::new();
    let a = w.funded(1_000);
    let address = w.lockbox.create_invoice(&1, &100, mux(&a, None));
    assert!(!w.lockbox.invoice(&1).collector);
    let other = w
        .env
        .register_stellar_asset_contract_v2(Address::generate(&w.env))
        .address();
    soroban_sdk::token::StellarAssetClient::new(&w.env, &other).mint(&address, &5);
    w.lockbox.rescue(&1, &100, mux(&a, None), &other);
    assert!(w.lockbox.invoice(&1).collector);
    // And that is all that changed.
    let stored = w.env.as_contract(&w.id(), || {
        w.env.storage().persistent().has(&Key::Receipt(1))
    });
    assert!(!stored);
}
