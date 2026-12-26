// Checks the lockbox that is live on testnet against the record in
// evidence/testnet.json. Reads only: no keys, no transactions, no faucet.
//
//   npm run demo
//   npm run demo -- --all    and every recorded transaction and refusal, with its link
import * as S from "@stellar/stellar-sdk";
import { createHistory, NoAnswer } from "../docs/history.js";
import { balances, journalFromRecord, journalHash, KINDS, PAGE, readJournal } from "../docs/journal.js";
import { executableOf } from "../docs/ledger.js";
import { createPayIn } from "../docs/payin.js";
import { invoiceAddress } from "./address.mjs";
import {
  PASSPHRASE, RPC_URL, addr, explorerContract, explorerTx, invoiceDesk, json, ledgerKey, liveUntil, loadWasm, money, server, sha256, u32, u64,
  view, wasm,
} from "./chain.mjs";
import { loadEvidence } from "./evidence.mjs";
import { everythingOf, paidFor } from "./extend.mjs";

const e = loadEvidence();
const c = e.contracts;
const reader = { publicKey: () => e.accounts.seller };
const read = (fn, ...args) => view(reader, c.lockbox, fn, ...args);
const hex = (b) => Buffer.from(b).toString("hex");
let failed = 0;
let skipped = 0;

function check(title, pass, detail = "") {
  if (!pass) failed += 1;
  console.log(`  ${pass ? "same" : "DIFF"}  ${title}${detail ? `\n        ${detail}` : ""}`);
}
function skip(title, why) {
  skipped += 1;
  console.log(`  skip  ${title}\n        ${why}`);
}

console.log(`TieOut: the live lockbox on testnet, checked against evidence/testnet.json\n`);
console.log(`  lockbox  ${c.lockbox}\n           ${explorerContract(c.lockbox)}`);
console.log(`  server   ${RPC_URL}\n`);

let status;
try {
  status = await read("status");
} catch (err) {
  console.log(`The recorded lockbox cannot be read: ${String(err.message ?? err).split("\n")[0]}`);
  console.log("Testnet is wiped from time to time, and stored state is archived when its lifetime runs out.");
  console.log("Run the whole story again from nothing, with new accounts and new contracts:\n\n  npm run fresh\n");
  process.exit(2);
}
const b = status.books;
const journal = journalFromRecord(e.journal);

// Everything else is asked for now, all at once, and said in order below.
// What goes wrong with one of these is said where its answer is wanted.
const soon = (answer) => (answer.catch(() => {}), answer);
const desk = invoiceDesk();
const asked = {
  treasury: soon(view(reader, c.token, "balance", addr(e.accounts.treasury))),
  config: soon(read("config")),
  instance: soon(server.getLedgerEntries(ledgerKey.instance(c.lockbox))),
  birth: soon(createHistory(S, { passphrase: PASSPHRASE }).creationOf(c.lockbox, { hint: c.lockbox_tx, deployer: e.accounts.seller })),
  snapshot: soon(read("snapshot", u32(e.snapshot.period))),
  journal: soon(readJournal(S, server, c.lockbox)),
  pages: Array.from({ length: Math.ceil(Number(b.invoices) / PAGE) }, (_, page) => soon(read("invoices", u32(page)))),
  invoices: e.invoices.map(({ invoice }) => soon(Promise.all(["invoice_address", "invoice", "uncollected"].map((fn) => read(fn, u64(invoice)))))),
  payin: e.payin && soon(desk.load(c.lockbox, e.payin.invoice).then((inv) => createPayIn(S, desk, { gateway: c.gateway, loadWasm }).check(e.payin.account, inv))),
  lifetime: soon(lifetime()),
};
/** Until when the lockbox and all that is in it are paid for. */
async function lifetime() {
  const { contracts, records } = await everythingOf(c.lockbox), until = await liveUntil([...contracts, ...records]);
  return paidFor(until, (await server.getLatestLedger()).sequence);
}

console.log("1. The books equal the money");
console.log(`        balance ${money(status.balance)} TUSD = applied ${money(b.applied)} + credits ${money(b.credits)}` +
  ` + parked ${money(b.parked)} + reserved ${money(b.reserved)}, not yet booked ${money(status.unbooked)}`);
check("the lockbox's token balance equals its books, with no shortfall",
  status.shortfall === 0n && status.balance === b.applied + b.credits + b.parked + b.reserved + status.unbooked);
const treasury = await asked.treasury;
check("the treasury holds exactly what the lockbox says it swept", treasury === b.swept, `${money(treasury)} TUSD`);
const config = await asked.config;
check("seller, treasury, token, maker, checker and collector code are the recorded ones",
  config.seller === e.accounts.seller && config.treasury === e.accounts.treasury && config.token === c.token &&
  config.maker === e.accounts.maker && config.checker === e.accounts.checker && hex(config.collector_hash) === c.collector_code);

