// Builds what is generated from the recorded run: docs/index.html (one static
// file with the record embedded, which also checks the live lockbox from the
// reader's browser) and the testnet section of README.md.
//
//   npm run page
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadEvidence } from "./evidence.mjs";

const root = (path) => new URL(`../${path}`, import.meta.url);
const tx = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const contract = (id) => `https://stellar.expert/explorer/testnet/contract/${id}`;
const account = (id) => `https://stellar.expert/explorer/testnet/account/${id}`;
const xlm = (stroops) => (Number(stroops) / 1e7).toFixed(Number(stroops) < 1000 ? 5 : 4);

export function buildPage(evidence) {
  const template = readFileSync(new URL("./page.template.html", import.meta.url), "utf8");
  const data = JSON.stringify(evidence).replaceAll("<", "\\u003c");
  mkdirSync(root("docs/wasm/"), { recursive: true });
  writeFileSync(root("docs/index.html"), template.replace("__EVIDENCE__", () => data));
  // The page's playground uploads these itself if testnet has been reset and
  // the code is no longer there.
  for (const name of ["tieout", "collector", "gateway"]) copyFileSync(root(`wasm/${name}.wasm`), root(`docs/wasm/${name}.wasm`));
  // The invoice page is static and is told a lockbox in its address. The one
  // thing it cannot be told that way is where the gateway is.
  writeFileSync(root("docs/deployed.json"), JSON.stringify({ gateway: evidence.contracts.gateway ?? null }) + "\n");
}

