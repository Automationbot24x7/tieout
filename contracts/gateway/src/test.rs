//! The lockbox and its collector are loaded from `wasm/`, the same built
//! files that are deployed on testnet, so the last tests here run a payment
//! through all three contracts.

extern crate std;

use crate::{Error, Forwarded, Gateway, GatewayClient, Opened, Route};
use soroban_sdk::{
    testutils::{
        storage::Instance as _, Address as _, EnvTestConfig, Events as _, Ledger as _, MockAuth,
        MockAuthInvoke,
    },
    token::{StellarAssetClient, TokenClient},
    Address, Env, Event as _, IntoVal,
};

mod collector {
    soroban_sdk::contractimport!(file = "../../wasm/collector.wasm");
}

mod lockbox {
    soroban_sdk::contractimport!(file = "../../wasm/tieout.wasm");
}

const NOW: u32 = 1_000;
const EXPIRES: u32 = NOW + 500_000;

struct World<'a> {
    env: Env,
    token: TokenClient<'a>,
    asset: StellarAssetClient<'a>,
    gateway: GatewayClient<'a>,
}

impl World<'_> {
    /// A gateway and a token on a fresh ledger, with authorisation enforced:
    /// a call that needs a signature fails unless the test supplies it.
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_sequence_number(NOW);
        let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let token = TokenClient::new(&env, &sac.address());
        let asset = StellarAssetClient::new(&env, &sac.address());
        let gateway = GatewayClient::new(&env, &env.register(Gateway, ()));
        World {
            env,
            token,
            asset,
            gateway,
        }
    }

    fn someone(&self) -> Address {
        Address::generate(&self.env)
    }

    fn mint(&self, to: &Address, amount: i128) {
        self.asset.mock_all_auths().mint(to, &amount);
        self.env.mock_auths(&[]);
    }

    /// The one signature `open` needs: the account's, for the call itself
    /// and for the approval inside it, and for nothing else.
    fn open_as(&self, signer: &Address, account: &Address, to: &Address) -> Result<Route, Error> {
        let approve = [MockAuthInvoke {
            contract: &self.token.address,
            fn_name: "approve",
            args: (account, &self.gateway.address, i128::MAX, EXPIRES).into_val(&self.env),
            sub_invokes: &[],
        }];
        self.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.gateway.address,
                fn_name: "open",
                args: (account, &self.token.address, to, EXPIRES).into_val(&self.env),
                sub_invokes: &approve,
            },
        }]);
        let got = self
            .gateway
            .try_open(account, &self.token.address, to, &EXPIRES);
        self.env.mock_auths(&[]);
        match got {
            Ok(route) => Ok(route.unwrap()),
            Err(Ok(e)) => Err(e),
            Err(Err(_)) => panic!("not authorised"),
        }
    }

    fn open(&self, account: &Address, to: &Address) -> Route {
        self.open_as(account, account, to).unwrap()
    }
}

#[test]
fn a_route_is_written_once_by_the_account_itself() {
    let w = World::new();
    let (account, to) = (w.someone(), w.someone());
    w.mint(&account, 15);

    let route = w.open(&account, &to);

    assert_eq!(
        route,
        Route {
            token: w.token.address.clone(),
            to: to.clone(),
            floor: 15,
            expires: EXPIRES,
        }
    );
    assert_eq!(w.gateway.route(&account), Some(route));
    assert_eq!(w.token.allowance(&account, &w.gateway.address), i128::MAX);
}

#[test]
fn nobody_else_can_open_an_accounts_route() {
    let w = World::new();
    let (account, to, stranger) = (w.someone(), w.someone(), w.someone());

    let stolen = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        w.open_as(&stranger, &account, &stranger)
    }));

    assert!(stolen.is_err());
    assert_eq!(w.gateway.route(&account), None);
    assert_eq!(w.token.allowance(&account, &w.gateway.address), 0);
    let _ = to;
}

#[test]
fn a_route_cannot_be_changed_even_by_its_account() {
    let w = World::new();
    let (account, to, elsewhere) = (w.someone(), w.someone(), w.someone());
    w.open(&account, &to);

    assert_eq!(
        w.open_as(&account, &account, &elsewhere),
        Err(Error::RouteExists)
    );

    assert_eq!(w.gateway.route(&account).unwrap().to, to);
    assert_eq!(w.gateway.latest(&elsewhere), None);
}

#[test]
fn a_route_to_the_account_itself_or_to_the_gateway_is_refused() {
    let w = World::new();
    let account = w.someone();

    assert_eq!(
        w.open_as(&account, &account, &account),
        Err(Error::InvalidDestination)
    );
    assert_eq!(
        w.open_as(&account, &account, &w.gateway.address),
        Err(Error::InvalidDestination)
    );
    assert_eq!(w.gateway.route(&account), None);
}

#[test]
fn anyone_can_forward_and_only_to_the_destination() {
    let w = World::new();
    let (account, to) = (w.someone(), w.someone());
    w.mint(&account, 15);
    w.open(&account, &to);
    w.mint(&account, 250);

    // No signature from anyone.
    assert_eq!(w.gateway.forward(&account), 250);

    assert_eq!(w.env.auths(), std::vec![]);
    assert_eq!(w.token.balance(&to), 250);
    assert_eq!(w.token.balance(&account), 15);
    assert_eq!(w.token.balance(&w.gateway.address), 0);
}

