//! TieOut: a receivables lockbox.
//!
//! Every invoice has its own address, derived from the lockbox and a hash of
//! the invoice's ID, amount and refund recipient. Money sent there by a plain
//! transfer is tied to that invoice by the address alone: no off-chain party
//! reports anything. See `README.md` for the design and its limits.
//!
//! The money rule, true after every call:
//!
//! `token balance + shortfall = applied + credits + parked + reserved`
//!
//! `shortfall` is money an issuer clawed back that nobody has yet put back;
//! it is zero in normal operation. Money the lockbox has booked leaves two
//! ways only: applied cash to the treasury fixed at deployment, and credits
//! to the recipient recorded on the receipt. Nothing leaves while there is a
//! shortfall. Two calls pass money through without booking it: `rescue`
//! sends on, in the same call, exactly what it pulled from an address that
//! is not a recorded invoice's payment, to the customer that address names;
//! and `cover` returns to its payer whatever it pulled beyond the shortfall.
#![no_std]

mod types;
pub use types::*;

use soroban_sdk::{
    contract, contractclient, contractimpl, deploy::DeployerWithAddress, panic_with_error,
    token::TokenClient, xdr::ToXdr, Address, Bytes, BytesN, ContractExecutable, Env, MuxedAddress,
    Vec,
};

/// Ledgers in a day at five seconds each.
const DAY: u32 = 17_280;
/// Storage lifetime. Every call tops what it touches back up to `KEEP`, once
/// it has fallen below `RENEW`, so a call pays rent only for the time since
/// the previous one. Anything left to expire is archived, not deleted: the
/// network restores it in the next transaction that needs it, and anyone can
/// extend a lifetime at any time without going through this contract.
const KEEP: u32 = 30 * DAY;
const RENEW: u32 = KEEP - DAY;
/// Most invoices one `collect_many` call accepts.
const MAX_BATCH: u32 = 10;

/// The collector deployed at each invoice address (see `contracts/collector`).
#[contractclient(name = "CollectorClient")]
pub trait CollectorIface {
    fn sweep(env: Env, token: Address) -> i128;
}

#[contract]
pub struct TieOut;

/// State loaded at the start of a call, after the books have been brought
/// into line with the balance.
struct Ctx {
    cfg: Config,
    books: Books,
    me: Address,
}

#[contractimpl]
impl TieOut {
    /// Deploys a lockbox. Nothing set here can change afterwards.
    pub fn __constructor(
        env: Env,
        seller: Address,
        treasury: Address,
        token: Address,
        maker: Address,
        checker: Address,
        collector_hash: BytesN<32>,
    ) {
        let me = env.current_contract_address();
        if [&seller, &treasury, &token, &maker, &checker].contains(&&me) || maker == checker {
            panic_with_error!(&env, Error::InvalidAddress);
        }
        let cfg = Config {
            seller,
            treasury,
            token,
            maker,
            checker,
            collector_hash,
        };
        let books = Books {
            applied: 0,
            credits: 0,
            parked: 0,
            reserved: 0,
            shortfall: 0,
            swept: 0,
            entries: 0,
            receipts: 0,
            journal: BytesN::from_array(&env, &[0; 32]),
            period: 1,
        };
        env.storage().instance().set(&Key::Config, &cfg);
        env.storage().instance().set(&Key::Books, &books);
        bump_instance(&env);
    }

    // ---- invoices -----------------------------------------------------------

