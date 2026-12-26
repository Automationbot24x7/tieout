//! The collector on its own. How a lockbox uses it is tested in `contracts/tieout`.

extern crate std;

use crate::{Collector, CollectorClient};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Events as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, Env, IntoVal,
};

fn ledger() -> Env {
    Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    })
}

/// A token, a collector holding `amount` of it, and the collector's owner,
/// with authorisation enforced.
fn holding(env: &Env, amount: i128) -> (TokenClient<'_>, CollectorClient<'_>, Address) {
    let owner = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(env))
        .address();
    let collector = CollectorClient::new(env, &env.register(Collector, (owner.clone(),)));
    if amount > 0 {
        StellarAssetClient::new(env, &token)
            .mock_all_auths()
            .mint(&collector.address, &amount);
    }
    env.mock_auths(&[]);
    (TokenClient::new(env, &token), collector, owner)
}

fn sign_sweep(env: &Env, signer: &Address, collector: &CollectorClient, token: &Address) {
    env.mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: &collector.address,
            fn_name: "sweep",
            args: (token,).into_val(env),
            sub_invokes: &[],
        },
    }]);
}

#[test]
fn a_collector_hands_its_whole_balance_to_its_owner() {
    let env = ledger();
    for amount in [1, 250] {
        let (token, collector, owner) = holding(&env, amount);
        sign_sweep(&env, &owner, &collector, &token.address);
        assert_eq!(collector.sweep(&token.address), amount);
        assert_eq!(token.balance(&owner), amount);
        assert_eq!(token.balance(&collector.address), 0);
    }
}

#[test]
fn nobody_but_its_owner_can_empty_a_collector() {
    let env = ledger();
    let (token, collector, owner) = holding(&env, 250);
    assert!(collector.try_sweep(&token.address).is_err());
    sign_sweep(&env, &Address::generate(&env), &collector, &token.address);
    assert!(collector.try_sweep(&token.address).is_err());
    assert_eq!(token.balance(&collector.address), 250);
    assert_eq!(token.balance(&owner), 0);
}

#[test]
fn an_empty_collector_moves_nothing() {
    let env = ledger();
    let (token, collector, owner) = holding(&env, 0);
    sign_sweep(&env, &owner, &collector, &token.address);
    assert_eq!(collector.sweep(&token.address), 0);
    assert_eq!(env.events().all().events().len(), 0);
}
