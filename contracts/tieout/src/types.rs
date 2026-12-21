//! Data types, storage keys, errors and events.

use soroban_sdk::{contracterror, contractevent, contracttype, Address, BytesN};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// An invoice with this ID already exists.
    InvoiceExists = 1,
    InvoiceNotFound = 2,
    /// Amounts must be greater than zero.
    InvalidAmount = 3,
    /// The lockbox itself was named where an outside address is required, or
    /// the maker and checker are the same key.
    InvalidAddress = 4,
    /// The invoice address holds none of the token.
    NothingToCollect = 5,
    NothingToSweep = 6,
    ReceiptNotFound = 7,
    /// The caller is neither the seller nor the recipient of this refund.
    NotAuthorized = 8,
    /// `to` is not exactly the recorded recipient, including its ID.
    WrongRecipient = 9,
    /// The receipt has no credit left to refund.
    NoCredit = 10,
    /// This refund request ID has been used.
    RequestUsed = 11,
    /// An issuer clawed money out of the lockbox. Nothing may leave until
    /// `cover` has put it back.
    Shortfall = 12,
    /// A proposal citing this transfer is already waiting.
    ProposalExists = 13,
    ProposalNotFound = 14,
    /// This transfer has already backed releases up to the amount first
    /// approved against it.
    EvidenceUsed = 15,
    ExceedsParked = 16,
    /// The invoice owes nothing, so nothing can be released to it.
    NothingDue = 17,
    /// A proposal is waiting for the checker.
    ProposalsPending = 18,
    /// More invoices than one call may collect.
    TooMany = 19,
    /// Only an open or partly paid invoice can be cancelled.
    InvoiceNotOpen = 20,
    /// The lockbox's own token at a recorded invoice's address is collected,
    /// not sent back.
    WrongToken = 21,
    /// There is no shortfall to cover.
    NoShortfall = 22,
    /// The proposal is not the one the checker approved: its invoice or
    /// amount differs.
    ProposalChanged = 23,
}

/// Fixed at deployment. Nothing in the contract can change it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub seller: Address,
    pub treasury: Address,
    pub token: Address,
    pub maker: Address,
    pub checker: Address,
    pub collector_hash: BytesN<32>,
}

/// The lockbox's books. After every call,
/// `applied + credits + parked + reserved` equals the token balance plus
/// `shortfall`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Books {
    /// Applied to invoices and not yet swept to the treasury.
    pub applied: i128,
    /// Owed back to payers.
    pub credits: i128,
    /// Held with no on-chain proof of which invoice it paid.
    pub parked: i128,
    /// Parked money named in a proposal that awaits the checker.
    pub reserved: i128,
    /// Clawed back by the issuer and not yet covered. Zero when healthy.
    pub shortfall: i128,
    /// Lifetime total sent to the treasury.
    pub swept: i128,
    /// Number of journal entries so far.
    pub entries: u64,
    /// Number of receipts so far.
    pub receipts: u64,
    /// Running hash of the journal.
    pub journal: BytesN<32>,
    /// The open period, starting at 1.
    pub period: u32,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum InvoiceStatus {
    Open,
    Partial,
    Paid,
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    pub amount: i128,
    /// Applied so far. Never more than `amount`.
    pub paid: i128,
    /// Who receives refunds of money sent to the invoice address.
    pub customer: Address,
    /// The customer's sub-account ID, if the customer is a pooled wallet.
    pub customer_id: Option<u64>,
    pub status: InvoiceStatus,
    /// Whether a collector has been deployed at the invoice address, as of
    /// the last call that touched this invoice.
    pub collector: bool,
}

/// How a receipt reached the lockbox.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Rail {
    /// The payer signed `pay`.
    PayLink,
    /// A plain transfer to the invoice address, collected later.
    InvoiceAddress,
    /// Parked money released by the maker and the checker.
    Released,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub invoice: u64,
    pub rail: Rail,
    pub amount: i128,
    pub applied: i128,
    /// Credit still refundable from this receipt.
    pub credit: i128,
    pub refund_to: Address,
    pub refund_id: Option<u64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proposal {
    pub invoice: u64,
    pub amount: i128,
}

