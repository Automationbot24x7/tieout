//! Gateway: lets an ordinary account address stand in for an address that
//! only a contract call can pay.
//!
//! An invoice address is a contract address, and a classic payment cannot
//! name one. Exchanges and many wallets send only classic payments. A pay-in
//! account is an ordinary `G` account that anyone can send to, set up so that
//! the only thing that can ever move its money is this contract, and this
//! contract can only move it to one destination, fixed when the account was
//! opened.
//!
//! The account does that by approving this contract as a spender of its
//! balance, in the one transaction it will ever authorise, after which it has
//! no signers left. How an account gets into that state, and how a payer
//! checks that it did, happens outside this contract and is described in
//! docs/DESIGN.md. What this contract guarantees is narrower: a route is
//! written once, by the account itself, and this contract only ever moves the
//! account's money along it.
//!
//! No admin, no upgrade, no fees, and nothing is held here: tokens go
//! straight from the account to its destination.
//!
//! A route is kept in temporary storage and paid for once, for exactly as
//! long as the approval behind it lasts. When that runs out both are gone.
//! Nothing can bring either back, because by then the account cannot sign.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    Address, Env,
};

/// One day of 5-second ledgers.
const DAY: u32 = 17_280;
/// Opening a route keeps the contract itself alive for at least this long.
/// Rent for a contract's code is the expensive kind, so only `open` pays it,
/// for the days since the last route was opened, and `forward` never tops it
/// up. If no route is opened for this long the contract is archived; the
/// next call restores it, and whoever makes that call pays for that.
const KEEP: u32 = 30 * DAY;

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// This account already has a route. A route cannot be changed while it lasts.
    RouteExists = 1,
    /// No route was ever opened for this account.
    NoRoute = 2,
    /// The destination is the account itself or this contract.
    InvalidDestination = 3,
    /// The account holds nothing beyond what it held when it was opened.
    NothingToForward = 4,
    /// The account's approval has run out. Whatever it holds now stays there.
    /// Once the route itself is gone the answer is `NoRoute`.
    Expired = 5,
}

/// Where an account's money goes. Written once.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Route {
    /// The one token this route moves.
    pub token: Address,
    /// The only place it is ever moved to.
    pub to: Address,
    /// What the account held when it was opened. For an account's own XLM
    /// this is the reserve the network makes it keep. It is never forwarded.
    pub floor: i128,
    /// The last ledger in which the account's approval, and so this route,
    /// works. Money that reaches the account after that is stuck.
    pub expires: u32,
}

#[contracttype]
enum Key {
    /// The route of an account.
    Route(Address),
    /// The account that most recently opened a route to a destination.
    Latest(Address),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Opened {
    #[topic]
    pub account: Address,
    #[topic]
    pub to: Address,
    pub token: Address,
    pub expires: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Forwarded {
    #[topic]
    pub account: Address,
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contract]
pub struct Gateway;

#[contractimpl]
impl Gateway {
    /// Opens the route of `account`: from now until ledger `expires`, anyone
    /// can have this contract move what the account receives of `token` to
    /// `to`, and this contract moves it nowhere else. `account` signs. In the
    /// same call it approves this contract as a spender of its `token`. The
    /// token refuses an `expires` further away than the network lets an
    /// approval live.
    ///
    /// A second call for the same account fails for as long as the route
    /// lasts, so a route cannot be redirected, not even by the account that
    /// opened it. Once it has run out, an account that can still sign may
    /// open another. A pay-in account cannot sign, so it has one route ever.
    pub fn open(
        env: Env,
        account: Address,
        token: Address,
        to: Address,
        expires: u32,
    ) -> Result<Route, Error> {
        account.require_auth();
        let me = env.current_contract_address();
        if to == account || to == me || account == me {
            return Err(Error::InvalidDestination);
        }
        let store = env.storage().temporary();
        let key = Key::Route(account.clone());
        if store.has(&key) {
            return Err(Error::RouteExists);
        }
        let client = TokenClient::new(&env, &token);
        client.approve(&account, &me, &i128::MAX, &expires);
        let route = Route {
            token: token.clone(),
            to: to.clone(),
            floor: client.balance(&account),
            expires,
        };
        store.set(&key, &route);

        // The newest account for a destination is remembered under it, so
        // that someone who knows only an invoice address can find a way to
        // pay into it. Anyone can put an account here by opening a route, so
        // being named proves nothing about the account beyond what its route
        // says.
        let latest = Key::Latest(to.clone());
        store.set(&latest, &account);

        // Both live exactly as long as the approval: through ledger
        // `expires`. The token has already refused a date further away than
        // the network allows.
        let life = expires
            .saturating_sub(env.ledger().sequence())
            .min(env.storage().max_ttl());
        store.extend_ttl(&key, life, life);
        store.extend_ttl(&latest, life, life);
        env.storage().instance().extend_ttl(KEEP - DAY, KEEP);

        Opened {
            account,
            to,
            token,
            expires,
        }
        .publish(&env);
        Ok(route)
    }

    /// Moves everything `account` has received since it was opened to its
    /// destination, and returns the amount. Anyone may call, at any time, any
    /// number of times: the destination is not an argument.
    pub fn forward(env: Env, account: Address) -> Result<i128, Error> {
        let route: Route = env
            .storage()
            .temporary()
            .get(&Key::Route(account.clone()))
            .ok_or(Error::NoRoute)?;
        // Anyone can pay to keep a stored entry alive, so the route may
        // outlast the approval. It still stops when the approval does.
        if env.ledger().sequence() > route.expires {
            return Err(Error::Expired);
        }
        let client = TokenClient::new(&env, &route.token);
        let amount = client.balance(&account) - route.floor;
        if amount <= 0 {
            return Err(Error::NothingToForward);
        }
        client.transfer_from(
            &env.current_contract_address(),
            &account,
            &route.to,
            &amount,
        );
        Forwarded {
            account,
            to: route.to,
            amount,
        }
        .publish(&env);
        Ok(amount)
    }

    /// The route of `account`, if this contract still holds one. The record
    /// is kept until the route's last ledger, and for longer if someone pays
    /// to keep it: compare `expires` with the current ledger.
    pub fn route(env: Env, account: Address) -> Option<Route> {
        env.storage().temporary().get(&Key::Route(account))
    }

    /// The account that most recently opened a route to `to`. A pointer and
    /// nothing more: anyone can put an account here by opening a route of
    /// their own, and it can outlast that account's route.
    pub fn latest(env: Env, to: Address) -> Option<Address> {
        env.storage().temporary().get(&Key::Latest(to))
    }
}

#[cfg(test)]
mod test;
