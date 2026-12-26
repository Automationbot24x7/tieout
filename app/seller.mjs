// A seller's month, run through the module the seller's desk page loads
// (docs/desk.js), on testnet and with assertions: a lockbox opened for a new
// currency, twenty invoices recorded from a pasted list with one signature,
// payments of every kind, refunds and credit notes, money nobody could place,
// a clawback, and a close. A few minutes, no keys needed: every account is new.
//
//   npm run seller
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as S from "@stellar/stellar-sdk";
import { MAX_RECORDS, createSellerDesk, creditNote, worthCollecting } from "../docs/desk.js";
import { explain, withNumber } from "../docs/invoice.js";
import { balances, journalCsv } from "../docs/journal.js";
import { parseInvoices, statement, statementCsv } from "../docs/sheet.js";
import { ledgerKeys, readEntries } from "../docs/ledger.js";
import { createPayIn } from "../docs/payin.js";
import { fromUnits, toUnits } from "../docs/base.js";
import {
  addr, call, explorerContract, explorerTx, funded, gatewayOnNetwork, i128, invoiceDesk, loadWasm, muxed, send, walletOf,
} from "./chain.mjs";
import { loadEvidence } from "./evidence.mjs";

const started = Date.now();
const say = (mark, text, link) => console.log(`  ${mark.padEnd(7)} ${text}${link ? `\n          ${link}` : ""}`);
const same = (title, actual, expected) => {
  assert.equal(String(actual), String(expected), title);
  say("same", title);
};
const classic = { classic: true };

/** What the page would have asked the seller about first, because of what it costs in network fees. */
const asked = [];
const desk = invoiceDesk(async (most) => Boolean(asked.push(`${fromUnits(most)} XLM`)));
/** Signs what the desk prepared and sends it, as the page does with a wallet. */
async function act(kp, what, prepared) {
  const sent = await desk.submit(await walletOf(kp).sign(await prepared));
  say("ok", typeof what === "function" ? what(sent.value) : what, explorerTx(sent.hash));
  return sent;
}
/** The same, for what takes more than one transaction and says itself what each of them did. */
const acting = (kp) => ({ payin, act: (what, prepared) => act(kp, what, prepared) });
/** Has the desk prepare something it must not. Returns what it said. */
const refusal = (prepared) => prepared.then(() => "prepared", (err) => explain(err, { token: currency?.contract, gateway }));
/** Checks that it was refused, and for this reason. */
async function refused(title, prepared, reason) {
  const said = await refusal(prepared);
  same(title, reason.test(said) ? "refused" : said, "refused");
}

console.log("A seller's desk on testnet: one lockbox from opening to close\n");
const [issuer, seller, checker, treasury, buyerA, buyerB, passerby, exchange] = await funded(8);
const pub = (kp) => kp.publicKey();
const gateway = await gatewayOnNetwork(passerby, loadEvidence().contracts);
const office = createSellerDesk(S, desk, { gateway });
const payin = createPayIn(S, desk, { gateway, loadWasm });

// ---- opening ----------------------------------------------------------------------

// A dollar whose issuer can take it back, like the regulated ones.
await send(issuer, S.Operation.setOptions({ setFlags: 2 | 8 }), classic);
const asset = new S.Asset("TUSD", pub(issuer));
let currency = await office.currency(`TUSD:${pub(issuer)}`);
same("the desk reads the currency's rules: its issuer can take it back, and it has no contract yet",
  `${currency.rules.canTakeBack} ${currency.rules.approvesHolders} ${currency.deployed}`, "true false false");
same("it says the treasury could not receive that currency, before a lockbox is tied to it for good",
  await office.cannotReceive(pub(treasury), currency), "has no trustline for TUSD");
await Promise.all([
  act(treasury, "the treasury adds a trustline for it", office.trust(pub(treasury), currency)),
  act(seller, "the currency's contract is put on the network", office.addCurrency(pub(seller), currency)),
  ...[buyerA, buyerB].map((kp) => send(kp, S.Operation.changeTrust({ asset }), classic)),
  // How an exchange says that an address is shared by all of its customers (SEP-29).
  send(exchange, S.Operation.manageData({ name: "config.memo_required", value: "1" }), classic),
]);
await office.trust(pub(seller), currency).then((xdr) => walletOf(seller).sign(xdr)).then(desk.submit);
await send(issuer, [buyerA, buyerB, seller].map((kp) => S.Operation.payment({ destination: pub(kp), asset, amount: "5000" })), classic);
currency = await office.currency(`TUSD:${pub(issuer)}`);
same("now it can", `${currency.deployed} ${await office.cannotReceive(pub(treasury), currency)}`, "true null");
for (const name of await office.missingCode()) await act(seller, `the ${name} code is uploaded`, office.upload(pub(seller), name));

