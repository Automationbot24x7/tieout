// The whole story on testnet, from nothing: new throwaway accounts, new test
// assets, new contracts, every payment route, every refusal, credit notes, a
// clawback and a close. Writes what happened to evidence/ and rebuilds what
// is made from that: the front page, docs/TESTNET.md and a line of README.md.
//
//   npm run fresh
import { mkdirSync, writeFileSync } from "node:fs";
import * as S from "@stellar/stellar-sdk";
import { Asset, Contract, Keypair, Operation } from "@stellar/stellar-sdk";
import { createHistory } from "../docs/history.js";
import { balances, journalCsv, journalHash, readJournal } from "../docs/journal.js";
import { createPayIn, GATEWAY_ERRORS } from "../docs/payin.js";
import { invoiceAddress } from "./address.mjs";
import {
  PASSPHRASE, RPC_URL, addr, bytes, call, deploy, explorerTx, i128, invoiceDesk, json, loadWasm, money, muxed, ledgerKey, lifetimeQuote,
  liveUntil, optionU64, rejected, rejectedCall, send, server, termsOf, u32, u64, units, upload, view, walletOf, wasm,
} from "./chain.mjs";
import { EVIDENCE, EVIDENCE_DIR, saveUsage } from "./evidence.mjs";
import { extendRecorded, MOST_DAYS } from "./extend.mjs";
import { usageOf } from "./fees.mjs";
import { writePages } from "./page.mjs";

let gateway = null;
const steps = [];
const refusals = [];
const checks = [];
const invoices = [];
/** The transaction each entry of the journal was made in, which the contract cannot know. */
const madeIn = new Map();
let section = "";

const say = (line) => console.log(line);
function chapter(title) {
  section = title;
  say(`\n${title}`);
}

/** Runs one transaction of the story and records it. `key` names it for the README. */
async function step(title, run, key = null) {
  const r = await run();
  for (const { data } of r.events ?? []) if (data?.entry) madeIn.set(data.entry, r.hash);
  steps.push({ n: steps.length + 1, key, section, title, tx: r.hash, ledger: r.ledger, fee_stroops: r.fee });
  say(`  ok   ${String(steps.length).padStart(2)}  ${title}\n           ${explorerTx(r.hash)}`);
  return r;
}

/** Attempts something that must be refused and records how it was refused. */
async function refused(title, expected, kp, contract, fn, ...args) {
  // Error numbers belong to a contract: the gateway's are not the lockbox's.
  const r = contract === gateway
    ? { by: "gateway", ...await rejected(kp, new Contract(contract).call(fn, ...args), GATEWAY_ERRORS) }
    : await rejectedCall(kp, contract, fn, ...args);
  if (expected && r.error !== expected) throw new Error(`"${title}" should fail with ${expected}, got ${r.error}`);
  refusals.push({ section, title, call: fn, ...r });
  say(`  no       ${title}\n           refused: ${r.error} (${r.how})${r.hash ? `\n           ${explorerTx(r.hash)}` : ""}`);
}

function check(title, pass, detail = "") {
  checks.push({ section, title, pass, detail });
  say(`  ${pass ? "same" : "DIFF"}     ${title}${detail ? `: ${detail}` : ""}`);
  if (!pass) throw new Error(`check failed: ${title}`);
}

// ---- cast ----------------------------------------------------------------------

const names = ["seller", "treasury", "maker", "checker", "issuer", "buyerA", "buyerB", "buyerC", "poolOwner", "stranger"];
const k = Object.fromEntries(names.map((n) => [n, Keypair.random()]));
const pub = (n) => k[n].publicKey();

say(`TieOut on testnet (${RPC_URL})`);
chapter("Setting up: ten throwaway accounts, two test currencies, four contracts");
await Promise.all(names.map((n) => server.requestAirdrop(pub(n))));

