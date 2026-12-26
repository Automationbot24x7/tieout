//! Collector: the contract a lockbox deploys at an invoice address.
//!
//! It holds no logic of its own. Its one function hands a token balance to the
//! lockbox that deployed it, and only that lockbox can call it.
#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, token::TokenClient, Address, Env};

#[contracttype]
enum Key {
    Owner,
}

#[contract]
pub struct Collector;

#[contractimpl]
impl Collector {
    /// `owner` is the lockbox. It is set once, at deployment, and never changes.
    pub fn __constructor(env: Env, owner: Address) {
        env.storage().instance().set(&Key::Owner, &owner);
    }

    /// Sends this address's whole balance of `token` to the owner and returns
    /// the amount. Only the owner may call.
    pub fn sweep(env: Env, token: Address) -> i128 {
        let owner: Address = env.storage().instance().get(&Key::Owner).unwrap();
        owner.require_auth();
        let me = env.current_contract_address();
        let client = TokenClient::new(&env, &token);
        let balance = client.balance(&me);
        if balance > 0 {
            client.transfer(&me, &owner, &balance);
        }
        balance
    }
}

#[cfg(test)]
mod test;
