// One invoice as its buyer would check it before paying: read from the
// lockbox on testnet and verified, not trusted. Read-only, no keys.
//
//   npm run invoice                       invoice 1 of the recorded lockbox
//   npm run invoice -- 5                  another invoice of the recorded lockbox
//   npm run invoice -- <lockbox C...> 3   any lockbox
//
// The page docs/pay.html shows the same thing and lets a wallet pay it.
import { readFileSync } from "node:fs";
import * as S from "@stellar/stellar-sdk";
import { createInvoiceDesk } from "../docs/invoice.js";
import { fromUnits } from "../docs/playground.js";
import { loadEvidence } from "./evidence.mjs";
import { explorerContract } from "./chain.mjs";

const args = process.argv.slice(2);
const lockbox = args.find((a) => /^C[A-Z2-7]{55}$/.test(a)) ?? loadEvidence().contracts.lockbox;
const number = args.find((a) => /^\d+$/.test(a)) ?? "1";

const desk = createInvoiceDesk(S, {
  rpcUrl: process.env.TIEOUT_RPC,
  loadWasm: async (name) => readFileSync(new URL(`../wasm/${name}.wasm`, import.meta.url)),
});

let inv;
try {
  inv = await desk.load(lockbox, number);
} catch (err) {
  console.log(`Invoice ${number} of ${lockbox} cannot be read: ${String(err.message ?? err).split("\n")[0]}`);
  process.exit(2);
}
const money = (n) => `${fromUnits(n)} ${inv.token.symbol}`;

console.log(`Invoice ${inv.number}   ${inv.state}\n`);
console.log(`  amount       ${money(inv.amount)}`);
console.log(`  booked       ${money(inv.paid)}`);
if (inv.waiting > 0n) console.log(`  waiting      ${money(inv.waiting)} at the address, not yet collected`);
console.log(`  still due    ${money(inv.outstanding)}`);
console.log(`  ${inv.outstanding > 0n ? "pay to    " : "address   "}   ${inv.address}`);
console.log(`  token        ${inv.token.issuer ? `${inv.token.symbol}, issued by ${inv.token.issuer}` : inv.token.symbol}`);
console.log(`  refunds to   ${inv.customer}${inv.customerId === null ? "" : `, customer number ${inv.customerId}`}`);
console.log(`  lockbox      ${inv.lockbox}\n               ${explorerContract(inv.lockbox)}\n`);

let failed = 0;
for (const c of await desk.check(inv)) {
  if (c.pass === false) failed += 1;
  console.log(`  ${c.pass === false ? "DIFF" : c.mark.padEnd(4)}  ${c.title}\n        ${c.detail}`);
}
console.log(failed ? `\n${failed} check(s) FAILED. Do not pay this address.` : "\nEvery comparison passed. Lines marked \"read\" report what the lockbox says; the line marked \"you\" is yours to check.");
process.exit(failed ? 1 : 0);
