// Checks the lockbox that is live on testnet against the record in
// evidence/testnet.json. Reads only: no keys, no transactions, no faucet.
//
//   npm run demo
import { addr, eventsOf, explorerContract, explorerTx, ledgerKey, liveUntil, money, PASSPHRASE, RPC_URL, server, u32, u64, view }
  from "./chain.mjs";
import { invoiceAddress } from "./address.mjs";
import { balances, journalFromEvents, journalFromRecord, journalHash, KINDS } from "./journal.mjs";
import { loadEvidence } from "./evidence.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as S from "@stellar/stellar-sdk";
import { createInvoiceDesk } from "../docs/invoice.js";
import { createPayIn } from "../docs/payin.js";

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

console.log("1. The books equal the money");
console.log(`        balance ${money(status.balance)} TUSD = applied ${money(b.applied)} + credits ${money(b.credits)}` +
  ` + parked ${money(b.parked)} + reserved ${money(b.reserved)}, not yet booked ${money(status.unbooked)}`);
check("the lockbox's token balance equals its books, with no shortfall",
  status.shortfall === 0n && status.balance === b.applied + b.credits + b.parked + b.reserved + status.unbooked);
const treasury = await view(reader, c.token, "balance", addr(e.accounts.treasury));
check("the treasury holds exactly what the lockbox says it swept", treasury === b.swept, `${money(treasury)} TUSD`);
const config = await read("config");
check("seller, treasury, token, maker, checker and collector code are the recorded ones",
  config.seller === e.accounts.seller && config.treasury === e.accounts.treasury && config.token === c.token &&
  config.maker === e.accounts.maker && config.checker === e.accounts.checker && hex(config.collector_hash) === c.collector_code);

// The code actually running at the lockbox's address, read from its ledger
// entry rather than from the record, against the file in this repository.
const [instance] = (await server.getLedgerEntries(ledgerKey.instance(c.lockbox))).entries;
const running = instance ? String(instance.val.value.val.instance.executable.wasmHash) : "no contract at that address";
const local = createHash("sha256").update(readFileSync(new URL("../wasm/tieout.wasm", import.meta.url))).digest("hex");
check("the code running at the lockbox's address is wasm/tieout.wasm, byte for byte", running === local, running);

console.log("\n2. The journal is the one the contract certified");
const snapshot = await read("snapshot", u32(e.snapshot.period));
const rebuilt = journalHash(journal).toString("hex");
check(`the ${journal.length} recorded entries hash to the value the contract stored when it closed period ${e.snapshot.period}`,
  snapshot !== undefined && snapshot !== null && hex(snapshot.journal) === rebuilt && BigInt(snapshot.entries) === BigInt(journal.length),
  rebuilt);
const implied = balances(journal);
check("applied, credits, parked and swept implied by those entries equal the stored snapshot",
  snapshot && implied.applied === snapshot.applied && implied.credits === snapshot.credits &&
  implied.parked === snapshot.parked && implied.swept === snapshot.swept && implied.receipts === snapshot.receipts);
const quiet = b.entries === BigInt(journal.length);
if (quiet) check("nothing has moved since: the live journal hash is still that value", hex(b.journal) === rebuilt);
else skip("live journal hash equals the recorded one", `the lockbox has ${b.entries - BigInt(journal.length)} newer entries; anyone may use it`);
try {
  const events = (await eventsOf(c.lockbox, e.deployed_at_ledger)).filter((ev) => typeof ev.topics[0] === "string");
  const live = journalFromEvents(events).slice(0, journal.length);
  check("the same journal, rebuilt just now from the events the server still holds", journalHash(live).toString("hex") === rebuilt);
} catch {
  skip("rebuild the journal from live events", "this server no longer keeps events that old; the stored-hash check above does not need them");
}

console.log("\n3. Every invoice address is the one its terms imply");
let inTransit = 0n;
for (const inv of e.invoices) {
  const offline = invoiceAddress(PASSPHRASE, c.lockbox, {
    invoice: inv.invoice, amount: inv.amount, customer: inv.customer, customerId: inv.customer_id,
  });
  const [onChain, record, waiting] = await Promise.all([
    read("invoice_address", u64(inv.invoice)), read("invoice", u64(inv.invoice)), read("uncollected", u64(inv.invoice)),
  ]);
  inTransit += waiting;
  check(`invoice ${inv.invoice}: ${money(record.paid)} of ${money(record.amount)} TUSD, ${record.status[0]}` +
    `${waiting > 0n ? `, ${money(waiting)} waiting to be collected` : ""}`,
    offline === onChain && offline === inv.address && BigInt(inv.amount) === record.amount, offline);
}
console.log(`        money in transit (sent, not yet collected): ${money(inTransit)} TUSD`);

if (e.payin && c.gateway) {
  console.log(`\n4. Invoice ${e.payin.invoice} was paid by an ordinary payment to ${e.payin.account}`);
  const loadWasm = async (name) => readFileSync(new URL(`../wasm/${name}.wasm`, import.meta.url));
  const desk = createInvoiceDesk(S, { rpcUrl: RPC_URL, loadWasm });
  const payin = createPayIn(S, desk, { gateway: c.gateway, loadWasm });
  for (const r of await payin.check(e.payin.account, await desk.load(c.lockbox, e.payin.invoice))) {
    if (r.pass === null) skip(r.title, r.detail);
    else check(r.title, r.pass, r.detail);
  }
}

console.log("\n5. How long this stays readable");
const [until] = await liveUntil([ledgerKey.instance(c.lockbox)]);
const now = (await server.getLatestLedger()).sequence;
if (until) console.log(`        the lockbox lives until ledger ${until}, about ${Math.floor((until - now) / 17_280)} days from now.` +
  ` Anyone can extend it: npm run extend`);

console.log(`\nThe recorded run: ${e.steps.length} transactions`);
for (const s of e.steps) console.log(`  ${String(s.n).padStart(2)}  ${s.title}\n      ${explorerTx(s.tx)}`);
console.log(`\nRefused in that run: ${e.refused.length} attempts`);
for (const r of e.refused) console.log(`  no  ${r.title}: ${r.error}${r.hash ? `\n      ${explorerTx(r.hash)}` : ""}`);
console.log(`\nJournal: ${journal.length} entries (${[...new Set(journal.map((j) => KINDS[j.kind]))].join(", ")})`);

console.log(failed === 0
  ? `\nAll checks passed${skipped ? ` (${skipped} skipped, see above)` : ""}. To run the whole story from nothing: npm run fresh`
  : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
