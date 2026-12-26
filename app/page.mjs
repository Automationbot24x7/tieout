// Builds what is made from the recorded run: docs/index.html (one static file
// with the record in it, which also checks the live lockbox from the reader's
// browser), docs/TESTNET.md, and the testnet line of README.md.
//
//   npm run page
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadEvidence } from "./evidence.mjs";

const root = (path) => new URL(`../${path}`, import.meta.url);
const explorer = (kind, id) => `https://stellar.expert/explorer/testnet/${kind}/${id}`;
const xlm = (stroops) => (Number(stroops) / 1e7).toFixed(Number(stroops) < 1000 ? 5 : 4);

function buildPage(evidence) {
  const template = readFileSync(new URL("./page.template.html", import.meta.url), "utf8");
  const data = JSON.stringify(evidence).replaceAll("<", "\\u003c");
  writeFileSync(root("docs/index.html"), template.replace("__EVIDENCE__", () => data));
  // The invoice page is static and is told a lockbox in its address. The one
  // thing it cannot be told that way is where the gateway is.
  writeFileSync(root("docs/deployed.json"), JSON.stringify({ gateway: evidence.contracts.gateway }) + "\n");
}

const counts = (e) => `${e.steps.length} transactions, ${e.refused.length} refused attempts, ${e.checks.length} checks`;

