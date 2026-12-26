// Books whatever has arrived for a lockbox's invoices: passes on what sits in
// their pay-in accounts, then collects their addresses, ten at a time.
//
// It has no authority over anything. The account it pays fees from is made
// on the spot, and the money can only go where it was already going. So any
// number of people can run this for the same lockbox, and none has to be
// trusted or kept running: whatever is missed waits where it is.
//
//   npm run collect -- <lockbox> [--watch]
import * as S from "@stellar/stellar-sdk";
import { createSellerDesk, worthCollecting } from "../docs/desk.js";
import { explain } from "../docs/invoice.js";
import { createPayIn } from "../docs/payin.js";
import { explorerTx, funded, invoiceDesk, loadWasm, walletOf } from "./chain.mjs";
import { loadEvidence } from "./evidence.mjs";

const [lockbox] = process.argv.slice(2).filter((a) => a !== "--watch");
const watching = process.argv.includes("--watch");
if (!S.StrKey.isValidContract(lockbox ?? "")) {
  console.error("Usage: npm run collect -- <lockbox address, starting with C> [--watch]");
  process.exit(2);
}

const { gateway } = loadEvidence().contracts;
const desk = invoiceDesk();
const payin = createPayIn(S, desk, { gateway, loadWasm });
const box = createSellerDesk(S, desk, { gateway }).follow(lockbox);
let wallet = null, token;
const why = (err) => explain(err, { token: token?.contract, gateway });

async function act(what, xdr) {
  const sent = await desk.submit(await wallet.sign(xdr));
  console.log(`  ok   ${what(sent.value)}\n       ${explorerTx(sent.hash)}`);
  return sent;
}

/** One pass. Returns how many invoices something had arrived for. */
async function pass() {
  let invoices;
  ({ token, invoices } = await box.catchUp());
  const due = invoices.filter(worthCollecting);
  if (due.length === 0) return 0;
  // Made when it is first needed: most of the time there is nothing to do.
  wallet ??= walletOf((await funded(1))[0]);
  for (const err of await box.book(wallet.address, due, { payin, act })) console.log(`  --   one pay-in account passed over: ${why(err)}`);
  return due.length;
}

console.log(`Collecting for lockbox ${lockbox}${watching ? ", until stopped" : ""}`);
do {
  try {
    if ((await pass()) === 0 && !watching) console.log("  Nothing has arrived that is not booked.");
  } catch (err) {
    // Somebody else may have collected first, or the server be busy. Watching, there is always a next time.
    console.log(`  not this time: ${why(err)}`);
    if (!watching) process.exitCode = 1;
  }
  if (watching) await new Promise((r) => setTimeout(r, 15_000));
} while (watching);