await refused("a lockbox whose maker and checker are one account is refused before it is deployed",
  office.open(pub(seller), { treasury: pub(treasury), currency, checker: pub(seller) }), /two different accounts/);
const opening = await office.open(pub(seller), { treasury: pub(treasury), currency, checker: pub(checker) });
// Whoever comes first after a while pays for keeping the contract's code, and is asked. Later calls find that done.
const [code] = await readEntries(desk.server, [ledgerKeys(S).code(createHash("sha256").update(await loadWasm("tieout")).digest("hex"))]);
if (code.liveUntilLedgerSeq - (await desk.server.getLatestLedger()).sequence < 120 * 17_280) asked.length = 0;
const opened = await act(seller, "the seller opens a lockbox for it", opening.xdr);
const lockbox = opened.value;
say("", `lockbox ${lockbox}`, explorerContract(lockbox));
same("at the address the desk had worked out", lockbox, opening.lockbox);

/** A browser's memory, where the desk keeps the seller's notes, and what the network forgets after a week. */
const memory = () => {
  const kept = new Map();
  return { get: (k, fallback) => (kept.has(k) ? JSON.parse(kept.get(k)) : fallback), set: (k, v) => kept.set(k, JSON.stringify(v)) };
};
const store = memory();
const box = office.follow(lockbox, { store });
const { checks, made } = await box.verify();
same("its code is the published code, and the transaction that created it says it always was",
  `${checks.map((c) => c.pass)} ${made}`, `true,true ${opened.hash}`);

// ---- twenty invoices out of an accounting program, one signature ------------------------------

console.log("\nTwenty invoices from the list an accounting program exports\n");
const amounts = ["1,250.00", "300.00", "400.00", "250.00", "150.00"], called = (i) => (i % 2 ? "Baltic Timber" : "Northwind Studio");
const line = (name, id, reference, total, due, status) => `${name},${id},${reference},2026-11-30,2026-12-30,"${total}","${due}",USD,${status}`;
const pasted = ["ContactName,InvoiceNumber,Reference,InvoiceDate,DueDate,Total,InvoiceAmountDue,Currency,Status",
  line("Baltic Timber", "INV-0100", "", "90.00", "0.00", "Paid"), line("Baltic Timber", "INV-0101", "", "75.00", "75.00", "Draft"),
  ...Array.from({ length: 20 }, (_, i) => line(called(i), `INV-${String(i + 1).padStart(4, "0")}`, i === 0 ? "October retainer" : "", amounts[i] ?? "10.00", amounts[i] ?? "10.00", "Awaiting Payment"))].join("\n");
const unnamed = parseInvoices(S, pasted);
same("the list is read by its headings, and asks once for the address of each customer it names",
  `${unnamed.rows.length} ${unnamed.strangers.map((s) => `${s.name}: ${s.rows.length}`).join(", ")}`, "0 Northwind Studio: 10, Baltic Timber: 10");
box.keep([{ who: called(0), customer: pub(buyerA) }, { who: called(1), customer: pub(buyerB) }]);
const names = (await box.read()).names, { rows, settled, problems } = parseInvoices(S, pasted, { names, symbol: "TUSD" });
same("given those, there are twenty to record; one that is paid and one that is a draft are passed over", `${rows.length} ${settled} ${problems.length} ${rows.length === MAX_RECORDS}`, "20 2 0 true");
await act(seller, "the seller records all twenty in one transaction", box.record(pub(seller), rows));
const { rows: [odd] } = parseInvoices(S, `INV-2026-0042, 75, ${pub(buyerA)}`);
await act(seller, "and one numbered out of turn, on its own", box.record(pub(seller), [odd]));
let now = await box.read();
same("the desk lists twenty-one, all open, each at the address its terms imply",
  `${now.invoices.length} ${now.invoices.every((i) => i.state === "Open")} ${(await desk.load(lockbox, 1)).address === now.invoices[0].address}`, "21 true true");
same("with what the seller calls it, whom it is for, and the note", [0, 1, 20].map((i) => now.invoices[i]).map((i) => [i.label, i.who, i.note].filter(Boolean).join(" ")).join(", "),
  "INV-0001 Northwind Studio October retainer, INV-0002 Baltic Timber, INV-2026-0042 Northwind Studio");