#[test]
fn what_the_account_held_when_it_was_opened_stays() {
    let w = World::new();
    let (account, to) = (w.someone(), w.someone());
    w.mint(&account, 15);
    w.open(&account, &to);

    assert_eq!(
        w.gateway.try_forward(&account),
        Err(Ok(Error::NothingToForward))
    );
    assert_eq!(w.token.balance(&account), 15);
}

#[test]
fn several_payments_are_forwarded_one_after_another() {
    let w = World::new();
    let (account, to) = (w.someone(), w.someone());
    w.open(&account, &to);

    w.mint(&account, 40);
    assert_eq!(w.gateway.forward(&account), 40);
    assert_eq!(
        w.gateway.try_forward(&account),
        Err(Ok(Error::NothingToForward))
    );
    w.mint(&account, 60);
    w.mint(&account, 1);
    assert_eq!(w.gateway.forward(&account), 61);

    assert_eq!(w.token.balance(&to), 101);
    assert_eq!(w.token.balance(&account), 0);
}

#[test]
fn an_account_without_a_route_is_left_alone() {
    let w = World::new();
    let account = w.someone();
    w.mint(&account, 100);

    assert_eq!(w.gateway.try_forward(&account), Err(Ok(Error::NoRoute)));
    assert_eq!(w.token.balance(&account), 100);
}

#[test]
fn one_accounts_route_cannot_reach_another_accounts_money() {
    let w = World::new();
    let (a, b, to_a, to_b) = (w.someone(), w.someone(), w.someone(), w.someone());
    w.open(&a, &to_a);
    w.open(&b, &to_b);
    w.mint(&a, 70);
    w.mint(&b, 30);

    assert_eq!(w.gateway.forward(&a), 70);

    assert_eq!(w.token.balance(&to_a), 70);
    assert_eq!(w.token.balance(&to_b), 0);
    assert_eq!(w.token.balance(&b), 30);
}

#[test]
fn a_route_stops_when_the_approval_runs_out() {
    let w = World::new();
    let (account, to) = (w.someone(), w.someone());
    w.open(&account, &to);

    w.mint(&account, 10);
    w.env.ledger().set_sequence_number(EXPIRES);
    assert_eq!(w.gateway.forward(&account), 10);

    // One ledger later the route and the approval are both gone.
    w.mint(&account, 10);
    w.env.ledger().set_sequence_number(EXPIRES + 1);
    assert_eq!(w.gateway.try_forward(&account), Err(Ok(Error::NoRoute)));
    assert_eq!(w.gateway.route(&account), None);
    assert_eq!(w.token.allowance(&account, &w.gateway.address), 0);
    assert_eq!(w.token.balance(&account), 10);
}

#[test]
fn keeping_the_route_alive_does_not_keep_it_working() {
    let w = World::new();
    let (account, to) = (w.someone(), w.someone());
    w.open(&account, &to);
    w.mint(&account, 10);

    // Anyone can pay rent for any stored entry. Here someone does, for the
    // route, past the end of the approval.
    w.env.as_contract(&w.gateway.address, || {
        w.env.storage().temporary().extend_ttl(
            &crate::Key::Route(account.clone()),
            600_000,
            600_000,
        );
    });
    w.env.ledger().set_sequence_number(EXPIRES + 1);

    assert!(w.gateway.route(&account).is_some());
    assert_eq!(w.gateway.try_forward(&account), Err(Ok(Error::Expired)));
    assert_eq!(w.token.balance(&account), 10);
}

#[test]
fn the_newest_account_is_remembered_under_its_destination() {
    let w = World::new();
    let (a, b, c, to, other) = (
        w.someone(),
        w.someone(),
        w.someone(),
        w.someone(),
        w.someone(),
    );
    assert_eq!(w.gateway.latest(&to), None);
    w.open(&a, &to);
    assert_eq!(w.gateway.latest(&to), Some(a.clone()));
    w.open(&b, &other);
    w.open(&c, &to);

    assert_eq!(w.gateway.latest(&to), Some(c.clone()));
    assert_eq!(w.gateway.latest(&other), Some(b));
    // The older account's route is untouched by a newer one.
    assert_eq!(w.gateway.route(&a).unwrap().to, to);

    // It is remembered through the route's last ledger, and no longer.
    w.env.ledger().set_sequence_number(EXPIRES);
    assert_eq!(w.gateway.latest(&to), Some(c));
    w.env.ledger().set_sequence_number(EXPIRES + 1);
    assert_eq!(w.gateway.latest(&to), None);
}

