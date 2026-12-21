//! Pooled payer: a demo contract wallet that holds one balance for many
//! customers and pays invoices on their behalf.
//!
//! It exists to show the refund path. When it pays through the lockbox's pay
//! link it names the customer's ID, and any refund comes back to this
//! contract's own `W` address carrying that ID. It keeps no per-customer
//! ledger of its own; a real pooled wallet would.
#![no_std]

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contractimpl, contracttype, vec, Address, Env, IntoVal, Symbol,
};

#[contractclient(name = "LockboxClient")]
pub trait LockboxIface {
    fn pay(env: Env, payer: Address, invoice: u64, amount: i128, return_id: Option<u64>) -> u64;
}

#[contracttype]
enum Key {
    Owner,
}

#[contract]
pub struct PooledPayer;

#[contractimpl]
impl PooledPayer {
    pub fn __constructor(env: Env, owner: Address) {
        env.storage().instance().set(&Key::Owner, &owner);
    }

    /// Pays `amount` of `token` to `invoice` at `lockbox` for the customer
    /// with `customer_id`. Only the owner may call. Returns the receipt number.
    pub fn pay_for(
        env: Env,
        lockbox: Address,
        token: Address,
        invoice: u64,
        amount: i128,
        customer_id: u64,
    ) -> u64 {
        let owner: Address = env.storage().instance().get(&Key::Owner).unwrap();
        owner.require_auth();
        let me = env.current_contract_address();
        // The lockbox pulls the tokens, so this contract is not the direct
        // caller of the token. Authorise exactly that one nested transfer.
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: token,
                    fn_name: Symbol::new(&env, "transfer"),
                    args: (me.clone(), lockbox.clone(), amount).into_val(&env),
                },
                sub_invocations: vec![&env],
            }),
        ]);
        LockboxClient::new(&env, &lockbox).pay(&me, &invoice, &amount, &Some(customer_id))
    }
}