const grown = parseInvoices(S, `${pasted}\n${line(called(1), "INV-0021", "", "80.00", "80.00", "Awaiting Payment")}`, { recorded: now.invoices, names });
same("the same list, exported again with one row more, has one new invoice in it", `${grown.rows.map((r) => r.number)} ${grown.already.length} ${grown.problems.length}`, "21 20 0");
await refused("a list with a number that is already recorded is turned away whole",
  box.record(pub(seller), [{ ...rows[0], number: 99n }, rows[0]]), /already recorded/);
const shared = { ...rows[0], number: 99n, customer: pub(exchange) };
await refused("an invoice whose refunds would go to an address that an exchange's customers share is refused before it is recorded",
  box.record(pub(seller), [shared]), /asks for a memo with every payment/);
same("with the customer's number in the address, a refund says itself whose it is, and that is taken",
  await refusal(box.record(pub(seller), [{ ...shared, customer: withNumber(S, shared.customer, 7n) }])), "prepared");
same("a passer-by cannot record an invoice: the desk says who can",
  await refusal(box.record(pub(passerby), [{ ...rows[0], number: 99n }])), `Only ${pub(seller)} can do this, and that is not the connected wallet.`);

// ---- payments -----------------------------------------------------------------------

console.log("\nPayments of every kind\n");
const at = (n) => now.invoices.find((i) => i.number === BigInt(n));
const pay = (kp, n, amount) => desk.load(lockbox, n).then((inv) => desk.payment(pub(kp), inv, toUnits(amount)));
const xlm = await office.currency("XLM");
await Promise.all([
  (async () => {
    await act(buyerA, "a buyer pays invoice 1 exactly, by a transfer to its address", pay(buyerA, 1, "1250"));
    await act(buyerA, "and invoice 3 in part", pay(buyerA, 3, "100"));
    await act(buyerA, "and invoice 7, for 10, with 15", pay(buyerA, 7, "15"));
  })(),
  (async () => {
    await act(buyerB, "another pays invoice 2, for 300, with 320", pay(buyerB, 2, "320"));
    const sent = await call(buyerB, currency.contract, "transfer", addr(pub(buyerB)), addr(muxed(lockbox, 4)), i128(toUnits("250")));
    say("ok", "and sends 250 to the lockbox itself, meaning invoice 4", explorerTx(sent.hash));
    const wrong = await call(buyerB, xlm.contract, "transfer", addr(pub(buyerB)), addr(at(8).address), i128(toUnits("7")));
    say("ok", "and 7 XLM, the wrong currency, to invoice 8's address", explorerTx(wrong.hash));
  })(),
  (async () => {
    const { account, open } = await box.payInFor(walletOf(seller), at(5), payin);
    say("ok", "for a customer who pays from an exchange, the seller makes a pay-in account for invoice 5", explorerTx(open.hash));
    await act(issuer, "and it is paid by one ordinary payment, as an exchange would", payin.ordinaryPayment(pub(issuer), account, await desk.load(lockbox, 5), toUnits("150")));
  })(),
]);
now = await box.catchUp();
same("invoice 5's link carries the pay-in account's address", at(5).payin, at(5).lanes[0].account);
same("nothing is booked yet, and the desk shows what has come and where it is",
  [1, 2, 3, 4, 5].map((n) => `${at(n).state}: ${fromUnits(at(n).waiting + at(n).lanes.reduce((sum, l) => sum + l.held, 0n))}`).join("; "),
  "Paid, waiting to be collected: 1,250; Paid, waiting to be collected: 320; Part paid: 100; Open: 0; Open: 150");
same("250 came with nothing the contract can go by, and the sender's own reference is shown",
  now.strays.map((s) => `${fromUnits(s.amount)} from ${s.from} about ${s.reference}`).join(), `250 from ${pub(buyerB)} about 4`);