// A test dollar whose issuer can claw back, like a regulated stablecoin, and
// a test euro to play the wrong currency.
const asset = new Asset("TUSD", pub("issuer"));
const euro = new Asset("TEUR", pub("issuer"));
const token = asset.contractId(PASSPHRASE);
const euroToken = euro.contractId(PASSPHRASE);
const classic = { classic: true };
await send(k.issuer, Operation.setOptions({ setFlags: 2 | 8 }), classic); // revocable + clawback
await send(k.issuer, Operation.createStellarAssetContract({ asset }));
await send(k.issuer, Operation.createStellarAssetContract({ asset: euro }));
await Promise.all([
  ...["seller", "buyerA", "buyerC"].map((n) => send(k[n], Operation.changeTrust({ asset }), classic)),
  ...["treasury", "buyerB"].map((n) => send(k[n], [Operation.changeTrust({ asset }), Operation.changeTrust({ asset: euro })], classic)),
]);
await send(k.issuer, [
  ...["seller", "buyerA", "buyerB", "buyerC"].map((n) => Operation.payment({ destination: pub(n), asset, amount: "10000" })),
  Operation.payment({ destination: pub("buyerB"), asset: euro, amount: "100" }),
], classic);

const collectorCode = await upload(k.seller, "collector");
const lockboxCode = await upload(k.seller, "tieout");
const pooledCode = await upload(k.poolOwner, "pooled_payer");
const lockboxDeploy = await deploy(k.seller, lockboxCode, [
  addr(pub("seller")), addr(pub("treasury")), addr(token), addr(pub("maker")), addr(pub("checker")), bytes(collectorCode),
]);
const lockbox = lockboxDeploy.address;
const pooled = (await deploy(k.poolOwner, pooledCode, [addr(pub("poolOwner"))])).address;
const gatewayCode = await upload(k.stranger, "gateway");
gateway = (await deploy(k.stranger, gatewayCode)).address;
await call(k.issuer, token, "mint", addr(pooled), i128(units(5000)));

say(`  lockbox       ${lockbox}`);
say(`  test dollar   ${token}`);
say(`  pooled payer  ${pooled}`);
say(`  gateway       ${gateway}`);

const read = (fn, ...args) => view(k.seller, lockbox, fn, ...args);
const balanceOf = (who, of = token) => view(k.seller, of, "balance", addr(who));
const tx = (kp, fn, ...args) => call(kp, lockbox, fn, ...args);
const paid = async (n) => (await read("invoice", u64(n))).status[0] === "Paid";

/** Checks a new invoice's address against the offline derivation, and keeps it for the record. */
function recorded(n, amount, customer, customerId, address) {
  const offline = invoiceAddress(PASSPHRASE, lockbox, { invoice: n, amount, customer, customerId });
  check(`invoice ${n} address, computed offline, equals the contract's`, offline === address, offline);
  invoices.push({ invoice: n, amount, customer, customer_id: customerId, address });
  return address;
}

/** Records one invoice. */
async function invoice(n, amount, customer, customerId = null) {
  const to = customerId === null ? customer : muxed(customer, customerId);
  const r = await step(`Seller records invoice ${n} for ${money(amount)} TUSD`, () =>
    tx(k.seller, "create_invoice", u64(n), i128(amount), addr(to)), "create_invoice");
  return recorded(n, amount, customer, customerId, r.value);
}

const birth = await createHistory(S, { passphrase: PASSPHRASE }).creationOf(lockbox, { hint: lockboxDeploy.hash });
check("the transaction that created the lockbox names the published code, so it has never run any other",
  birth?.code === lockboxCode.toString("hex"), explorerTx(lockboxDeploy.hash));

// ---- several invoices at once ----------------------------------------------------

chapter("The seller records two invoices with one signature, all of the list or none of it");
const list = (...rows) => S.xdr.ScVal.scvVec(rows.map(([n, amount, customer]) => termsOf(n, amount, customer)));
const both = await step("Seller records invoice 1 for 100 TUSD and invoice 2 for 500 TUSD, in one call", () =>
  tx(k.seller, "create_many", list([1, units(100), pub("buyerA")], [2, units(500), pub("buyerB")])), "create_many");
recorded(1, units(100), pub("buyerA"), null, both.value[0]);
const address2 = recorded(2, units(500), pub("buyerB"), null, both.value[1]);
await refused("Seller sends a list with a new invoice 8 and a second invoice 1", "InvoiceExists",
  k.seller, lockbox, "create_many", list([8, units(20), pub("buyerA")], [1, units(20), pub("buyerA")]));
await refused("Anyone collects invoice 8: refusing the list recorded none of it", "InvoiceNotFound",
  k.stranger, lockbox, "collect", u64(8));

// ---- route 1: the pay link -----------------------------------------------------