/// What the contract certifies at a period close. Every field is computed by
/// the contract; none is supplied by the caller.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Snapshot {
    pub period: u32,
    pub ledger: u32,
    pub timestamp: u64,
    pub applied: i128,
    pub credits: i128,
    pub parked: i128,
    pub swept: i128,
    pub entries: u64,
    pub receipts: u64,
    pub journal: BytesN<32>,
}

/// A read-only picture of the lockbox for dashboards and verifiers.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Status {
    pub balance: i128,
    pub books: Books,
    /// Balance not yet booked. The next call books it as parked.
    pub unbooked: i128,
    /// The shortfall, including any the next call has yet to book.
    pub shortfall: i128,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Config,
    Books,
    Invoice(u64),
    Receipt(u64),
    /// A refund request: receipt number, who asked, and their request number.
    Request(u64, Address, u64),
    Proposal(BytesN<32>, u32),
    /// How much a cited transfer can still back: what was first approved
    /// against it, less everything applied since.
    Released(BytesN<32>, u32),
    Snapshot(u32),
}

// ---- journal entry kinds ---------------------------------------------------

pub const KIND_PAY_LINK: u8 = 1;
pub const KIND_INVOICE_ADDRESS: u8 = 2;
pub const KIND_RELEASED: u8 = 3;
pub const KIND_REFUND: u8 = 4;
pub const KIND_SWEEP: u8 = 5;
pub const KIND_PARKED: u8 = 6;
pub const KIND_SHORTFALL: u8 = 7;
pub const KIND_COVERED: u8 = 8;

// ---- events -----------------------------------------------------------------
//
// Every change to the books or to an invoice publishes one. Events that carry
// an `entry` are money movements and are also in the journal hash.

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceCreated {
    #[topic]
    pub invoice: u64,
    pub amount: i128,
    pub customer: Address,
    pub customer_id: Option<u64>,
    pub address: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceCancelled {
    #[topic]
    pub invoice: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollectorDeployed {
    #[topic]
    pub invoice: u64,
    pub address: Address,
}

/// Money was tied to an invoice. Journal kinds 1 to 3.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Received {
    #[topic]
    pub invoice: u64,
    pub receipt: u64,
    pub rail: Rail,
    pub amount: i128,
    pub applied: i128,
    pub credit: i128,
    pub entry: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Refunded {
    #[topic]
    pub receipt: u64,
    pub request: u64,
    pub amount: i128,
    pub to: Address,
    pub to_id: Option<u64>,
    pub entry: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Swept {
    pub amount: i128,
    pub entry: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Parked {
    pub amount: i128,
    pub entry: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proposed {
    #[topic]
    pub invoice: u64,
    pub tx: BytesN<32>,
    pub index: u32,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rejected {
    #[topic]
    pub invoice: u64,
    pub tx: BytesN<32>,
    pub index: u32,
    pub amount: i128,
    /// The checker, or the maker withdrawing its own proposal.
    pub by: Address,
}

/// The checker approved a proposal. `amount` was applied under `receipt`;
/// `returned` exceeded what the invoice owed and went back to parked.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Approved {
    #[topic]
    pub invoice: u64,
    pub tx: BytesN<32>,
    pub index: u32,
    pub receipt: u64,
    pub amount: i128,
    pub returned: i128,
}

/// The balance fell below the books: an issuer clawed money back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShortfallBooked {
    pub amount: i128,
    pub entry: u64,
}

/// Part or all of a shortfall was put back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Covered {
    #[topic]
    pub from: Address,
    pub amount: i128,
    pub entry: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Closed {
    #[topic]
    pub period: u32,
    pub entries: u64,
    pub journal: BytesN<32>,
}

/// Something that was not a payment was sent back from a derived address to
/// the customer that address names. `token` is whatever contract the caller
/// named and `invoice` whatever number, recorded or not, so `amount` is only
/// what that contract reported and the event says nothing about any
/// recorded invoice.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rescued {
    #[topic]
    pub invoice: u64,
    pub token: Address,
    pub amount: i128,
    pub to: Address,
    pub to_id: Option<u64>,
}
