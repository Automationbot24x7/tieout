//! Test harness. The collector and the pooled payer are loaded from `wasm/`,
//! the same built files that are deployed on testnet.

extern crate std;

mod attacks;
mod edges;
mod events;
mod flows;
mod hostile;
mod invariant;
mod notes;
mod review;
mod state;

use crate::{TieOut, TieOutClient};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, IssuerFlags, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    Address, Bytes, BytesN, Env, MuxedAddress,
};

mod collector {
    soroban_sdk::contractimport!(file = "../../wasm/collector.wasm");
}

mod pooled_payer {
    soroban_sdk::contractimport!(file = "../../wasm/pooled_payer.wasm");
}

pub struct World<'a> {
    pub env: Env,
    pub token: TokenClient<'a>,
    pub asset: StellarAssetClient<'a>,
    pub lockbox: TieOutClient<'a>,
    pub seller: Address,
    pub treasury: Address,
    pub maker: Address,
    pub checker: Address,
}

impl World<'_> {
    /// A lockbox on a fresh ledger with every authorisation mocked.
    pub fn new() -> Self {
        let w = Self::strict();
        w.env.mock_all_auths();
        w
    }

    /// The same, but with authorisation enforced: tests must mock exactly the
    /// signatures a call needs.
    pub fn strict() -> Self {
        // Without this every ledger of every test, two thousand of them, is
        // written to disk when the test is done with it.
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let issuer = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(issuer);
        // The issuer can claw back, as the issuer of a regulated asset can.
        sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
        let token = TokenClient::new(&env, &sac.address());
        let asset = StellarAssetClient::new(&env, &sac.address());
        let seller = Address::generate(&env);
        let treasury = Address::generate(&env);
        let maker = Address::generate(&env);
        let checker = Address::generate(&env);
        let hash = env.deployer().upload_contract_wasm(collector::WASM);
        let id = env.register(
            TieOut,
            (
                seller.clone(),
                treasury.clone(),
                sac.address(),
                maker.clone(),
                checker.clone(),
                hash,
            ),
        );
        let lockbox = TieOutClient::new(&env, &id);
        World {
            env,
            token,
            asset,
            lockbox,
            seller,
            treasury,
            maker,
            checker,
        }
    }

    /// A new address holding `amount` of the token.
    pub fn funded(&self, amount: i128) -> Address {
        let who = Address::generate(&self.env);
        self.asset.mock_all_auths().mint(&who, &amount);
        who
    }

    pub fn balance(&self, who: &Address) -> i128 {
        self.token.balance(who)
    }

    pub fn id(&self) -> Address {
        self.lockbox.address.clone()
    }

    /// A stand-in for a transaction hash cited as evidence.
    pub fn evidence(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }

    /// The journal as the lockbox keeps it, after making sure that it gives
    /// the hash: kind, reference, amount, applied and time of every entry.
    pub fn journal(&self) -> std::vec::Vec<(u8, u64, i128, i128, u64)> {
        let books = self.lockbox.status().books;
        let mut hash = [0; 32];
        let mut entries = std::vec![];
        for page in 0.. {
            let kept: std::vec::Vec<u8> = self.lockbox.journal(&page).iter().collect();
            if kept.is_empty() {
                break;
            }
            for entry in kept.chunks(49) {
                let number = (entries.len() as u64 + 1).to_be_bytes();
                let hashed = [&hash[..], &number, entry].concat();
                hash = self
                    .env
                    .crypto()
                    .sha256(&Bytes::from_slice(&self.env, &hashed))
                    .to_array();
                entries.push((
                    entry[0],
                    u64::from_be_bytes(entry[1..9].try_into().unwrap()),
                    i128::from_be_bytes(entry[9..25].try_into().unwrap()),
                    i128::from_be_bytes(entry[25..41].try_into().unwrap()),
                    u64::from_be_bytes(entry[41..].try_into().unwrap()),
                ));
            }
        }
        assert_eq!(
            (entries.len() as u64, hash),
            (books.entries, books.journal.to_array())
        );
        entries
    }

    /// The money rule, with nothing unbooked and no shortfall.
    pub fn assert_tied_out(&self) {
        let s = self.lockbox.status();
        let b = &s.books;
        assert_eq!((s.shortfall, s.unbooked), (0, 0));
        assert_eq!(s.balance, b.applied + b.credits + b.parked + b.reserved);
    }
}

/// Runs a deployment. One that its constructor refuses ends in a panic, and
/// the constructor's error number is read from what that says.
pub fn deploying(deploy: impl FnOnce() -> Address) -> Result<Address, u32> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(deploy)).map_err(|panic| {
        let said = panic.downcast::<std::string::String>().unwrap();
        let (_, number) = said.split_once("Error(Contract, #").unwrap();
        number.split_once(')').unwrap().0.parse().unwrap()
    })
}

/// `who` as a call argument, muxed with `id` if given.
pub fn mux(who: &Address, id: Option<u64>) -> MuxedAddress {
    match id {
        Some(id) => MuxedAddress::new(who.clone(), id),
        None => who.clone().into(),
    }
}