chapter("Route 1: a signed pay link");
await step("Buyer A pays invoice 1 exactly, in one signed call", () =>
  tx(k.buyerA, "pay", addr(pub("buyerA")), u64(1), i128(units(100)), optionU64(null)), "pay");
check("invoice 1 is Paid", await paid(1));

// ---- route 2: a plain transfer to the invoice's own address ---------------------

chapter("Route 2: a transfer to the invoice's own address, with no call to the lockbox");
await step("Buyer B sends 500 TUSD to the invoice address. Nothing is deployed there", () =>
  call(k.buyerB, token, "transfer", addr(pub("buyerB")), addr(address2), i128(units(500))), "transfer");
check("500 TUSD waits at the address; the books have not moved",
  (await read("uncollected", u64(2))) === units(500) && (await read("status")).books.applied === units(100));
await refused("A stranger collects invoice 1, whose address is empty", "NothingToCollect",
  k.stranger, lockbox, "collect", u64(1));
const collected = await step("A stranger collects invoice 2. No signature from seller or buyer", () =>
  tx(k.stranger, "collect", u64(2)), "collect_first");
check("invoice 2 is Paid from the transfer alone", await paid(2));
await refused("A stranger calls the collector directly to divert the money", null,
  k.stranger, address2, "sweep", addr(token));

chapter("The wrong currency lands on an invoice address");
const address5 = await invoice(5, units(300), pub("buyerB"));
await step("Buyer B sends 75 TEUR, the wrong currency, to invoice 5's address", () =>
  call(k.buyerB, euroToken, "transfer", addr(pub("buyerB")), addr(address5), i128(units(75))));
// `rescue(invoice, amount, customer, token)` sends back whatever sits at the
// address those terms derive, to that customer. A different customer is a
// different address, with nothing at it.
await refused("Seller tries to send the euros to the seller's own address", "NothingToCollect",
  k.seller, lockbox, "rescue", u64(5), i128(units(300)), addr(pub("seller")), addr(euroToken));
await refused("Someone uses the same door to take the lockbox's own currency", "WrongToken",
  k.stranger, lockbox, "rescue", u64(5), i128(units(300)), addr(pub("buyerB")), addr(token));
await step("A stranger sends the 75 TEUR back to Buyer B, the customer that address commits to", () =>
  tx(k.stranger, "rescue", u64(5), i128(units(300)), addr(pub("buyerB")), addr(euroToken)), "rescue");
check("Buyer B holds all 100 TEUR again", (await balanceOf(pub("buyerB"), euroToken)) === units(100));
// An invoice's address says whose the money is. The lockbox's own does not.
await step("Buyer B sends 25 TEUR to the lockbox itself", () =>
  call(k.buyerB, euroToken, "transfer", addr(pub("buyerB")), addr(lockbox), i128(units(25))));
await refused("Someone asks for the lockbox's own currency to be sent on that way", "WrongToken", k.stranger, lockbox, "sweep_other", addr(token));
await step("A stranger has the lockbox send the euros to the treasury, whose owner can return them", () =>
  tx(k.stranger, "sweep_other", addr(euroToken)), "sweep_other");
check("the treasury holds the 25 TEUR", (await balanceOf(pub("treasury"), euroToken)) === units(25));

chapter("Money sent to an address for an invoice the seller never recorded");
const heldB = await balanceOf(pub("buyerB"));
const booksBefore = json((await read("status")).books);
const unrecorded = { invoice: 6, amount: units(40), customer: pub("buyerB") };
const address6 = invoiceAddress(PASSPHRASE, lockbox, unrecorded);
await step("Buyer B works out an address for invoice 6, which does not exist, and sends 40 TUSD to it", () =>
  call(k.buyerB, token, "transfer", addr(pub("buyerB")), addr(address6), i128(units(40))));
await refused("Anyone collects invoice 6", "InvoiceNotFound", k.stranger, lockbox, "collect", u64(6));
await refused("A stranger sends that money to the stranger's own address", "NothingToCollect",
  k.stranger, lockbox, "rescue", u64(6), i128(units(40)), addr(pub("stranger")), addr(token));
await step("A stranger sends the 40 TUSD back to Buyer B, the customer that address was derived for", () =>
  tx(k.stranger, "rescue", u64(6), i128(units(40)), addr(pub("buyerB")), addr(token)), "rescue_unrecorded");
check("Buyer B holds the 40 TUSD again, and the lockbox's books never moved",
  (await balanceOf(pub("buyerB"))) === heldB && json((await read("status")).books) === booksBefore);

