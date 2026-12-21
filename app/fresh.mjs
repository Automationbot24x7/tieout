// The whole story on testnet, from nothing: new throwaway accounts, new test
// assets, new contracts, every payment route, every refusal, a clawback and
// a close. Writes what happened to evidence/ and rebuilds the status page.
//
//   npm run fresh
import { mkdirSync, writeFileSync } from "node:fs";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import {
  PASSPHRASE, RPC_URL, addr, bytes, call, deploy, eventsOf, explorerTx, i128, json, money, muxed,
  optionU64, rejectedCall, send, server, u32, u64, units, upload, view,
} from "./chain.mjs";
import { invoiceAddress } from "./address.mjs";
import { balances, journalCsv, journalFromEvents, journalHash } from "./journal.mjs";
import { EVIDENCE, EVIDENCE_DIR } from "./evidence.mjs";
import { extendAll } from "./extend.mjs";
import { buildPage, updateReadme } from "./page.mjs";

const KEEP_DAYS = 90;
const steps = [];
const refusals = [];
const checks = [];
const invoices = [];
let section = "";

const say = (line) => console.log(line);
function chapter(title) {
  section = title;
  say(`\n${title}`);
}

/** Runs one transaction of the story and records it. `key` names it for the README. */
async function step(title, run, key = null) {
  const r = await run();
  steps.push({ n: steps.length + 1, key, section, title, tx: r.hash, ledger: r.ledger, fee_stroops: r.fee });
  say(`  ok   ${String(steps.length).padStart(2)}  ${title}\n           ${explorerTx(r.hash)}`);
  return r;
}