    /// Records an invoice and returns its address. `customer` receives any
    /// refund of money sent to that address and may be muxed (a pooled wallet
    /// plus its customer's ID). The terms can never change, because the
    /// address is derived from them.
    pub fn create_invoice(
        env: Env,
        invoice: u64,
        amount: i128,
        customer: MuxedAddress,
    ) -> Result<Address, Error> {
        load_config(&env).seller.require_auth();
        let ctx = open(&env);
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let key = Key::Invoice(invoice);
        if env.storage().persistent().has(&key) {
            return Err(Error::InvoiceExists);
        }
        let mut inv = Invoice {
            amount,
            paid: 0,
            customer: customer.address(),
            customer_id: customer.id(),
            status: InvoiceStatus::Open,
            collector: false,
        };
        if inv.customer == ctx.me {
            return Err(Error::InvalidAddress);
        }
        let address = address_of(&env, invoice, &inv);
        // Already true if money sent here before the invoice was recorded
        // has been sent back with `rescue`.
        inv.collector = address.exists();
        put(&env, &key, &inv);
        save(&env, &ctx);
        InvoiceCreated {
            invoice,
            amount,
            customer: inv.customer,
            customer_id: inv.customer_id,
            address: address.clone(),
        }
        .publish(&env);
        Ok(address)
    }

    /// Stops an invoice accepting payment. Whatever already waits at its
    /// address is collected first, so cancelling cannot turn a payment that
    /// was on time into a credit. If that pays the invoice off, there is
    /// nothing left to cancel: the call fails with `InvoiceNotOpen` and
    /// changes nothing. Money that arrives after a cancellation becomes a
    /// credit: to the payer on the pay link, to the invoice's customer on its
    /// address.
    pub fn cancel_invoice(env: Env, invoice: u64) -> Result<(), Error> {
        load_config(&env).seller.require_auth();
        let mut ctx = open(&env);
        collect_one(&env, &mut ctx, invoice)?;
        let key = Key::Invoice(invoice);
        let mut inv = invoice_or_err(&env, invoice)?;
        if !matches!(inv.status, InvoiceStatus::Open | InvoiceStatus::Partial) {
            return Err(Error::InvoiceNotOpen);
        }
        inv.status = InvoiceStatus::Cancelled;
        put(&env, &key, &inv);
        InvoiceCancelled { invoice }.publish(&env);
        save(&env, &ctx);
        Ok(())
    }

    // ---- money in -----------------------------------------------------------

    /// Pay link. The payer signs, the lockbox pulls `amount` and applies it.
    /// Any refund of this payment goes to `payer`, at `return_id` if given.
    /// Returns the receipt number.
    pub fn pay(
        env: Env,
        payer: Address,
        invoice: u64,
        amount: i128,
        return_id: Option<u64>,
    ) -> Result<u64, Error> {
        payer.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let mut ctx = open(&env);
        if payer == ctx.me {
            return Err(Error::InvalidAddress);
        }
        let mut inv = invoice_or_err(&env, invoice)?;
        let token = TokenClient::new(&env, &ctx.cfg.token);
        let before = token.balance(&ctx.me);
        token.transfer(&payer, &ctx.me, &amount);
        let got = token.balance(&ctx.me) - before;
        // Book what arrived, not what was asked for. A token that delivered
        // nothing leaves nothing to book.
        if got <= 0 {
            return Err(Error::InvalidAmount);
        }
        let receipt = apply(
            &env,
            &mut ctx.books,
            invoice,
            &mut inv,
            Rail::PayLink,
            got,
            payer,
            return_id,
        );
        put(&env, &Key::Invoice(invoice), &inv);
        save(&env, &ctx);
        Ok(receipt)
    }

    /// Moves whatever sits at the invoice's address into the lockbox and
    /// applies it. Anyone may call. Returns the amount collected.
    pub fn collect(env: Env, invoice: u64) -> Result<i128, Error> {
        let mut ctx = open(&env);
        let got = collect_one(&env, &mut ctx, invoice)?;
        if got <= 0 {
            return Err(Error::NothingToCollect);
        }
        save(&env, &ctx);
        Ok(got)
    }

    /// `collect` for up to ten invoices, skipping addresses that hold nothing.
    /// Returns the total collected.
    pub fn collect_many(env: Env, invoices: Vec<u64>) -> Result<i128, Error> {
        if invoices.len() > MAX_BATCH {
            return Err(Error::TooMany);
        }
        let mut ctx = open(&env);
        let mut total = 0;
        for invoice in invoices.iter() {
            total += collect_one(&env, &mut ctx, invoice)?;
        }
        save(&env, &ctx);
        Ok(total)
    }