same("anyone can book all of that: nothing is passed over", (await box.book(pub(passerby), now.invoices.filter(worthCollecting), acting(passerby))).length, 0);
now = await box.read();
same("booked: four paid, two of them overpaid, and one part paid", [1, 2, 3, 5, 7].map((n) => at(n).status).join(), "Paid,Paid,Partial,Paid,Paid");
const booked = ({ books: b, unbooked }) => b.applied + b.credits + b.parked + b.reserved + unbooked - b.shortfall;
same("the books account for every unit the lockbox holds", now.balance, booked(now));
same("and they agree with the invoices and the receipts, added up one by one", now.ties, true);
const astray = await box.misSent(xlm, at(8));
same("the desk finds the 7 XLM at invoice 8's address, and where they can go: its customer", `${fromUnits(astray.amount)} ${astray.to === at(8).customer} ${astray.why}`, "7 true null");
await act(passerby, "anyone sends them back there", box.sendOn(pub(passerby), xlm, at(8)));

// ---- a refund ------------------------------------------------------------------------

console.log("\nThe overpayments go back\n");
const owed = now.credits.find((r) => r.invoice === 2n);
same("20 is owed to the customer invoice 2 names", `${fromUnits(owed.credit)} ${owed.refund_to === pub(buyerB)}`, "20 true");
// Prepared twice, as by two tabs, before either is sent. Within one second they would be one and the same transaction.
const first = await box.refund(pub(seller), owed);
await new Promise((later) => setTimeout(later, 1000));
const second = await box.refund(pub(seller), owed);
await act(seller, "the seller refunds it", first);
await refused("the same refund asked for again is refused, because it has been sent", box.refund(pub(seller), owed), /already been sent/);
await refused("and so is the one that was already prepared", walletOf(seller).sign(second).then(desk.submit), /turned the transaction away/);
// What the invoice's own page does for its customer.
const { credits: [mine, ...more] } = await desk.credits(await desk.load(lockbox, 7));
same("invoice 7's page finds the 5 that is owed on it", `${fromUnits(mine.credit)} ${mine.refund_to === pub(buyerA)} ${more.length}`, "5 true 0");
same("a passer-by cannot ask for it", await refusal(desk.refund(pub(passerby), lockbox, mine)),
  "Only the seller, or the customer a credit belongs to, can ask for it to be refunded. (NotAuthorized)");
await act(buyerA, "its customer takes it back, without the seller", desk.refund(pub(buyerA), lockbox, mine));
same("and nothing more is owed on it", (await desk.credits(await desk.load(lockbox, 7))).credits.length, 0);

// ---- credit notes ------------------------------------------------------------------------

console.log("\nTwo invoices turn out to be too much\n");
await act(seller, "the seller takes 4 off invoice 9, which nobody has paid", box.creditNote(pub(seller), creditNote(at(9), toUnits("4"))));
now = await box.read();
same("6 of its 10 are left to pay", `${at(9).state} ${fromUnits(at(9).outstanding)}`, "Open 6");
const note = creditNote(at(1), toUnits("250")), held = async (kp) => (await desk.wallet(pub(kp), { token: currency })).balance, purse = await held(seller);
same("250 off invoice 1, which is paid, would all have to be paid back", fromUnits(note.credit), "250");
await refused("signing for less than that is refused", box.creditNote(pub(seller), { ...note, credit: 0n }), /more would be owed back than you agreed to pay/);
await act(seller, "the seller signs for 250, out of the seller's own wallet", box.creditNote(pub(seller), note));
now = await box.read();
same("which is where they came from; invoice 1 has 1,000 of its 1,250, and the books agree", `${fromUnits(purse - await held(seller))} ${at(1).state} ${fromUnits(at(1).paid)} ${now.ties}`, "250 Paid 1,000 true");
const { credits: [back] } = await desk.credits(await desk.load(lockbox, 1));
await act(buyerA, "the customer takes them back on the invoice's page, without the seller", desk.refund(pub(buyerA), lockbox, back));
now = await box.read();

// ---- money nobody could place -----------------------------------------------------------

console.log("\nThe unexplained 250, released by two people\n");
const [stray] = now.strays;
await act(seller, "the seller proposes: that transfer pays invoice 4", box.propose(pub(seller), { ...stray, invoice: 4n }));
now = await box.read();
const [proposal] = now.proposals;
same("the proposal is on the desk, and the transfer is no longer offered", `${proposal.invoice} ${fromUnits(proposal.amount)} ${now.strays.length}`, "4 250 0");
same("the seller cannot approve it as well: the desk says who can",
  await refusal(box.approve(pub(seller), proposal)), `Only ${pub(checker)} can do this, and that is not the connected wallet.`);