/** Attempts something that must be refused and records how it was refused. */
async function refused(title, expected, kp, contract, fn, ...args) {
  const r = await rejectedCall(kp, contract, fn, ...args);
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
chapter("Setting up: ten throwaway accounts, two test currencies, three contracts");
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
  ...["seller", "treasury", "buyerA", "buyerC"].map((n) => send(k[n], Operation.changeTrust({ asset }), classic)),
  send(k.buyerB, [Operation.changeTrust({ asset }), Operation.changeTrust({ asset: euro })], classic),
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
await call(k.issuer, token, "mint", addr(pooled), i128(units(5000)));

say(`  lockbox       ${lockbox}`);
say(`  test dollar   ${token}`);
say(`  pooled payer  ${pooled}`);

const read = (fn, ...args) => view(k.seller, lockbox, fn, ...args);
const balanceOf = (who, of = token) => view(k.seller, of, "balance", addr(who));
const tx = (kp, fn, ...args) => call(kp, lockbox, fn, ...args);
const paid = async (n) => (await read("invoice", u64(n))).status[0] === "Paid";

/** Records an invoice and checks its address against the offline derivation. */
async function invoice(n, amount, customer, customerId = null) {
  const to = customerId === null ? customer : muxed(customer, customerId);
  const r = await step(`Seller records invoice ${n} for ${money(amount)} TUSD`, () =>
    tx(k.seller, "create_invoice", u64(n), i128(amount), addr(to)), "create_invoice");
  const offline = invoiceAddress(PASSPHRASE, lockbox, { invoice: n, amount, customer, customerId });
  check(`invoice ${n} address, computed offline, equals the contract's`, offline === r.value, offline);
  invoices.push({ invoice: n, amount, customer, customer_id: customerId, address: r.value });
  return r.value;
}

// ---- route 1: the pay link -----------------------------------------------------

chapter("Route 1: a signed pay link");
await invoice(1, units(100), pub("buyerA"));
await step("Buyer A pays invoice 1 exactly, in one signed call", () =>
  tx(k.buyerA, "pay", addr(pub("buyerA")), u64(1), i128(units(100)), optionU64(null)), "pay");
check("invoice 1 is Paid", await paid(1));

// ---- route 2: a plain transfer to the invoice's own address ---------------------

chapter("Route 2: a transfer to the invoice's own address, with no call to the lockbox");
const address2 = await invoice(2, units(500), pub("buyerB"));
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
await step("Anyone sweeps: 2050 TUSD of applied cash moves to the treasury", () => tx(k.stranger, "sweep"), "sweep");
check("the treasury holds exactly what was swept", (await balanceOf(pub("treasury"))) === units(2050));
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
const closed = await step("Seller closes period 1", () => tx(k.seller, "close"), "close");
const snapshot = closed.value;
const status = await read("status");
const events = (await eventsOf(lockbox, lockboxDeploy.ledger)).filter((ev) => typeof ev.topics[0] === "string");
const journal = journalFromEvents(events);
const rebuilt = journalHash(journal);
const implied = balances(journal);

chapter("Verifying from the lockbox's own events");
check(`journal hash rebuilt from ${journal.length} events equals the one in the snapshot`,
  rebuilt.equals(Buffer.from(snapshot.journal)), rebuilt.toString("hex"));
check("applied, credits, parked, shortfall and swept implied by the events equal the books",
  implied.applied === status.books.applied && implied.credits === status.books.credits &&
  implied.parked === status.books.parked && implied.shortfall === status.books.shortfall &&
  implied.swept === status.books.swept);
check("token balance equals applied + credits + parked + reserved",
  status.balance === status.books.applied + status.books.credits + status.books.parked + status.books.reserved,
  `${money(status.balance)} TUSD`);
check("the treasury's balance equals everything ever swept", (await balanceOf(pub("treasury"))) === status.books.swept);

for (const inv of invoices) inv.collector = (await read("invoice", u64(inv.invoice))).collector;
const record = JSON.parse(json({
  network: PASSPHRASE,
  created: new Date().toISOString(),
  contracts: {
    lockbox, token, other_token: euroToken, pooled_payer: pooled,
    lockbox_code: lockboxCode.toString("hex"), collector_code: collectorCode.toString("hex"),
    pooled_payer_code: pooledCode.toString("hex"),
  },
  accounts: Object.fromEntries(names.map((n) => [n, pub(n)])),
  deployed_at_ledger: lockboxDeploy.ledger,
  invoices, steps, refused: refusals, checks, snapshot, journal,
  requests: [
    { receipt: receipt3, caller: pub("seller"), request: 1 },
    { receipt: late.value, caller: pub("buyerA"), request: 1 },
  ],
  released: [{ tx: stray.hash, index: 0 }],
}));

chapter(`Paying rent so this lockbox stays readable for ${KEEP_DAYS} days`);
record.lifetime = JSON.parse(json(await extendAll(k.seller, record, KEEP_DAYS)));
for (const t of record.lifetime.transactions) {
  say(`  ok       ${t.entries} ${t.what} extended, ${money(t.fee_stroops)} XLM\n           ${explorerTx(t.tx)}`);
}

mkdirSync(EVIDENCE_DIR, { recursive: true });
writeFileSync(EVIDENCE, JSON.stringify(record, null, 2) + "\n");
writeFileSync(new URL("journal.csv", EVIDENCE_DIR), journalCsv(journal));
// Throwaway testnet keys, kept out of git.
writeFileSync(new URL("testnet.keys.json", EVIDENCE_DIR), json(Object.fromEntries(names.map((n) => [n, k[n].secret()])), 2));
buildPage(record);
updateReadme(record);

const fees = steps.reduce((a, s) => a + BigInt(s.fee_stroops), 0n);
say(`\n${steps.length} transactions, ${refusals.length} refusals, ${checks.length} checks, all as expected.`);
say(`Network fees for the story: ${money(fees)} XLM. Collection that deployed a collector: ${money(collected.fee)} XLM.`);
say("Written: evidence/testnet.json, evidence/journal.csv, docs/index.html, and the testnet section of README.md");
say("Check the result at any time without keys: npm run demo");