chapter("Two part payments to one address");
await step("Buyer B sends 120 TUSD of the 300 due on invoice 5", () =>
  call(k.buyerB, token, "transfer", addr(pub("buyerB")), addr(address5), i128(units(120))));
await step("Anyone collects: invoice 5 is part paid", () => tx(k.stranger, "collect", u64(5)));
await step("Buyer B sends the other 180 TUSD to the same address", () =>
  call(k.buyerB, token, "transfer", addr(pub("buyerB")), addr(address5), i128(units(180))));
await step("Collected again through the collector already there", () => tx(k.stranger, "collect", u64(5)), "collect_again");
check("invoice 5 is Paid after two transfers", await paid(5));

// ---- after an invoice was sent ---------------------------------------------------

chapter("The seller takes something off invoices that were sent already");
const address8 = await invoice(8, units(90), pub("buyerA"));
await step("Seller writes a credit note for 15 TUSD on invoice 8, which nobody has paid", () =>
  tx(k.seller, "credit_note", u64(8), i128(units(15)), i128(0)), "credit_note");
await refused("Seller writes one for 60 TUSD on invoice 5, which is paid, without allowing for having to pay it back", "LimitExceeded",
  k.seller, lockbox, "credit_note", u64(5), i128(units(60)), i128(0));
await refused("A stranger writes one", null, k.stranger, lockbox, "credit_note", u64(5), i128(units(60)), i128(units(60)));
const [sellerHad, appliedBefore] = [await balanceOf(pub("seller")), (await read("status")).books.applied];
await step("Seller writes it again and pays for it: 60 TUSD come out of the seller's own wallet", () =>
  tx(k.seller, "credit_note", u64(5), i128(units(60)), i128(units(60))), "credit_note_paid");
const after5 = (await read("status")).books;
check("the seller has 60 TUSD less, Buyer B is owed 60, and none of what invoices were paid has moved",
  sellerHad - (await balanceOf(pub("seller"))) === units(60) && after5.credits === units(60) && after5.applied === appliedBefore);
await step("Buyer B takes the 60 TUSD back, without the seller", () =>
  tx(k.buyerB, "refund", addr(pub("buyerB")), u64(after5.receipts), u64(1), i128(units(60)), addr(pub("buyerB"))));

chapter("The seller cancels an invoice that has just been paid");
await step("Buyer A sends 75 TUSD to invoice 8's address: its 90, less the credit note", () =>
  call(k.buyerA, token, "transfer", addr(pub("buyerA")), addr(address8), i128(units(75))));
await refused("Seller cancels invoice 8: the lockbox looks at its address first, and finds it paid", "InvoiceNotOpen",
  k.seller, lockbox, "cancel_invoice", u64(8));
await step("A stranger collects invoice 8", () => tx(k.stranger, "collect", u64(8)));
check("invoice 8 is Paid, with 75 TUSD", (await paid(8)) && (await read("invoice", u64(8))).paid === units(75));
await invoice(9, units(20), pub("buyerB"));
await step("Seller cancels invoice 9, for which nothing has come", () => tx(k.seller, "cancel_invoice", u64(9)), "cancel");

// ---- route 3: an ordinary payment to an account locked to the invoice -----------

chapter("Route 3: an ordinary payment, the kind an exchange sends, to an account locked to the invoice");
// The modules the invoice page loads, run here with the seller's key as the wallet.
const desk = invoiceDesk();
const payin = createPayIn(S, desk, { gateway, loadWasm });
const address7 = await invoice(7, units(150), pub("buyerA"));
const invoice7 = await desk.load(lockbox, 7);
const made = await payin.create(walletOf(k.seller), invoice7);
await step("Seller creates an ordinary account for invoice 7 and switches its key off, in one transaction",
  async () => made.lock, "payin_lock");
await step("The account's route to invoice 7's address is opened by the one transaction it authorised in advance",
  async () => made.open, "payin_open");
say(`           pay-in account ${made.account}`);
const payinChecks = await payin.check(made.account, invoice7);
check("everything a payer can check about that account holds: no signer, one route, published gateway code, clean history, time left",
  payinChecks.length === 5 && payinChecks.every((c) => c.pass === true), made.account);
await refused("A stranger opens the account's route a second time, to the stranger's own address", "RouteExists",
  k.stranger, gateway, "open", addr(made.account), addr(token), addr(pub("stranger")), u32(made.expires));