/** docs/TESTNET.md: where everything is, the transactions behind the main claims, and what they cost. */
export function testnetPage(e) {
  const c = e.contracts, step = (key) => e.steps.find((s) => s.key === key);
  const link = (key, text) => `[${text}](${explorer("tx", step(key).tx)})`;
  const contract = (what, id, more = "") => `| ${what} | [\`${id}\`](${explorer("contract", id)})${more} |`;
  const refusedOnChain = e.refused.filter((r) => r.hash);
  const fee = (key, what) => `| ${what} | ${xlm(step(key).fee_stroops)} |`;
  const kept = e.lifetime.transactions.reduce((sum, t) => sum + Number(t.fee_stroops), 0);
  return `# The recorded run on Stellar testnet

Made by \`npm run fresh\`, which runs the whole story from new accounts and writes this file. Recorded ${e.created.slice(0, 10)}: ${counts(e)}.
The transactions and the refused attempts are in [evidence/testnet.json](../evidence/testnet.json) and on the [front page](index.html), each transaction with its link. ${e.refused.length - refusedOnChain.length} of the refused attempts never became one: the server that tried them out turned them down, as it does for any wallet.
\`npm run demo\` compares the live lockbox with that record, without keys, in about ten seconds.

## Where it is

| What | Where |
|---|---|
${contract("Lockbox", c.lockbox, `, created [here](${explorer("tx", c.lockbox_tx)})`)}
${contract("Test dollar (TUSD)", c.token)}
${contract("Gateway for pay-in accounts", c.gateway)}
| Pay-in account of invoice ${e.payin.invoice} | [\`${e.payin.account}\`](${explorer("account", e.payin.account)}) |
${contract("Pooled payer, a stand-in for a wallet that holds many customers' money", c.pooled_payer)}
| Lockbox code, sha256 of \`wasm/tieout.wasm\` | \`${c.lockbox_code}\` |
| Collector code, sha256 of \`wasm/collector.wasm\` | \`${c.collector_code}\` |
| Gateway code, sha256 of \`wasm/gateway.wasm\` | \`${c.gateway_code}\` |
| Storage paid until | ledger ${e.lifetime.until_ledger}, about ${e.lifetime.days} days after the run |

## The transactions behind the main claims

- ${link("transfer", "A plain transfer of 500 TUSD to an invoice's address, with nothing deployed there")}, then ${link("collect_first", "a stranger collects it")} into the right invoice, with no signature from seller or buyer. ${link("collect_again", "A second part payment to an address")} is collected through the collector already there.
- ${link("classic_payment", "One classic payment of 150 TUSD, the kind an exchange sends")}, to an ordinary account that was ${link("payin_lock", "created with its key switched off")} and ${link("payin_open", "given one route")}: ${link("forward", "a stranger forwards it")} to the invoice's address and ${link("collect_payin", "a stranger collects it")}. The payer called no contract, and nobody signed for the account. (The account opened its route by a transaction of its own, whose fee another account paid with one around it. The link is to the outer one; the checks on a pay-in account name the inner one by its own hash.)
- ${link("create_many", "Two invoices recorded with one signature")}, all of the list or none of it.
- ${link("credit_note", "A credit note on an invoice nobody has paid")} makes less of it due. ${link("credit_note_paid", "One on an invoice that was paid")} is paid by the seller's own wallet, and is owed to the customer.
- ${link("rescue", "The wrong currency sent to an invoice's address")} goes back to that invoice's customer, and ${link("sweep_other", "sent to the lockbox itself")} it goes to the treasury. Anyone can do either; nobody can redirect it.
- ${link("rescue_unrecorded", "Money sent to an address for an invoice the seller never recorded")} goes back to the customer that address was derived for.
- ${link("pooled_pay", "A pooled contract overpays for one of its customers")}, and ${link("refund", "the refund")} lands at the pool's address carrying that customer's 64-bit number.
- ${link("stray", "Money sent to the lockbox itself")} is parked until ${link("propose", "the maker proposes")} what it paid and ${link("approve", "a different key approves")}.
- ${link("clawback", "The issuer claws money back")}. Nothing can leave until ${link("cover", "the shortfall is covered")}.
- ${link("close", "The seller closes the period")}, though somebody sent the lockbox dust after that was signed and before it was sent. The contract stores a snapshot with the journal's hash, \`${e.snapshot.journal}\`.
- Refused on chain, with a failed transaction to show for it: ${refusedOnChain.map((r) => `[${r.title[0].toLowerCase()}${r.title.slice(1)}](${explorer("tx", r.hash)})`).join("; ")}.

## What each call cost

Network fees charged in that run, in XLM. Most of what a contract call costs is rent for the storage it creates or tops up. The rate for that moves with how much the whole network stores, from hour to hour: another day the same calls cost more or less. What they would cost on the real network at this moment, \`npm run mainnet\` works out.

| Call | Fee (XLM) |
|---|---|
${[
    fee("create_invoice", "Record an invoice"),
    fee("create_many", "Record two invoices in one call"),
    fee("transfer", "Plain transfer to an invoice's address (the token's fee, paid by the buyer)"),
    fee("collect_first", "Collect, the first time (deploys the collector)"),
    fee("collect_again", "Collect again from the same address"),
    fee("payin_lock", "Create a pay-in account and lock it (plus 2 XLM that stay in the account, 1.5 if the token is XLM)"),
    fee("payin_open", "Open its route for 90 days"),
    fee("classic_payment", "Classic payment to a pay-in account (paid by the payer)"),
    fee("forward", "Forward from a pay-in account to the invoice's address"),
    fee("pay", "Pay by calling the lockbox"),
    fee("pooled_pay", "The same from a pooled contract"),
    fee("refund", "Refund a credit"),
    fee("credit_note", "Write a credit note, nothing to give back"),
    fee("credit_note_paid", "Write one that gives money back"),
    fee("cancel", "Cancel an invoice"),
    fee("rescue", "Send a wrong currency back to the customer"),
    fee("sweep_other", "Send a wrong currency on to the treasury"),
    fee("rescue_unrecorded", "Send back money paid to an unrecorded invoice's address"),
    fee("propose", "Propose a release"),
    fee("approve", "Approve a release"),
    fee("sweep", "Sweep to the treasury"),
    fee("cover", "Cover a shortfall"),
    fee("close", "Close a period"),
  ].join("\n")}

## What it costs to keep

Stored state pays rent on Stellar, by its size and by the day, and a contract's code pays the most. These are what the network quoted in that run for a day more of each, at the rate of that hour.

| What | XLM a day |
|---|---|
${e.rent.map((r) => `| ${r.what}${r.bytes ? ` (${r.bytes.toLocaleString("en-US")} bytes)` : ""} | ${xlm(r.stroops_a_day)} |`).join("\n")}

Every call tops up what it writes, and the lockbox itself, to 30 days. The seller's own calls, which are recording an invoice, cancelling, a credit note and a close, top up the lockbox and its code to 120. The code is much the dearest, and a buyer or a passer-by never pays for it. Whoever collects pays for the collector's code, and whoever opens a pay-in account pays for the gateway's, for the days since somebody last did.

Paying for everything in this run ${e.lifetime.days} days ahead cost a further ${xlm(kept)} XLM, nearly all of it for the contracts' code. That is stored once for everybody, so it costs less if somebody has paid for part of the time already.
`;
}

/** The README's testnet line, between its two marks. */
export const testnetLine = (e) => `Recorded on Stellar testnet on ${e.created.slice(0, 10)}: ${counts(e)}, against the lockbox [\`${e.contracts.lockbox}\`](${explorer("contract", e.contracts.lockbox)}). [What happened, with links and costs](docs/TESTNET.md).`;

export function writePages(evidence) {
  buildPage(evidence);
  writeFileSync(root("docs/TESTNET.md"), testnetPage(evidence));
  const readme = readFileSync(root("README.md"), "utf8"), [start, end] = ["<!-- testnet:start -->", "<!-- testnet:end -->"];
  const [from, to] = [readme.indexOf(start) + start.length, readme.indexOf(end)];
  if (from < start.length || to < from) throw new Error("README.md has no place marked for the testnet line");
  writeFileSync(root("README.md"), `${readme.slice(0, from)}\n${testnetLine(evidence)}\n${readme.slice(to)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  writePages(loadEvidence());
  console.log("Written: docs/index.html, docs/TESTNET.md and the testnet line of README.md");
}