    /// Books any balance the lockbox cannot account for as parked. Every
    /// other call does this first; it is public so anyone can settle the
    /// books. Returns the total now parked.
    pub fn park(env: Env) -> i128 {
        let ctx = open(&env);
        save(&env, &ctx);
        ctx.books.parked
    }

    /// Puts back money an issuer clawed out of the lockbox. `from` signs and
    /// pays `amount`. If that is more than is missing, because someone else
    /// covered part of it first, the excess goes straight back to `from` in
    /// the same call. The transfer is always for exactly the amount `from`
    /// signed, so a cover cannot be made to fail by covering a little ahead
    /// of it. This is the only way a shortfall clears: a plain transfer to
    /// the lockbox is parked like any other. Returns the amount covered.
    pub fn cover(env: Env, from: Address, amount: i128) -> Result<i128, Error> {
        from.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let mut ctx = open(&env);
        if from == ctx.me {
            return Err(Error::InvalidAddress);
        }
        if ctx.books.shortfall == 0 {
            return Err(Error::NoShortfall);
        }
        let token = TokenClient::new(&env, &ctx.cfg.token);
        let before = token.balance(&ctx.me);
        token.transfer(&from, &ctx.me, &amount);
        let got = token.balance(&ctx.me) - before;
        let covered = got.min(ctx.books.shortfall);
        if covered <= 0 {
            return Err(Error::InvalidAmount);
        }
        if got > covered {
            token.transfer(&ctx.me, &from, &(got - covered));
        }
        ctx.books.shortfall -= covered;
        let entry = journal(&env, &mut ctx.books, KIND_COVERED, 0, covered, 0);
        Covered {
            from,
            amount: covered,
            entry,
        }
        .publish(&env);
        save(&env, &ctx);
        Ok(covered)
    }

    /// Sends back whatever sits at the address a set of terms derives, to
    /// the customer those terms name. Anyone may call.
    ///
    /// The one thing it will not touch is the lockbox's own token at a
    /// recorded invoice's address: that is a payment, and it is collected.
    /// Everything else an address can hold is covered: a different token
    /// sent by mistake, or money sent to an address for terms the seller
    /// never recorded, or recorded differently under that number. Because
    /// the customer is part of what the address is derived from, naming a
    /// different recipient only names a different, empty address.
    ///
    /// Until an invoice is recorded, money at its address is not a payment
    /// and whoever calls first decides: this call sends it back, or the
    /// seller records exactly those terms and it becomes a payment. Either
    /// way it reaches only the lockbox's books or the customer the address
    /// names. A seller should not treat an invoice as paid before recording
    /// it and collecting.
    ///
    /// Nothing the lockbox has booked moves. `token` can be any contract and
    /// `invoice` any number, so the `Rescued` and `CollectorDeployed` events
    /// this emits prove nothing about value or about a recorded invoice;
    /// `InvoiceCreated` is the only event that says what an invoice's
    /// address is.
    pub fn rescue(
        env: Env,
        invoice: u64,
        amount: i128,
        customer: MuxedAddress,
        token: Address,
    ) -> Result<i128, Error> {
        let ctx = open(&env);
        let to = customer.address();
        let to_id = customer.id();
        if to == ctx.me {
            return Err(Error::InvalidAddress);
        }
        let key = Key::Invoice(invoice);
        let mut recorded: Option<Invoice> = get(&env, &key).filter(|inv: &Invoice| {
            inv.amount == amount && inv.customer == to && inv.customer_id == to_id
        });
        if recorded.is_some() && token == ctx.cfg.token {
            return Err(Error::WrongToken);
        }
        let deployer = deployer_for(&env, salt_of(&env, invoice, amount, &to, to_id));
        let address = deployer.deployed_address();
        let other = TokenClient::new(&env, &token);
        if other.balance(&address) <= 0 {
            return Err(Error::NothingToCollect);
        }
        ensure_collector(&env, &ctx.cfg, invoice, deployer);
        if let Some(inv) = recorded.as_mut() {
            inv.collector = true;
            put(&env, &key, inv);
        }
        // Pass on exactly what arrived here, whatever the collector reports.
        let before = other.balance(&ctx.me);
        CollectorClient::new(&env, &address).sweep(&token);
        let returned = other.balance(&ctx.me) - before;
        if returned <= 0 {
            return Err(Error::NothingToCollect);
        }
        other.transfer(&ctx.me, &customer, &returned);
        Rescued {
            invoice,
            token,
            amount: returned,
            to,
            to_id,
        }
        .publish(&env);
        save(&env, &ctx);
        Ok(returned)
    }

