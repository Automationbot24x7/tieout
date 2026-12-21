//! A hostile token passed to `rescue`. `rescue` accepts any contract as the
//! token, so that contract can lie about balances and try to use the calls it
//! receives from the collector and the lockbox to reach the real money.

extern crate std;

use super::{mux, World};
use crate::InvoiceStatus;
use soroban_sdk::{
    contract, contractimpl, contracttype, testutils::Address as _, token::TokenClient, Address,
    Env, MuxedAddress,
};

/// Reports a balance that grows by one every time it is asked, so the lockbox
/// always believes something arrived.
const LIE: u32 = 0;
/// As `LIE`, and when asked to transfer from an address, tries to move that
/// address's real tokens to a thief instead.
const STEAL: u32 = 1;
/// As `LIE`, and when asked to transfer, calls back into the lockbox.
const REENTER: u32 = 2;
/// As `LIE`, and behaves until the lockbox itself asks it to transfer. Then
/// it tries to move the lockbox's real tokens to a thief.
const STEAL_FROM_LOCKBOX: u32 = 3;

#[contracttype]
enum Key {
    Real,
    Lockbox,
    Thief,
    Mode,
    Asked,
}

#[contract]
pub struct EvilToken;

#[contractimpl]
impl EvilToken {
    pub fn __constructor(env: Env, real: Address, lockbox: Address, thief: Address, mode: u32) {
        let s = env.storage().instance();
        s.set(&Key::Real, &real);
        s.set(&Key::Lockbox, &lockbox);
        s.set(&Key::Thief, &thief);
        s.set(&Key::Mode, &mode);
    }

    pub fn balance(env: Env, _id: Address) -> i128 {
        let s = env.storage().instance();
        let asked: i128 = s.get(&Key::Asked).unwrap_or(0) + 1;
        s.set(&Key::Asked, &asked);
        asked
    }

    pub fn transfer(env: Env, from: Address, _to: MuxedAddress, _amount: i128) {
        let s = env.storage().instance();
        let mode: u32 = s.get(&Key::Mode).unwrap();
        let real = TokenClient::new(&env, &s.get(&Key::Real).unwrap());
        let lockbox: Address = s.get(&Key::Lockbox).unwrap();
        let thief: Address = s.get(&Key::Thief).unwrap();
        if mode == STEAL {
            let held = real.balance(&from);
            if held > 0 {
                real.transfer(&from, &thief, &held);
            }
        }
        if mode == STEAL_FROM_LOCKBOX && from == lockbox {
            real.transfer(&lockbox, &thief, &real.balance(&lockbox));
        }
        if mode == REENTER {
            crate::TieOutClient::new(&env, &lockbox).sweep();
        }
    }
}

/// A lockbox holding 100 applied and 30 credit, with 500 of the real token
/// waiting at invoice 2's address, and an evil token in the given mode.
fn setup(mode: u32) -> (World<'static>, Address, Address, Address) {
    let w = World::new();
    let a = w.funded(1_000);
    let b = w.funded(1_000);
    let thief = Address::generate(&w.env);
    w.lockbox.create_invoice(&1, &100, mux(&a, None));
    w.lockbox.pay(&a, &1, &130, &None);
    let address = w.lockbox.create_invoice(&2, &500, mux(&b, None));
    w.token.transfer(&b, &address, &500);
    let evil = w.env.register(
        EvilToken,
        (w.token.address.clone(), w.id(), thief.clone(), mode),
    );
    // From here on nothing is signed by anyone: only what contracts are
    // entitled to do by themselves can happen.
    w.env.set_auths(&[]);
    (w, evil, b, thief)
}

/// Nothing the real token tracks may have moved, and the lockbox still works.
fn assert_untouched(w: &World, thief: &Address) {
    assert_eq!(w.balance(thief), 0);
    assert_eq!(w.balance(&w.id()), 130);
    assert_eq!(w.lockbox.uncollected(&2), 500);
    let books = w.lockbox.status().books;
    assert_eq!((books.applied, books.credits, books.parked), (100, 30, 0));
    // The invoice's real payment is still collectable afterwards.
    assert_eq!(w.lockbox.collect(&2), 500);
    assert_eq!(w.lockbox.invoice(&2).status, InvoiceStatus::Paid);
    assert_eq!(w.lockbox.sweep(), 600);
    assert_eq!(w.balance(&w.treasury), 600);
    w.assert_tied_out();
}

#[test]
fn a_token_that_lies_about_balances_moves_no_real_money() {
    let (w, evil, customer, thief) = setup(LIE);
    // The lockbox believes it received something and hands the same phantom
    // amount of the evil token on. No real token is involved at any point.
    assert!(w
        .lockbox
        .try_rescue(&2, &500, mux(&customer, None), &evil)
        .is_ok());
    assert_untouched(&w, &thief);
}

#[test]
fn a_token_cannot_use_the_collectors_or_the_lockboxs_call_to_take_real_money() {
    let (w, evil, customer, thief) = setup(STEAL);
    // The collector calls the evil token, which tries to move the collector's
    // real tokens. The collector authorised only its direct call, so the real
    // token refuses and the whole rescue fails.
    assert!(w
        .lockbox
        .try_rescue(&2, &500, mux(&customer, None), &evil)
        .is_err());
    assert_untouched(&w, &thief);
}

#[test]
fn a_token_cannot_call_back_into_the_lockbox() {
    let (w, evil, customer, thief) = setup(REENTER);
    assert!(w
        .lockbox
        .try_rescue(&2, &500, mux(&customer, None), &evil)
        .is_err());
    assert_untouched(&w, &thief);
}

#[test]
fn a_token_cannot_use_the_lockboxs_own_call_to_take_what_the_lockbox_holds() {
    let (w, evil, customer, thief) = setup(STEAL_FROM_LOCKBOX);
    // This time the collector's call goes through, and the evil token waits
    // for the lockbox's own `transfer` call, the one that sends the rescued
    // amount on. The lockbox holds 130 real tokens at that moment. Calling
    // the evil token authorised nothing on the real one, so it refuses.
    assert!(w
        .lockbox
        .try_rescue(&2, &500, mux(&customer, None), &evil)
        .is_err());
    assert_untouched(&w, &thief);
}