// The checker opens the desk somewhere else, with nothing kept: the contract lists what waits.
const theirs = office.follow(lockbox);
same("the checker, on another computer, sees the same proposal", JSON.stringify((await theirs.read()).proposals.map((p) => [String(p.invoice), fromUnits(p.amount)])), `[["4","250"]]`);
await act(checker, "the checker approves it", theirs.approve(pub(checker), proposal));
now = await box.read();
same("invoice 4 is Paid", at(4).status, "Paid");

// ---- a clawback ------------------------------------------------------------------------

console.log("\nThe issuer takes 40 back\n");
await call(issuer, currency.contract, "clawback", addr(lockbox), i128(toUnits("40")));
now = await box.read();
same("the desk shows it before the contract has been told", `${fromUnits(now.shortfall)} ${fromUnits(now.books.shortfall)}`, "40 0");
await refused("nothing can leave until it is covered", box.sweep(pub(passerby)), /shortfall/i);
await act(seller, "the seller covers it", box.cover(pub(seller), now.shortfall));

// ---- the end of the month ------------------------------------------------------------------

console.log("\nThe end of the month\n");
await act(passerby, "anyone sweeps what was applied to the treasury", box.sweep(pub(passerby)));
await box.cancel(pub(seller), at(6), acting(seller));
const closed = await act(seller, "and closes the period", box.close(pub(seller), now.books.period));
now = await box.catchUp();
same("the treasury has everything applied: 1,250 + 300 + 100 + 150 + 10 + 250", fromUnits((await desk.wallet(pub(treasury), { token: currency })).balance), "2,060");
same("the desk has the whole journal, and it is the one the contract certified when the period closed",
  `${now.journal.same} ${now.journal.hash === Buffer.from(closed.value.journal).toString("hex")} ${now.journal.hash === now.snapshots[0].journal}`,
  "true true true");
const implied = balances(now.journal.entries);
const main = (b) => [b.applied, b.credits, b.parked, b.swept, b.given_back].map(fromUnits).join("; ");
same("which alone gives the books", main(implied), main(now.books));
const csv = journalCsv(now.journal.entries).trim().split("\n").slice(1).map((line) => line.split(","));
same("and exports as double entry, each line with its date and transaction",
  `${csv.every((r) => /^2\d{3}-\d\d-\d\d \d\d:/.test(r[1]) && /^[0-9a-f]{64}$/.test(r[7]))} ${
    csv.reduce((sum, r) => sum + BigInt((r[5] || "0").replace(".", "")) * (r[5] ? 1n : 0n) - BigInt((r[6] || "0").replace(".", "")) * (r[6] ? 1n : 0n), 0n)}`, "true 0");

const lines = statement(now), paidIn = (label) => fromUnits(lines.filter((l) => l.what === `Invoice ${label}`).reduce((sum, l) => sum + l.amount, 0n));
same("as a bank would state it, it ends with what the lockbox holds, and what came for an invoice stands under the seller's own number for it",
  `${lines.at(-1).balance === now.balance} ${paidIn("INV-0001")} ${paidIn("INV-0002")} ${statementCsv(now).split("\n").length === lines.length + 2}`, "true 1,250 300 true");

// ---- opened again ------------------------------------------------------------------------------

const picture = (n) => JSON.stringify([n.invoices.map((i) => [i.number, i.state, i.paid]), n.books, n.credits.length, n.strays.length, n.journal.entries.length, n.journal.same],
  (_k, v) => (typeof v === "bigint" ? String(v) : v));
const later = await office.follow(lockbox, { store }).read();
same("opened again in the same browser, everything is there at once, notes and names included",
  `${picture(later) === picture(now)} ${later.invoices[0].note}, ${later.invoices[0].who}`, "true October retainer, Northwind Studio");
const elsewhere = office.follow(lockbox), plain = await elsewhere.read();
same("and on a computer that has never seen it, all but those: every invoice, credit and journal entry is read from the contract",
  `${picture(plain) === picture(now)} ${plain.invoices.length} [${plain.invoices[0].note}${plain.invoices[0].who}]`, "true 21 []");
elsewhere.keep(parseInvoices(S, pasted, { recorded: plain.invoices }).already);
const restored = await elsewhere.read();
same("the same list, pasted there, brings them back, and with them whose address each name is", `${restored.invoices[0].note}, ${restored.invoices[1].label}, ${restored.names["Baltic Timber"] === pub(buyerB)}`,
  "October retainer, INV-0002, true");

same("and nothing in it cost so much in network fees that the page would have asked first", asked.join() || "nothing", "nothing");

console.log(`\nAll as expected, in ${Math.round((Date.now() - started) / 1000)} seconds.`);