/// Only opening a route pays for the gateway itself, thirty days ahead. If
/// nobody opens one for longer the network archives the gateway, and the next
/// call brings it back: a route that is still good still works.
#[test]
fn a_route_outlives_a_gateway_nobody_has_paid_for() {
    const DAY: u32 = 17_280;
    let w = World::new();
    let (account, to) = (w.someone(), w.someone());
    let gateway = w.gateway.mock_all_auths();
    gateway.open(&account, &w.token.address, &to, &(NOW + 90 * DAY));
    let brought_back = || w.env.cost_estimate().resources().disk_read_entries;
    assert_eq!(brought_back(), 0);

    w.env.ledger().set_sequence_number(NOW + 60 * DAY);
    w.mint(&account, 25);
    assert_eq!(w.gateway.forward(&account), 25);
    assert!(brought_back() > 0);
    assert_eq!(w.token.balance(&to), 25);
}

/// Whoever follows the gateway has only its events to go by, so each call's
/// are compared whole.
#[test]
fn opening_and_forwarding_say_what_they_did() {
    let w = World::new();
    let (account, to) = (w.someone(), w.someone());
    let gateway = &w.gateway.address;
    let said = || w.env.events().all().filter_by_contract(gateway);

    w.open(&account, &to);
    assert_eq!(
        said(),
        [Opened {
            account: account.clone(),
            to: to.clone(),
            token: w.token.address.clone(),
            expires: EXPIRES,
        }
        .to_xdr(&w.env, gateway)]
    );

    // One unit is money like any other.
    w.mint(&account, 1);
    assert_eq!(w.gateway.forward(&account), 1);
    assert_eq!(
        said(),
        [Forwarded {
            account: account.clone(),
            to: to.clone(),
            amount: 1,
        }
        .to_xdr(&w.env, gateway)]
    );
    assert_eq!(w.token.balance(&to), 1);
}

#[test]
fn opening_a_route_keeps_the_gateway_alive_and_forwarding_costs_nothing_extra() {
    const DAY: u32 = 17_280;
    let w = World::new();
    let (first, second, to) = (w.someone(), w.someone(), w.someone());
    let lifetime = || {
        w.env
            .as_contract(&w.gateway.address, || w.env.storage().instance().get_ttl())
    };
    w.open(&first, &to);
    assert_eq!(lifetime(), 30 * DAY);

    // Ten days on, a forward leaves the gateway's lifetime alone.
    w.env.ledger().set_sequence_number(NOW + 10 * DAY);
    w.mint(&first, 5);
    w.gateway.forward(&first);
    assert_eq!(lifetime(), 20 * DAY);

    // The next route to be opened tops it up again.
    w.open(&second, &to);
    assert_eq!(lifetime(), 30 * DAY);
}

/// A lockbox with one invoice of 100 for `customer`, and that invoice's
/// address.
fn lockbox_with_invoice<'a>(
    w: &World<'a>,
    customer: &Address,
) -> (lockbox::Client<'a>, Address, Address) {
    let (seller, treasury) = (w.someone(), w.someone());
    let hash = w.env.deployer().upload_contract_wasm(collector::WASM);
    let id = w.env.register(
        lockbox::WASM,
        (
            seller.clone(),
            treasury.clone(),
            w.token.address.clone(),
            w.someone(),
            w.someone(),
            hash,
        ),
    );
    let client = lockbox::Client::new(&w.env, &id);
    let address = client.mock_all_auths().create_invoice(&1, &100, customer);
    w.env.mock_auths(&[]);
    (client, address, treasury)
}

#[test]
fn money_sent_to_a_pay_in_account_pays_the_invoice() {
    let w = World::new();
    let (customer, account) = (w.someone(), w.someone());
    let (lockbox, invoice_address, treasury) = lockbox_with_invoice(&w, &customer);
    w.mint(&account, 15);
    w.open(&account, &invoice_address);

    // The payer does nothing but send money to the account.
    w.mint(&account, 100);
    // After that nobody signs anything.
    assert_eq!(w.gateway.forward(&account), 100);
    assert_eq!(lockbox.collect(&1), 100);
    assert_eq!(w.env.auths(), std::vec![]);

    let invoice = lockbox.invoice(&1);
    assert_eq!(invoice.paid, 100);
    assert_eq!(invoice.status, lockbox::InvoiceStatus::Paid);
    let status = lockbox.status();
    assert_eq!((status.balance, status.books.applied), (100, 100));
    assert_eq!((status.shortfall, status.unbooked), (0, 0));
    assert_eq!(w.token.balance(&account), 15);
    assert_eq!(w.token.balance(&treasury), 0);
}

#[test]
fn paying_too_much_through_a_pay_in_account_leaves_a_credit_for_the_customer() {
    let w = World::new();
    let (customer, account) = (w.someone(), w.someone());
    let (lockbox, invoice_address, _) = lockbox_with_invoice(&w, &customer);
    w.open(&account, &invoice_address);

    w.mint(&account, 60);
    w.gateway.forward(&account);
    lockbox.collect(&1);
    assert_eq!(lockbox.invoice(&1).status, lockbox::InvoiceStatus::Partial);
    w.mint(&account, 70);
    w.gateway.forward(&account);
    lockbox.collect(&1);

    assert_eq!(lockbox.invoice(&1).paid, 100);
    let status = lockbox.status();
    assert_eq!((status.books.applied, status.books.credits), (100, 30));
    assert_eq!(status.balance, 130);
}