await refused("Anyone forwards before any money has arrived", "NothingToForward",
  k.stranger, gateway, "forward", addr(made.account));
const booksBefore7 = json((await read("status")).books);
await step("Buyer A pays 150 TUSD with one classic payment to that account, as an exchange withdrawal would", () =>
  send(k.buyerA, Operation.payment({ destination: made.account, asset, amount: "150" }), classic), "classic_payment");
check("150 TUSD waits in the account; the lockbox's books have not moved",
  (await payin.read(made.account, invoice7)).held === units(150) && json((await read("status")).books) === booksBefore7);
await step("A stranger forwards: the gateway moves the 150 TUSD to invoice 7's address, the only place it can", () =>
  call(k.stranger, gateway, "forward", addr(made.account)), "forward");
check("the 150 TUSD is now at invoice 7's address", (await balanceOf(address7)) === units(150));
await step("A stranger collects invoice 7", () => tx(k.stranger, "collect", u64(7)), "collect_payin");
check("invoice 7 is Paid by a payment that called no contract", await paid(7));
const after7 = await payin.read(made.account, invoice7);
check("the account is empty again, and still nothing can sign for it", after7.held === 0n && after7.locked);

// ---- a pooled payer, an overpayment and a refund to the right sub-account --------

chapter("A pooled payer overpays, and the refund finds its customer");
const alice = 9007199254740993n; // 2^53 + 1: a JavaScript number cannot hold it
await invoice(3, units(900), pooled, alice);
const overpaid = await step("The pooled contract pays 950 TUSD for its customer, 50 too much", () =>
  call(k.poolOwner, pooled, "pay_for", addr(lockbox), addr(token), u64(3), i128(units(950)), u64(alice)), "pooled_pay");
const receipt3 = overpaid.value;
check("50 TUSD is recorded as credit owed to that customer",
  (await read("receipt", u64(receipt3))).credit === units(50));

const refundArgs = (request, amount, to) => [addr(pub("seller")), u64(receipt3), u64(request), i128(amount), addr(to)];
await refused("Seller refunds the credit to a different address", "WrongRecipient",
  k.seller, lockbox, "refund", ...refundArgs(1, units(50), pub("stranger")));
await refused("Seller refunds to the pooled contract but drops the customer number", "WrongRecipient",
  k.seller, lockbox, "refund", ...refundArgs(1, units(50), pooled));
await refused("A stranger triggers the refund", "NotAuthorized",
  k.stranger, lockbox, "refund", addr(pub("stranger")), u64(receipt3), u64(1), i128(units(50)), addr(muxed(pooled, alice)));
const refund = await step("Seller refunds the credit to the pooled contract's address for that customer", () =>
  tx(k.seller, "refund", ...refundArgs(1, units(60), muxed(pooled, alice))), "refund");
check("asked for 60 TUSD, the lockbox sent the 50 that was owed", refund.value === units(50));
const refundTransfer = refund.events.find((ev) => ev.topics[0] === "transfer");
check("the token's own transfer event carries the full customer number",
  String(refundTransfer?.data?.to_muxed_id) === alice.toString(), String(refundTransfer?.data?.to_muxed_id));
await refused("The same refund request is sent again", "RequestUsed",
  k.seller, lockbox, "refund", ...refundArgs(1, units(1), muxed(pooled, alice)));

// ---- money nobody can attribute, and two keys to release it ----------------------

chapter("Money sent to the lockbox itself is parked until two people agree");
await invoice(4, units(250), pub("buyerC"));
const stray = await step("Buyer C sends 250 TUSD straight to the lockbox instead of the invoice address", () =>
  call(k.buyerC, token, "transfer", addr(pub("buyerC")), addr(muxed(lockbox, 4)), i128(units(250))), "stray");
check("the lockbox sees 250 TUSD it cannot explain", (await read("status")).unbooked === units(250));
const evidence = bytes(Buffer.from(stray.hash, "hex"));
await refused("Maker proposes releasing more than is parked", "ExceedsParked",
  k.maker, lockbox, "propose", evidence, u32(0), u64(4), i128(units(251)));
await step("Maker proposes: that transfer pays invoice 4", () =>
  tx(k.maker, "propose", evidence, u32(0), u64(4), i128(units(250))), "propose");