// The code actually running at the lockbox's address, read from its ledger
// entry rather than from the record, against the file in this repository.
const [instance] = (await asked.instance).entries;
const running = instance ? executableOf(instance).wasm : "no contract at that address";
const local = hex(sha256(wasm("tieout")));
check("the code running at the lockbox's address is wasm/tieout.wasm, byte for byte", running === local, running);
// Running it now is not the same as always having run it: a contract can replace its own code.
// This one was created with that code, and that code has no way to replace itself (npm test checks).
try {
  const birth = await asked.birth;
  check("it was created with that code, so it has never run any other", birth?.code === local,
    birth ? explorerTx(birth.hash) : "the transaction that created it was not found");
} catch (err) {
  if (!(err instanceof NoAnswer)) throw err;
  skip("it was created with that code, so it has never run any other", err.message);
}

console.log("\n2. The journal is the one the contract certified");
const snapshot = await asked.snapshot;
const rebuilt = await journalHash(journal);
check(`the ${journal.length} recorded entries hash to the value the contract stored when it closed period ${e.snapshot.period}`,
  snapshot !== undefined && snapshot !== null && hex(snapshot.journal) === rebuilt && BigInt(snapshot.entries) === BigInt(journal.length),
  rebuilt);
const implied = balances(journal);
check("applied, credits, parked, swept and given back, as those entries have them, equal the stored snapshot",
  snapshot && ["applied", "credits", "parked", "swept", "given_back", "receipts"].every((name) => implied[name] === snapshot[name]));
// Anyone may use the lockbox, so there may be more by now. What was recorded still has to be how it begins.
const { books, entries } = await asked.journal, more = entries.length - journal.length;
const asKept = ({ tx, ...entry }) => entry; // The contract does not say in which transaction an entry was posted.
check("the lockbox still has every one of them, read just now from the contract itself", json(entries.slice(0, journal.length)) === json(journal.map(asKept)),
  more > 0 ? `and ${more} newer` : "and none newer");
check("the whole journal, as the contract has it now, hashes to the value in its books", await journalHash(entries) === hex(books.journal), hex(books.journal));

console.log("\n3. Every invoice address is the one its terms imply");
const listed = (await Promise.all(asked.pages)).flat();
check("the lockbox's own list of its invoices has every recorded one", e.invoices.every((inv) => listed.includes(BigInt(inv.invoice))), listed.join(", "));
let inTransit = 0n;
for (const [i, inv] of e.invoices.entries()) {
  const offline = invoiceAddress(PASSPHRASE, c.lockbox, {
    invoice: inv.invoice, amount: inv.amount, customer: inv.customer, customerId: inv.customer_id,
  });
  const [onChain, record, waiting] = await asked.invoices[i];
  inTransit += waiting;
  check(`invoice ${inv.invoice}: ${money(record.paid)} of ${money(record.amount)} TUSD${record.credited > 0n ? `, ${money(record.credited)} of it credited` : ""}, ${record.status[0]}` +
    `${waiting > 0n ? `, ${money(waiting)} waiting to be collected` : ""}`,
    offline === onChain && offline === inv.address && BigInt(inv.amount) === record.amount, offline);
}
console.log(`        money in transit (sent, not yet collected): ${money(inTransit)} TUSD`);

if (e.payin) {
  console.log(`\n4. Invoice ${e.payin.invoice} was paid by an ordinary payment to ${e.payin.account}`);
  for (const r of await asked.payin) {
    if (r.pass === null) skip(r.title, r.detail);
    else check(r.title, r.pass, r.detail);
  }
}

console.log("\n5. How long this stays as it is");
console.log(`        the lockbox and everything it has recorded: ${await asked.lifetime}.\n        Anyone can extend that: npm run extend`);

console.log(`\nThe recorded run: ${e.steps.length} transactions, ${e.refused.length} attempts refused, and a journal of ${journal.length} entries (${[...new Set(journal.map((j) => KINDS[j.kind]))].join(", ")})`);
if (process.argv.includes("--all")) {
  for (const s of e.steps) console.log(`  ${String(s.n).padStart(2)}  ${s.title}\n      ${explorerTx(s.tx)}`);
  for (const r of e.refused) console.log(`  no  ${r.title}: ${r.error}${r.hash ? `\n      ${explorerTx(r.hash)}` : ""}`);
} else console.log("        Each of them, with its link: docs/TESTNET.md, or npm run demo -- --all");

console.log(failed === 0
  ? `\nAll checks passed${skipped ? ` (${skipped} skipped, see above)` : ""}. To run the whole story from nothing: npm run fresh`
  : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