    // ---- money out ----------------------------------------------------------

    /// Sends all applied cash to the treasury. Anyone may call. Credits,
    /// parked and reserved money never move here.
    pub fn sweep(env: Env) -> Result<i128, Error> {
        let mut ctx = open(&env);
        if ctx.books.shortfall > 0 {
            return Err(Error::Shortfall);
        }
        let amount = ctx.books.applied;
        if amount == 0 {
            return Err(Error::NothingToSweep);
        }
        ctx.books.applied = 0;
        ctx.books.swept += amount;
        TokenClient::new(&env, &ctx.cfg.token).transfer(&ctx.me, &ctx.cfg.treasury, &amount);
        let entry = journal(&env, &mut ctx.books, KIND_SWEEP, 0, amount, 0);
        Swept { amount, entry }.publish(&env);
        save(&env, &ctx);
        Ok(amount)
    }

    /// Returns credit from a receipt to its recorded recipient. The seller or
    /// the recipient may call. `to` must be that recipient exactly, including
    /// the ID. Sends `amount`, or all the credit left if that is less, and
    /// returns what was sent. Each caller's `request` number works once per
    /// receipt, so a retry cannot pay twice and neither party can use up the
    /// other's numbers.
    pub fn refund(
        env: Env,
        caller: Address,
        receipt: u64,
        request: u64,
        amount: i128,
        to: MuxedAddress,
    ) -> Result<i128, Error> {
        caller.require_auth();
        let mut ctx = open(&env);
        let key = Key::Receipt(receipt);
        let mut rec: Receipt = get(&env, &key).ok_or(Error::ReceiptNotFound)?;
        if caller != ctx.cfg.seller && caller != rec.refund_to {
            return Err(Error::NotAuthorized);
        }
        // Before the other checks, so a retry of a refund that went through is
        // told so rather than that the credit is gone.
        let request_key = Key::Request(receipt, caller, request);
        if env.storage().persistent().has(&request_key) {
            return Err(Error::RequestUsed);
        }
        if ctx.books.shortfall > 0 {
            return Err(Error::Shortfall);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if to.address() != rec.refund_to || to.id() != rec.refund_id {
            return Err(Error::WrongRecipient);
        }
        if rec.credit == 0 {
            return Err(Error::NoCredit);
        }
        let amount = amount.min(rec.credit);
        rec.credit -= amount;
        ctx.books.credits -= amount;
        put(&env, &key, &rec);
        put(&env, &request_key, &true);
        TokenClient::new(&env, &ctx.cfg.token).transfer(&ctx.me, &to, &amount);
        let entry = journal(&env, &mut ctx.books, KIND_REFUND, receipt, amount, 0);
        Refunded {
            receipt,
            request,
            amount,
            to: rec.refund_to,
            to_id: rec.refund_id,
            entry,
        }
        .publish(&env);
        save(&env, &ctx);
        Ok(amount)
    }

    // ---- releasing parked money ---------------------------------------------

    /// The maker proposes applying parked money to an invoice, citing the
    /// transfer that brought it (`tx`, `index`). The amount is reserved until
    /// the checker decides. The contract cannot read that transfer, which is
    /// why a second key must agree and why a release can never create a
    /// refundable credit. The first amount approved against a transfer is
    /// taken as its size: later proposals citing it cannot exceed what that
    /// release left unapplied. So to split one transfer across two invoices,
    /// the first proposal names the whole transfer; what its invoice does not
    /// owe returns to parked and can be proposed for the second.
    pub fn propose(
        env: Env,
        tx: BytesN<32>,
        index: u32,
        invoice: u64,
        amount: i128,
    ) -> Result<(), Error> {
        load_config(&env).maker.require_auth();
        let mut ctx = open(&env);
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        invoice_or_err(&env, invoice)?;
        // A transfer backs releases up to the amount first approved against
        // it. What an earlier release could not apply may be proposed again.
        let left: Option<i128> = get(&env, &Key::Released(tx.clone(), index));
        if left.is_some_and(|left| amount > left) {
            return Err(Error::EvidenceUsed);
        }
        let key = Key::Proposal(tx.clone(), index);
        if env.storage().persistent().has(&key) {
            return Err(Error::ProposalExists);
        }
        if amount > ctx.books.parked {
            return Err(Error::ExceedsParked);
        }
        ctx.books.parked -= amount;
        ctx.books.reserved += amount;
        put(&env, &key, &Proposal { invoice, amount });
        Proposed {
            invoice,
            tx,
            index,
            amount,
        }
        .publish(&env);
        save(&env, &ctx);
        Ok(())
    }

    /// The checker approves a proposal, naming the invoice and amount being
    /// approved. If the stored proposal differs, because the maker replaced
    /// it after the checker looked, nothing happens. The money is applied to
    /// the invoice, up to what the invoice still owes; anything above that
    /// goes back to parked, so a release can never create a refundable
    /// credit. Fails if the invoice owes nothing. Returns the receipt number.
    pub fn approve(
        env: Env,
        tx: BytesN<32>,
        index: u32,
        invoice: u64,
        amount: i128,
    ) -> Result<u64, Error> {
        load_config(&env).checker.require_auth();
        let mut ctx = open(&env);
        let key = Key::Proposal(tx.clone(), index);
        let p: Proposal = get(&env, &key).ok_or(Error::ProposalNotFound)?;
        if p.invoice != invoice || p.amount != amount {
            return Err(Error::ProposalChanged);
        }
        let mut inv = invoice_or_err(&env, invoice)?;
        let applied = p.amount.min(due(&inv));
        if applied == 0 {
            return Err(Error::NothingDue);
        }
        let returned = p.amount - applied;
        ctx.books.reserved -= p.amount;
        ctx.books.parked += returned;
        let customer = inv.customer.clone();
        let customer_id = inv.customer_id;
        let receipt = apply(
            &env,
            &mut ctx.books,
            invoice,
            &mut inv,
            Rail::Released,
            applied,
            customer,
            customer_id,
        );
        put(&env, &Key::Invoice(invoice), &inv);
        env.storage().persistent().remove(&key);
        let evidence = Key::Released(tx.clone(), index);
        let left: i128 = get(&env, &evidence).unwrap_or(p.amount);
        put(&env, &evidence, &(left - applied));
        Approved {
            invoice,
            tx,
            index,
            receipt,
            amount: applied,
            returned,
        }
        .publish(&env);
        save(&env, &ctx);
        Ok(receipt)
    }

    /// The checker rejects a proposal. The money returns to parked and the
    /// same transfer may be proposed again.
    pub fn reject(env: Env, tx: BytesN<32>, index: u32) -> Result<(), Error> {
        let checker = load_config(&env).checker;
        checker.require_auth();
        drop_proposal(&env, tx, index, checker)
    }

    /// The maker takes back a proposal the checker has not decided. Without
    /// this, a lost checker key would leave the money reserved for good.
    pub fn withdraw(env: Env, tx: BytesN<32>, index: u32) -> Result<(), Error> {
        let maker = load_config(&env).maker;
        maker.require_auth();
        drop_proposal(&env, tx, index, maker)
    }

    // ---- period close -------------------------------------------------------

    /// Closes the open period and stores a snapshot of the books. Fails while
    /// there is a shortfall or a proposal is waiting.
    pub fn close(env: Env) -> Result<Snapshot, Error> {
        load_config(&env).seller.require_auth();
        let mut ctx = open(&env);
        if ctx.books.shortfall > 0 {
            return Err(Error::Shortfall);
        }
        if ctx.books.reserved > 0 {
            return Err(Error::ProposalsPending);
        }
        let b = &ctx.books;
        let snapshot = Snapshot {
            period: b.period,
            ledger: env.ledger().sequence(),
            timestamp: env.ledger().timestamp(),
            applied: b.applied,
            credits: b.credits,
            parked: b.parked,
            swept: b.swept,
            entries: b.entries,
            receipts: b.receipts,
            journal: b.journal.clone(),
        };
        put(&env, &Key::Snapshot(b.period), &snapshot);
        Closed {
            period: b.period,
            entries: b.entries,
            journal: b.journal.clone(),
        }
        .publish(&env);
        ctx.books.period += 1;
        save(&env, &ctx);
        Ok(snapshot)
    }

    // ---- views --------------------------------------------------------------

    /// The parties, token and collector code fixed at deployment.
    pub fn config(env: Env) -> Config {
        load_config(&env)
    }

    /// Balance, books and any gap between them, without changing anything.
    pub fn status(env: Env) -> Status {
        let cfg = load_config(&env);
        let books = load_books(&env);
        let balance = TokenClient::new(&env, &cfg.token).balance(&env.current_contract_address());
        let expected = tracked(&books) - books.shortfall;
        Status {
            balance,
            unbooked: (balance - expected).max(0),
            shortfall: books.shortfall + (expected - balance).max(0),
            books,
        }
    }

    pub fn invoice(env: Env, invoice: u64) -> Result<Invoice, Error> {
        invoice_or_err(&env, invoice)
    }

    /// The address that belongs to a recorded invoice.
    pub fn invoice_address(env: Env, invoice: u64) -> Result<Address, Error> {
        Ok(address_of(&env, invoice, &invoice_or_err(&env, invoice)?))
    }

    /// The address a set of terms would have, recorded or not. A buyer can
    /// compare this with the address on an invoice before paying, and should
    /// also check that `invoice` shows the same terms recorded: money sent
    /// for terms that are not recorded is not a payment and can only be sent
    /// back with `rescue`.
    pub fn derive_address(env: Env, invoice: u64, amount: i128, customer: MuxedAddress) -> Address {
        let salt = salt_of(&env, invoice, amount, &customer.address(), customer.id());
        deployer_for(&env, salt).deployed_address()
    }

    /// Money waiting at an invoice's address, not yet collected.
    pub fn uncollected(env: Env, invoice: u64) -> Result<i128, Error> {
        let address = address_of(&env, invoice, &invoice_or_err(&env, invoice)?);
        Ok(TokenClient::new(&env, &load_config(&env).token).balance(&address))
    }

    pub fn receipt(env: Env, receipt: u64) -> Result<Receipt, Error> {
        get(&env, &Key::Receipt(receipt)).ok_or(Error::ReceiptNotFound)
    }

    pub fn proposal(env: Env, tx: BytesN<32>, index: u32) -> Option<Proposal> {
        get(&env, &Key::Proposal(tx, index))
    }

    pub fn snapshot(env: Env, period: u32) -> Option<Snapshot> {
        get(&env, &Key::Snapshot(period))
    }
}

// ---- internals ---------------------------------------------------------------

fn load_config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn load_books(env: &Env) -> Books {
    env.storage().instance().get(&Key::Books).unwrap()
}

fn tracked(b: &Books) -> i128 {
    b.applied + b.credits + b.parked + b.reserved
}

/// Loads state and brings the books into line with the balance, so that the
/// money rule holds before the call does anything else.
///
/// More money than the books expect is parked: stray transfers and dust can
/// never be mistaken for applied cash, and never block a call. Less money than
/// the books expect is a clawback, recorded as a shortfall. Either way the
/// change gets a journal entry.
fn open(env: &Env) -> Ctx {
    bump_instance(env);
    let cfg = load_config(env);
    let mut books = load_books(env);
    let me = env.current_contract_address();
    let balance = TokenClient::new(env, &cfg.token).balance(&me);
    let expected = tracked(&books) - books.shortfall;
    if balance > expected {
        let amount = balance - expected;
        books.parked += amount;
        let entry = journal(env, &mut books, KIND_PARKED, 0, amount, 0);
        Parked { amount, entry }.publish(env);
    } else if balance < expected {
        let amount = expected - balance;
        books.shortfall += amount;
        let entry = journal(env, &mut books, KIND_SHORTFALL, 0, amount, 0);
        ShortfallBooked { amount, entry }.publish(env);
    }
    Ctx { cfg, books, me }
}

fn save(env: &Env, ctx: &Ctx) {
    env.storage().instance().set(&Key::Books, &ctx.books);
}

/// Appends an entry to the journal hash and returns its number.
///
/// `next = sha256(previous[32] || entry[8] || kind[1] || reference[8] || amount[16] || applied[16])`,
/// big-endian, 81 bytes. `reference` is the invoice for a receipt, the receipt
/// for a refund, and zero otherwise. `applied` is the part of a receipt that
/// went to its invoice, the rest being credit, and zero for other kinds. With
/// both amounts hashed, the journal alone determines the books.
fn journal(
    env: &Env,
    books: &mut Books,
    kind: u8,
    reference: u64,
    amount: i128,
    applied: i128,
) -> u64 {
    books.entries += 1;
    let mut bytes = Bytes::from_array(env, &books.journal.to_array());
    bytes.extend_from_array(&books.entries.to_be_bytes());
    bytes.push_back(kind);
    bytes.extend_from_array(&reference.to_be_bytes());
    bytes.extend_from_array(&amount.to_be_bytes());
    bytes.extend_from_array(&applied.to_be_bytes());
    books.journal = env.crypto().sha256(&bytes).to_bytes();
    books.entries
}

/// The salt an invoice's address is derived from. It commits to the terms:
///
/// `sha256(invoice[8] || amount[16] || has_id[1] || customer_id[8] || XDR(customer))`
fn salt_of(
    env: &Env,
    invoice: u64,
    amount: i128,
    customer: &Address,
    customer_id: Option<u64>,
) -> BytesN<32> {
    let mut bytes = Bytes::from_array(env, &invoice.to_be_bytes());
    bytes.extend_from_array(&amount.to_be_bytes());
    bytes.push_back(customer_id.is_some() as u8);
    bytes.extend_from_array(&customer_id.unwrap_or(0).to_be_bytes());
    bytes.append(&customer.clone().to_xdr(env));
    env.crypto().sha256(&bytes).to_bytes()
}

fn deployer_for(env: &Env, salt: BytesN<32>) -> DeployerWithAddress {
    env.deployer().with_current_contract(salt)
}

fn deployer_of(env: &Env, invoice: u64, inv: &Invoice) -> DeployerWithAddress {
    let salt = salt_of(env, invoice, inv.amount, &inv.customer, inv.customer_id);
    deployer_for(env, salt)
}

fn address_of(env: &Env, invoice: u64, inv: &Invoice) -> Address {
    deployer_of(env, invoice, inv).deployed_address()
}

/// What an invoice still owes. A cancelled invoice owes nothing.
fn due(inv: &Invoice) -> i128 {
    if inv.status == InvoiceStatus::Cancelled {
        0
    } else {
        inv.amount - inv.paid
    }
}

/// Collects one invoice address. Returns zero if it holds nothing.
fn collect_one(env: &Env, ctx: &mut Ctx, invoice: u64) -> Result<i128, Error> {
    let mut inv = invoice_or_err(env, invoice)?;
    let token = TokenClient::new(env, &ctx.cfg.token);
    let deployer = deployer_of(env, invoice, &inv);
    let address = deployer.deployed_address();
    // Check before deploying, so an empty address costs a caller nothing to
    // create and leaves no receipt.
    if token.balance(&address) <= 0 {
        return Ok(0);
    }
    ensure_collector(env, &ctx.cfg, invoice, deployer);
    inv.collector = true;
    // Trust our own balance, not the collector's return value.
    let before = token.balance(&ctx.me);
    CollectorClient::new(env, &address).sweep(&ctx.cfg.token);
    let got = token.balance(&ctx.me) - before;
    if got > 0 {
        let customer = inv.customer.clone();
        let customer_id = inv.customer_id;
        apply(
            env,
            &mut ctx.books,
            invoice,
            &mut inv,
            Rail::InvoiceAddress,
            got,
            customer,
            customer_id,
        );
    }
    put(env, &Key::Invoice(invoice), &inv);
    Ok(got)
}

/// Deploys the collector at an address this lockbox derives, if nothing is
/// there yet, and tops up its lifetime. The code is the hash fixed at
/// deployment and its owner is this lockbox, so only this lockbox can ever
/// move what is there. Nobody else can deploy at these addresses: they are
/// derived from this lockbox as deployer.
fn ensure_collector(env: &Env, cfg: &Config, invoice: u64, deployer: DeployerWithAddress) {
    let address = deployer.deployed_address();
    if !address.exists() {
        deployer.deploy_contract(
            ContractExecutable::Wasm(cfg.collector_hash.clone()),
            (env.current_contract_address(),),
        );
        CollectorDeployed {
            invoice,
            address: address.clone(),
        }
        .publish(env);
    }
    env.deployer().extend_ttl(address, RENEW, KEEP);
}

/// Removes a proposal and returns its money from reserved to parked.
fn drop_proposal(env: &Env, tx: BytesN<32>, index: u32, by: Address) -> Result<(), Error> {
    let mut ctx = open(env);
    let key = Key::Proposal(tx.clone(), index);
    let p: Proposal = get(env, &key).ok_or(Error::ProposalNotFound)?;
    ctx.books.reserved -= p.amount;
    ctx.books.parked += p.amount;
    env.storage().persistent().remove(&key);
    Rejected {
        invoice: p.invoice,
        tx,
        index,
        amount: p.amount,
        by,
    }
    .publish(env);
    save(env, &ctx);
    Ok(())
}

/// Ties `got` to an invoice: up to the amount due is applied, the rest becomes
/// a credit refundable to `refund_to`. Returns the receipt number.
#[allow(clippy::too_many_arguments)]
fn apply(
    env: &Env,
    books: &mut Books,
    invoice: u64,
    inv: &mut Invoice,
    rail: Rail,
    got: i128,
    refund_to: Address,
    refund_id: Option<u64>,
) -> u64 {
    let applied = got.min(due(inv));
    let credit = got - applied;
    inv.paid += applied;
    if inv.status != InvoiceStatus::Cancelled {
        inv.status = if inv.paid == inv.amount {
            InvoiceStatus::Paid
        } else if inv.paid > 0 {
            InvoiceStatus::Partial
        } else {
            InvoiceStatus::Open
        };
    }
    books.applied += applied;
    books.credits += credit;
    books.receipts += 1;
    let receipt = books.receipts;
    put(
        env,
        &Key::Receipt(receipt),
        &Receipt {
            invoice,
            rail,
            amount: got,
            applied,
            credit,
            refund_to,
            refund_id,
        },
    );
    let kind = match rail {
        Rail::PayLink => KIND_PAY_LINK,
        Rail::InvoiceAddress => KIND_INVOICE_ADDRESS,
        Rail::Released => KIND_RELEASED,
    };
    let entry = journal(env, books, kind, invoice, got, applied);
    Received {
        invoice,
        receipt,
        rail,
        amount: got,
        applied,
        credit,
        entry,
    }
    .publish(env);
    receipt
}

fn invoice_or_err(env: &Env, invoice: u64) -> Result<Invoice, Error> {
    get(env, &Key::Invoice(invoice)).ok_or(Error::InvoiceNotFound)
}

fn get<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &Key) -> Option<T> {
    env.storage().persistent().get(key)
}

/// Writes a persistent entry and tops up its lifetime.
fn put<T: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &Key, value: &T) {
    env.storage().persistent().set(key, value);
    env.storage().persistent().extend_ttl(key, RENEW, KEEP);
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(RENEW, KEEP);
}

#[cfg(test)]
mod test;