const approval = [evidence, u32(0), u64(4), i128(units(250))];
await refused("Maker approves the maker's own proposal", null, k.maker, lockbox, "approve", ...approval);
await refused("Checker approves, naming a different amount from the one proposed", "ProposalChanged",
  k.checker, lockbox, "approve", evidence, u32(0), u64(4), i128(units(249)));
await refused("Seller closes the period while a proposal is pending", "ProposalsPending", k.seller, lockbox, "close");
await step("Checker, a different key, approves exactly that proposal", () => tx(k.checker, "approve", ...approval), "approve");
check("invoice 4 is Paid", await paid(4));
await refused("Maker cites the same transfer a second time", "EvidenceUsed",
  k.maker, lockbox, "propose", evidence, u32(0), u64(4), i128(units(1)));
await step("Someone sends one ten-millionth of a dollar to the lockbox to disturb it", () =>
  call(k.buyerC, token, "transfer", addr(pub("buyerC")), addr(lockbox), i128(1)));

// ---- money out -------------------------------------------------------------------

chapter("Applied cash goes to the treasury, and only there");
await step("Anyone sweeps: 2275 TUSD of applied cash moves to the treasury", () => tx(k.stranger, "sweep"), "sweep");
check("the treasury holds exactly what was swept", (await balanceOf(pub("treasury"))) === units(2275));
check("the dust is parked, not swept", (await read("status")).books.parked === 1n);

// ---- the issuer claws money back -------------------------------------------------

chapter("The issuer claws back part of a customer's credit");
const late = await step("Buyer A pays 10 TUSD against invoice 1, already paid: all of it is credit", () =>
  tx(k.buyerA, "pay", addr(pub("buyerA")), u64(1), i128(units(10)), optionU64(null)));
await step("The issuer claws 4 TUSD back out of the lockbox", () =>
  call(k.issuer, token, "clawback", addr(lockbox), i128(units(4))), "clawback");
check("the lockbox reports a shortfall of 4 TUSD", (await read("status")).shortfall === units(4));
// Request number 1 again: request numbers belong to a receipt and a caller.
const ownRefund = [addr(pub("buyerA")), u64(late.value), u64(1), i128(units(10)), addr(pub("buyerA"))];
await refused("Refund during the shortfall", "Shortfall", k.buyerA, lockbox, "refund", ...ownRefund);
await refused("Sweep during the shortfall", "Shortfall", k.stranger, lockbox, "sweep");
await refused("Close during the shortfall", "Shortfall", k.seller, lockbox, "close");
const cover = await step("The seller covers the loss from its own funds; the loss and its cure are both in the journal", () =>
  tx(k.seller, "cover", addr(pub("seller")), i128(units(5))), "cover");
check("signed for 5 TUSD, the lockbox kept the 4 that were missing and sent 1 straight back", cover.value === units(4));
check("the shortfall is gone", (await read("status")).shortfall === 0n);
await step("Buyer A pulls the 10 TUSD credit back without the seller", () => tx(k.buyerA, "refund", ...ownRefund));

// ---- close and verify ------------------------------------------------------------

chapter("The seller closes the period; the contract certifies its own books");
const upset = () => step("Before that is sent, someone sends the lockbox another ten-millionth of a dollar, to make it fail", () =>
  call(k.buyerC, token, "transfer", addr(pub("buyerC")), addr(lockbox), i128(1)));
const closed = await step("It goes through all the same: period 1 is closed, and the speck is booked as parked", () => {
  say("  ..       Seller signs the close of period 1");
  return send(k.seller, new Contract(lockbox).call("close"), { between: upset });
}, "close");
const snapshot = closed.value;
check("both specks of dust are in what the contract certified, as parked money", snapshot.parked === 2n);
const status = await read("status");

chapter("Reading the lockbox back, from nothing but its own records");
const { books, entries } = await readJournal(S, server, lockbox);
const journal = entries.map((e) => ({ ...e, ...(madeIn.has(e.entry) ? { tx: madeIn.get(e.entry) } : {}) }));
const rebuilt = await journalHash(journal);
const implied = balances(journal);
check(`the ${journal.length} entries of its journal hash to the value in the snapshot`,
  rebuilt === Buffer.from(snapshot.journal).toString("hex"), rebuilt);
