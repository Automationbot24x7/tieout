// Runs the page's playground (docs/playground.js) from Node against testnet,
// with assertions. About a minute, no keys needed: every account is new.
//
//   npm run playground
//   npm run playground -- --batch    also: ten invoices collected in one transaction
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as S from "@stellar/stellar-sdk";
import { createPlayground, fromUnits, toUnits } from "../docs/playground.js";
import { invoiceAddress } from "./address.mjs";
import { loadEvidence } from "./evidence.mjs";
import { explorerContract, explorerTx } from "./chain.mjs";

const { contracts } = loadEvidence();
const upload = process.argv.includes("--upload");
const batch = process.argv.includes("--batch");
const say = (mark, text, link) => console.log(`  ${mark.padEnd(7)} ${text}${link ? `\n          ${link}` : ""}`);

const p = createPlayground(S, {
  code: { lockbox: contracts.lockbox_code, collector: contracts.collector_code },
  loadWasm: async (name) => readFileSync(new URL(`../docs/wasm/${name}.wasm`, import.meta.url)),
  forceUpload: upload,
  rpcUrl: process.env.TIEOUT_RPC,
  onEvent: (e) => {
    if (e.type === "done") say("ok", e.what, e.hash && explorerTx(e.hash));
    if (e.type === "refused") say("no", `${e.what}: ${e.error}`);
  },
});
const same = (title, actual, expected) => {
  assert.equal(String(actual), String(expected), title);
  say("same", title);
};

console.log("TieOut playground: a lockbox of your own on testnet, holding test XLM\n");
const { lockbox } = await p.start();
say("", `lockbox ${lockbox}`, explorerContract(lockbox));

// An invoice for 25, paid with 30: 25 applied, 5 credit.
const inv = await p.invoice(toUnits("25"));
same("the address worked out by the page equals the one the contract returned", inv.derived, inv.address);
same("and equals the offline derivation in app/address.mjs", inv.address,
  invoiceAddress(S.Networks.TESTNET, lockbox, { invoice: 1, amount: inv.amount, customer: p.accounts().buyer }));

const paid = await p.pay(1, toUnits("30"));
same("nothing was deployed at the address when the buyer paid", paid.emptyBefore, true);
let s = await p.state();
same("30 XLM waits at the address and the lockbox holds nothing", `${fromUnits(s.invoices[0].waiting)} ${fromUnits(s.balance)}`, "30 0");

const collected = await p.collect(1);
same("the passer-by's call collected 30 XLM", fromUnits(collected.collected), "30");
s = await p.state();
same("invoice 1 is Paid, with a collector now at its address", `${s.invoices[0].status} ${s.invoices[0].deployed}`, "Paid true");
same("25 applied, 5 credit", `${fromUnits(s.books.applied)} ${fromUnits(s.books.credits)}`, "25 5");

const credit = await p.creditOn(1);
same("the credit is refundable to the buyer only", credit.refund_to, p.accounts().buyer);
same("the seller cannot take it", await p.refundToSeller(credit), "WrongRecipient");
await p.refund(credit);

const stray = await p.missend(toUnits("3"));
same("money sent to the lockbox itself is parked, not applied", fromUnits(stray.parked), "3");

const before = s.treasury;
const swept = await p.sweep();
same("the sweep moved exactly the applied 25 XLM", fromUnits(swept.swept), "25");
s = await p.state();
same("the treasury received 25 XLM", fromUnits(s.treasury - before), "25");
same("the lockbox holds only the parked 3 XLM, and its books equal its balance",
  `${fromUnits(s.balance)} ${fromUnits(s.books.parked)} ${s.tiesOut}`, "3 3 true");

if (batch) {
  // The most `collect_many` accepts: ten invoice addresses, none of them
  // collected before, so ten collectors are deployed in one transaction.
  console.log("\nTen invoices, each paid by a transfer, collected in one transaction\n");
  const numbers = [];
  for (let i = 0; i < 10; i++) {
    const next = await p.invoice(toUnits("1"));
    await p.pay(next.number, toUnits("1"));
    numbers.push(next.number);
  }
  const many = await p.collectMany(numbers);
  same("one transaction collected all ten", fromUnits(many.collected), "10");
  s = await p.state();
  same("all ten are Paid, each with a collector at its address",
    s.invoices.slice(1).every((i) => i.status === "Paid" && i.deployed), true);
  same("the books still equal the balance", s.tiesOut, true);
}

console.log("\nAll as expected.");
