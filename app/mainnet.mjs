// Asks the real network, where none of this has ever run, whether it would
// run there and what it would cost. Nothing is sent and no key is used: a
// network says what a transaction would do, and what it charges, for the
// asking.
//
//   npm run mainnet
import * as S from "@stellar/stellar-sdk";
import { UNIT, deriveInvoiceAddress } from "../docs/base.js";
import { createCurrencies } from "../docs/currency.js";
import { ledgerKeys, readEntries, stored } from "../docs/ledger.js";
import { wasm } from "./chain.mjs";
import { loadEvidence, loadUsage } from "./evidence.mjs";
import { feeOf, ratesOf } from "./fees.mjs";

/** Public servers of that network, and its history server. Circle's documentation gives the issuer. */
const SERVERS = process.env.TIEOUT_MAINNET_RPC?.split(",") ?? ["https://mainnet.sorobanrpc.com", "https://rpc.lightsail.network", "https://soroban-rpc.mainnet.stellar.gateway.fm"];
const HISTORY = "https://horizon.stellar.org", CIRCLE = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const e = loadEvidence(), { calls } = loadUsage();
const history = async (path) => (await fetch(HISTORY + path, { signal: AbortSignal.timeout(20_000) })).json();

let server, where;
for (const url of SERVERS) {
  server = new S.rpc.Server(url);
  where = await Promise.all([server.getNetwork(), server.getLatestLedger()]).then(([{ passphrase, protocolVersion }, { sequence }]) => ({ url, passphrase, protocolVersion, sequence }), () => null);
  if (where?.passphrase === S.Networks.PUBLIC) break;
  where = null;
}
if (!where) {
  console.log("No server of the real network answers just now. Try again later, or name another one in TIEOUT_MAINNET_RPC.");
  process.exit(2);
}
console.log(`TieOut and the real network: asked, with nothing sent and no key used\n\n  server   ${where.url}, protocol ${where.protocolVersion}, ledger ${where.sequence}\n`);

let failed = 0;
const say = (title, good, detail = "") => {
  if (!good) failed += 1;
  console.log(`  ${good ? "yes" : "NO "}  ${title}${detail ? `\n       ${detail}` : ""}`);
};
const ask = (source, operation) => server.simulateTransaction(new S.TransactionBuilder(new S.Account(source, "0"), { fee: "100", networkPassphrase: S.Networks.PUBLIC })
  .addOperation(operation).setTimeout(60).build());
const refused = (answer) => (S.rpc.Api.isSimulationError(answer) ? answer.error.split("\n")[0] : "");

console.log("Would it run there?");
const uploads = await Promise.all(["tieout", "collector", "gateway"].map((name) => ask(CIRCLE, S.Operation.uploadContractWasm({ wasm: wasm(name) }))));
for (const [i, name] of ["lockbox", "collector", "gateway"].entries()) say(`it takes the ${name}'s code, as it is in wasm/`, !refused(uploads[i]), refused(uploads[i]));

const { rules, contract } = await createCurrencies(S, { passphrase: S.Networks.PUBLIC, server }).currency(`USDC:${CIRCLE}`);
say("Circle's USDC goes to any address: its issuer need not approve a holder first", !rules.approvesHolders,
  `It ${rules.canFreeze ? "can" : "cannot"} freeze what somebody holds, and ${rules.canTakeBack ? "can" : "has not made it possible to"} take it back.`);

// Any account that holds a dollar will do. The invoice is made up, and so is its lockbox: what counts is that nothing is at its address.
const holders = await history(`/accounts?asset=USDC:${CIRCLE}&limit=200`), sent = 1n;
const buyer = holders._embedded.records.find((a) => a.balances.some((b) => b.asset_issuer === CIRCLE && b.asset_code === "USDC" && Number(b.balance) >= 1)).account_id;
const address = await deriveInvoiceAddress(S, S.Networks.PUBLIC, e.contracts.lockbox, { invoice: 1n, amount: 100n * UNIT, customer: buyer, customerId: null });
const key = ledgerKeys(S), there = await readEntries(server, [key.instance(address), key.balance(contract, address)]);
const paying = await ask(buyer, new S.Contract(contract).call("transfer", new S.Address(buyer).toScVal(), new S.Address(address).toScVal(), S.nativeToScVal(sent, { type: "i128" })));
const arrived = paying.stateChanges?.find((change) => change.key.toXDR("base64") === key.balance(contract, address).toXDR("base64"))?.after;
say("a plain transfer of real USDC reaches an invoice's address with nothing there", there.every((entry) => !entry) && arrived && S.scValToNative(arrived.data.value.val).amount === sent, refused(paying));

const [rates, book] = await Promise.all([ratesOf(server), history(`/order_book?selling_asset_type=native&buying_asset_type=credit_alphanum4&buying_asset_code=USDC&buying_asset_issuer=${CIRCLE}&limit=1`)]);
const price = Number(book.asks[0].price), step = (name) => calls.find(({ n }) => n === e.steps.find((s) => s.key === name).n);
const cost = (...names) => names.reduce((sum, name) => sum + feeOf(step(name), rates), 0n);
const line = (what, stroops, more = "") => console.log(`  ${what.padEnd(58)}${(Number(stroops) / 1e7).toFixed(4).padStart(9)} XLM  $${(Number(stroops) / 1e7 * price).toFixed(4)}${more}`);
const ofRun = (part) => e.rent.filter(({ what }) => part.test(what)).reduce((sum, { stroops_a_day }) => sum + Number(stroops_a_day), 0) * rates.rent / step("create_invoice").rent;

console.log(`\nWhat would it cost there now?   One XLM is offered for ${price} USDC on that network's own exchange.`);
line("the seller records an invoice, whatever its amount", cost("create_invoice"));
line("its buyer pays it with a plain transfer", cost("transfer"), `, and that network's own estimate is ${(Number(paying.minResourceFee) / 1e7).toFixed(4)}`);
line("anybody collects it", cost("collect_first"));
line("a pay-in account, for a buyer who pays from an exchange", cost("payin_lock", "payin_open", "forward") + 2n * UNIT, ", 2 XLM of it kept in the account");
line("a day of keeping the code there, for everybody together", ofRun(/code/));
line("putting the code there, once, with its first 120 days", uploads.reduce((sum, { minResourceFee }) => sum + Number(minResourceFee ?? 0), 0), ", that network's own estimate");
const full = { ...rates, rent: rates.atItsSize }, cents = (r) => Number(feeOf(step("create_invoice"), r) + feeOf(step("collect_first"), r)) / 1e5 * price;
console.log(`
Recording and collecting an invoice: ${cents(rates).toFixed(1)} US cents. Nearly all of it pays for keeping the
records, at a rate that rises with what the whole network stores: it would be ${cents(full).toFixed(0)} cents if that
were as much as it is meant for.

These are worked out: the network's own formula, that network's rates of this moment, and
what the recorded calls used on testnet. For each of those calls the formula gives what
testnet charged, to the last stroop (npm test).`);
process.exit(failed ? 1 : 0);