check("applied, credits, parked, shortfall, swept and given back, as those entries have them, equal the books",
  ["applied", "credits", "parked", "shortfall", "swept", "given_back"].every((n) => implied[n] === books[n] && implied[n] === status.books[n]));
check("its list of invoices is the invoices of this run, in order", String(await read("invoices", u32(0))) === String(invoices.map((i) => i.invoice)));
check("token balance equals applied + credits + parked + reserved",
  status.balance === status.books.applied + status.books.credits + status.books.parked + status.books.reserved,
  `${money(status.balance)} TUSD`);
check("the treasury's balance equals everything ever swept", (await balanceOf(pub("treasury"))) === status.books.swept);

// ---- what it costs to keep -------------------------------------------------------

chapter("What it costs to keep all this for a day");
const code = (hash) => ledgerKey.code(hash.toString("hex"));
const rent = [];
for (const [what, key, bytes] of [
  ["The lockbox's code, once for all lockboxes", code(lockboxCode), wasm("tieout").length],
  ["The gateway's code, once for all pay-in accounts", code(gatewayCode), wasm("gateway").length],
  ["The collector's code, once for all invoices", code(collectorCode), wasm("collector").length],
  ["A lockbox: its books, and the journal page being filled", ledgerKey.instance(lockbox)],
  ["An invoice", ledgerKey.record(lockbox, "Invoice", u64(1))],
  ["A receipt", ledgerKey.record(lockbox, "Receipt", u64(1))],
  ["The collector at an invoice's address", ledgerKey.instance(address2)],
]) {
  // Whatever it has been paid for already, what four more days would cost, by four.
  const left = (await liveUntil([key]))[0] - (await server.getLatestLedger()).sequence;
  const [five, one] = await Promise.all([5, 1].map((days) => lifetimeQuote(pub("stranger"), [key], Math.max(left, 0) + days * 17_280)));
  rent.push({ what, ...(bytes ? { bytes } : {}), stroops_a_day: (five - one) / 4n });
  say(`  ..       ${what}: ${money(rent.at(-1).stroops_a_day)} XLM`);
}

for (const inv of invoices) inv.collector = (await read("invoice", u64(inv.invoice))).collector;
const record = JSON.parse(json({
  network: PASSPHRASE,
  created: new Date().toISOString(),
  contracts: {
    lockbox, lockbox_tx: lockboxDeploy.hash, token, other_token: euroToken, pooled_payer: pooled,
    lockbox_code: lockboxCode.toString("hex"), collector_code: collectorCode.toString("hex"),
    pooled_payer_code: pooledCode.toString("hex"),
    gateway, gateway_code: gatewayCode.toString("hex"),
  },
  payin: { invoice: 7, account: made.account, expires: made.expires, days: 90 },
  rent,
  accounts: Object.fromEntries(names.map((n) => [n, pub(n)])),
  deployed_at_ledger: lockboxDeploy.ledger,
  invoices, steps, refused: refusals, checks, snapshot, journal,
}));

chapter(`Paying rent so that all of it is there for ${MOST_DAYS} days`);
record.lifetime = JSON.parse(json(await extendRecorded(k.seller, record, MOST_DAYS)));
for (const t of record.lifetime.transactions) {
  say(`  ok       ${t.entries} ${t.what} extended, ${money(t.fee_stroops)} XLM\n           ${explorerTx(t.tx)}`);
}

mkdirSync(EVIDENCE_DIR, { recursive: true });
writeFileSync(EVIDENCE, JSON.stringify(record, null, 2) + "\n");
saveUsage(await usageOf(server, steps));
writeFileSync(new URL("journal.csv", EVIDENCE_DIR), journalCsv(journal));
// Throwaway testnet keys, kept out of git.
writeFileSync(new URL("testnet.keys.json", EVIDENCE_DIR), json(Object.fromEntries(names.map((n) => [n, k[n].secret()])), 2));
writePages(record);

const fees = steps.reduce((a, s) => a + BigInt(s.fee_stroops), 0n);
say(`\n${steps.length} transactions, ${refusals.length} refusals, ${checks.length} checks, all as expected.`);
say(`Network fees for the story: ${money(fees)} XLM. Collection that deployed a collector: ${money(collected.fee)} XLM.`);
say("Written: evidence/testnet.json, evidence/usage.json, evidence/journal.csv, docs/index.html, docs/TESTNET.md, and the testnet line of README.md");
say("Check the result at any time without keys: npm run demo");
