//! Hostile and faulty tokens. `rescue` accepts any contract as the token, so
//! that contract can lie about balances and try to use the calls it receives
//! from the collector and the lockbox to reach the real money. And a lockbox
//! can be deployed for any token, so one that says a transfer went through
//! and moved nothing must leave nothing in the books.

extern crate std;

use super::{mux, World};
use crate::{Error, InvoiceStatus, TieOut, TieOutClient};
use soroban_sdk::{
    contract, contractimpl, contracttype, testutils::Address as _, token::TokenClient, vec,
    Address, Env, MuxedAddress,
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
fn assert_untouched(w: &World, thief: &Address, evil: &Address) {
    assert_eq!(w.balance(thief), 0);
    assert_eq!(w.balance(&w.id()), 130);
    assert_eq!(w.lockbox.uncollected(&2), 500);
    let books = w.lockbox.status().books;
    assert_eq!((books.applied, books.credits, books.parked), (100, 30, 0));
    // Asked for on its own account, as a token sent here by mistake, it gets
    // no further.
    let _ = w.lockbox.try_sweep_other(evil);
    assert_eq!(w.balance(thief), 0);
    assert_eq!(w.balance(&w.id()), 130);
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
    assert_untouched(&w, &thief, &evil);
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
    assert_untouched(&w, &thief, &evil);
}

#[test]
fn a_token_cannot_call_back_into_the_lockbox() {
    let (w, evil, customer, thief) = setup(REENTER);
    assert!(w
        .lockbox
        .try_rescue(&2, &500, mux(&customer, None), &evil)
        .is_err());
    assert_untouched(&w, &thief, &evil);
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
    assert_untouched(&w, &thief, &evil);
}

/// Keeps honest balances until it is told to go idle. Then it says yes to
/// every transfer and moves nothing. It can also be told to keep a cut of
/// every transfer, which whoever is paid then does not get.
#[contract]
pub struct IdleToken;

const IDLE: soroban_sdk::Symbol = soroban_sdk::symbol_short!("idle");
const CUT: soroban_sdk::Symbol = soroban_sdk::symbol_short!("cut");

#[contractimpl]
impl IdleToken {
    pub fn set(env: Env, id: Address, amount: i128) {
        env.storage().persistent().set(&id, &amount);
    }

    pub fn go_idle(env: Env, idle: bool) {
        env.storage().instance().set(&IDLE, &idle);
    }

    pub fn keep(env: Env, cut: i128) {
        env.storage().instance().set(&CUT, &cut);
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&id).unwrap_or(0)
    }

    pub fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128) {
        if env.storage().instance().get(&IDLE).unwrap_or(false) {
            return;
        }
        let to = to.address();
        let cut: i128 = env.storage().instance().get(&CUT).unwrap_or(0);
        Self::set(
            env.clone(),
            from.clone(),
            Self::balance(env.clone(), from) - amount,
        );
        Self::set(
            env.clone(),
            to.clone(),
            Self::balance(env.clone(), to) + amount - cut,
        );
    }
}

/// A lockbox for such a token, and somebody who holds 1,000 of it.
fn odd_lockbox(w: &World) -> (IdleTokenClient<'static>, TieOutClient<'static>, Address) {
    let id = w.env.register(IdleToken, ());
    let token = IdleTokenClient::new(&w.env, &id);
    let hash = w
        .env
        .deployer()
        .upload_contract_wasm(super::collector::WASM);
    let lockbox = w.env.register(
        TieOut,
        (
            w.seller.clone(),
            w.treasury.clone(),
            id.clone(),
            w.maker.clone(),
            w.checker.clone(),
            hash,
        ),
    );
    let a = Address::generate(&w.env);
    token.set(&a, &1_000);
    (token, TieOutClient::new(&w.env, &lockbox), a)
}

#[test]
fn a_transfer_that_moves_nothing_is_not_booked() {
    let w = World::new();
    let (token, lockbox, a) = odd_lockbox(&w);
    let id = token.address.clone();
    lockbox.create_invoice(&1, &100, mux(&a, None));
    let address = lockbox.create_invoice(&2, &100, mux(&a, None));
    lockbox.pay(&a, &1, &60, &None);
    // Ten are taken out, as by a clawback, and fifty wait at invoice 2's address.
    token.set(&lockbox.address, &50);
    lockbox.park();
    token.set(&address, &50);
    let unknown = lockbox.derive_address(&3, &5, mux(&a, None));
    token.set(&unknown, &5);
    let before = lockbox.status();
    assert_eq!((before.books.applied, before.books.shortfall), (60, 10));

    token.go_idle(&true);
    assert_eq!(
        lockbox.try_pay(&a, &1, &40, &None),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(lockbox.try_cover(&a, &10), Err(Ok(Error::InvalidAmount)));
    assert_eq!(lockbox.try_collect(&2), Err(Ok(Error::NothingToCollect)));
    assert_eq!(
        lockbox.try_rescue(&3, &5, mux(&a, None), &id),
        Err(Ok(Error::NothingToCollect))
    );
    // `collect_many` passes over an address that gave nothing, and leaves no receipt for it.
    assert_eq!(lockbox.collect_many(&vec![&w.env, 2]), 0);
    assert_eq!(lockbox.status(), before);

    // Once it moves money again, so do they.
    token.go_idle(&false);
    assert_eq!(lockbox.cover(&a, &10), 10);
    assert_eq!(lockbox.collect(&2), 50);
    assert_eq!(lockbox.rescue(&3, &5, mux(&a, None), &id), 5);
}

/// What counts is what the lockbox then holds, not what somebody signed for.
#[test]
fn what_arrived_is_booked_and_not_what_was_sent() {
    let w = World::new();
    let (token, lockbox, a) = odd_lockbox(&w);
    token.set(&w.seller, &100);
    lockbox.create_invoice(&1, &100, mux(&a, None));
    let address = lockbox.create_invoice(&2, &100, mux(&a, None));
    token.set(&address, &50);
    token.keep(&1);

    lockbox.pay(&a, &1, &100, &None);
    assert_eq!(lockbox.invoice(&1).paid, 99);
    assert_eq!(lockbox.collect(&2), 49);
    let booked = || {
        let s = lockbox.status();
        assert_eq!((s.shortfall, s.unbooked), (0, 0));
        (s.books.applied, s.books.credits, s.balance)
    };
    assert_eq!(booked(), (148, 0, 148));

    // The seller has to allow for the cut as well. Of what they allow for on
    // top of that, a transfer back costs one more.
    let note = |limit: i128| lockbox.try_credit_note(&1, &11, &limit);
    assert_eq!(note(10), Err(Ok(Error::LimitExceeded)));
    assert_eq!(note(11), Ok(Ok(10)));
    assert_eq!(booked(), (148, 10, 158));
    assert_eq!(token.balance(&w.seller), 89);

    token.set(&lockbox.address, &150);
    assert_eq!(lockbox.cover(&a, &6), 5);
    assert_eq!(lockbox.status().shortfall, 3);
    assert_eq!(lockbox.cover(&a, &6), 3);
    assert_eq!(booked(), (148, 10, 158));
}