/** The README's testnet section, as Markdown. */
export function testnetSection(e) {
  const c = e.contracts;
  const step = (key) => e.steps.find((s) => s.key === key);
  const link = (key, text) => (step(key) ? `[${text}](${tx(step(key).tx)})` : text);
  const refusedOnChain = e.refused.filter((r) => r.hash);
  const cost = (key, what) => (step(key) ? `| ${what} | ${xlm(step(key).fee_stroops)} |` : null);
  const life = e.lifetime;
  return [
    `Recorded ${e.created.slice(0, 10)}: ${e.steps.length} transactions, ${e.refused.length} refused attempts, ` +
      `${e.checks.length} checks. The full list with links is in [evidence/testnet.json](evidence/testnet.json) and on the ` +
      `[status page](docs/index.html).`,
    "",
    "| What | Where |",
    "|---|---|",
    `| Lockbox | [\`${c.lockbox}\`](${contract(c.lockbox)}) |`,
    `| Test dollar (TUSD) | [\`${c.token}\`](${contract(c.token)}) |`,
    `| Pooled payer (demo wallet) | [\`${c.pooled_payer}\`](${contract(c.pooled_payer)}) |`,
    ...(c.gateway ? [`| Gateway for pay-in accounts | [\`${c.gateway}\`](${contract(c.gateway)}) |`] : []),
    ...(e.payin ? [`| Pay-in account of invoice ${e.payin.invoice} | [\`${e.payin.account}\`](${account(e.payin.account)}) |`] : []),
    `| Lockbox code, sha256 of \`wasm/tieout.wasm\` | \`${c.lockbox_code}\` |`,
    `| Collector code, sha256 of \`wasm/collector.wasm\` | \`${c.collector_code}\` |`,
    ...(c.gateway ? [`| Gateway code, sha256 of \`wasm/gateway.wasm\` | \`${c.gateway_code}\` |`] : []),
    ...(life ? [`| Storage paid until | ledger ${life.until_ledger}, about ${life.days} days after the run |`] : []),
    "",
    "The transactions that carry the main claims:",
    "",
    `- ${link("transfer", "A plain transfer of 500 TUSD to an invoice address with nothing deployed there")}, then ` +
      `${link("collect_first", "a stranger collects it")} into the right invoice with no signature from seller or buyer.`,
    `- ${link("collect_again", "A second part payment to the same address")} is collected through the collector already there.`,
    ...(e.payin ? [`- ${link("classic_payment", "One classic payment of 150 TUSD, the kind an exchange sends")}, to an ordinary ` +
      `account that was ${link("payin_lock", "created with its key switched off")} and ${link("payin_open", "given one route")}: ` +
      `${link("forward", "a stranger forwards it")} to the invoice's address and ${link("collect_payin", "a stranger collects it")}. ` +
      `No contract was called by the payer and nobody signed for the account.`] : []),
    `- ${link("rescue", "The wrong currency sent to an invoice address")} goes back to that invoice's customer, not to the seller.`,
    `- ${link("rescue_unrecorded", "Money sent to an address for an invoice the seller never recorded")} goes back to the ` +
      `customer that address was derived for. Anyone can send it; nobody can redirect it.`,
    `- ${link("pooled_pay", "A pooled contract overpays for one of its customers")}, and ` +
      `${link("refund", "the refund")} lands at the pool's address carrying that customer's 64-bit number.`,
    `- ${link("stray", "Money sent to the lockbox itself")} is parked until ${link("propose", "the maker proposes")} and ` +
      `${link("approve", "a different key approves")}.`,
    `- ${link("clawback", "The issuer claws money back")}; nothing can leave until ${link("cover", "the shortfall is covered")}.`,
    `- ${link("close", "The seller closes the period")} and the contract stores a snapshot with the journal hash ` +
      `\`${e.snapshot.journal}\`.`,
    ...(refusedOnChain.length
      ? [`- Refused on chain, with a failed transaction to show for it: ` +
          refusedOnChain.map((r) => `[${r.title.toLowerCase()}](${tx(r.hash)})`).join("; ") + "."]
      : []),
    "",
    "### What it cost",
    "",
    "Network fees actually charged in that run, in XLM. Most of each fee is rent for the storage the call creates or " +
      "renews, at testnet's current rate.",
    "",
    "| Call | Fee (XLM) |",
    "|---|---|",
    ...[
      cost("create_invoice", "Record an invoice"),
      cost("pay", "Pay by pay link"),
      cost("transfer", "Plain transfer to an invoice address (the token's fee, paid by the buyer)"),
      cost("collect_first", "Collect, first time (deploys the collector)"),
      cost("collect_again", "Collect again from the same address"),
      cost("payin_lock", "Create a pay-in account and lock it (plus 2 XLM that stay in the account, 1.5 if the token is XLM)"),
      cost("payin_open", "Open its route for 90 days"),
      cost("classic_payment", "Classic payment to a pay-in account (paid by the payer)"),
      cost("forward", "Forward from a pay-in account to the invoice address"),
      cost("pooled_pay", "Pay from a pooled contract"),
      cost("refund", "Refund a credit"),
      cost("rescue", "Send a wrong token back"),
      cost("rescue_unrecorded", "Send back money paid to an unrecorded invoice's address"),
      cost("propose", "Propose a release"),
      cost("approve", "Approve a release"),
      cost("sweep", "Sweep to the treasury"),
      cost("cover", "Cover a shortfall"),
      cost("close", "Close a period"),
    ].filter(Boolean),
    ...(e.gateway_upkeep
      ? ["", `A pay-in account's fee is the first two rows it has in the table plus what stays in the account. Separately, the gateway ` +
          "contract's own code has to be kept alive, once for everybody who uses it, and that is the dearest thing here: asked in " +
          `this run, the network quoted ${xlm(e.gateway_upkeep.code_quote.fee_stroops)} XLM for ${e.gateway_upkeep.code_quote.days} ` +
          `more days of it, about ${xlm(Number(e.gateway_upkeep.code_quote.fee_stroops) / e.gateway_upkeep.code_quote.days)} XLM a day. ` +
          `Whoever deployed it paid for the first ${e.gateway_upkeep.days} days (${xlm(e.gateway_upkeep.fee_stroops)} XLM in this run; ` +
          "code is stored once per hash, so that is small when an earlier run with the same code has already paid). After that, " +
          "opening a route tops the gateway up for the days since the last one was opened, and forwarding never pays for it."]
      : []),
    ...(life
      ? ["", `Extending storage lifetimes to ${life.days} days cost a further ` +
          `${xlm(life.transactions.reduce((a, t) => a + Number(t.fee_stroops), 0))} XLM in this run. Contract code is stored ` +
          "once per hash, so a run pays for the code's lifetime only if no earlier run with the same code has: about " +
          "200 XLM the first time, a few XLM after that."]
      : []),
  ].join("\n");
}

export function updateReadme(evidence) {
  const path = root("README.md");
  if (!existsSync(path)) return;
  const readme = readFileSync(path, "utf8");
  const [start, end] = ["<!-- testnet:start -->", "<!-- testnet:end -->"];
  const from = readme.indexOf(start);
  const to = readme.indexOf(end);
  if (from < 0 || to < 0) return;
  writeFileSync(path, `${readme.slice(0, from + start.length)}\n${testnetSection(evidence)}\n${readme.slice(to)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const evidence = loadEvidence();
  buildPage(evidence);
  updateReadme(evidence);
  console.log("Written: docs/index.html and the testnet section of README.md");
}
