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
const xlm = (stroops) => (Number(stroops) / 1e7).toFixed(4);

export function buildPage(evidence) {
  const template = readFileSync(new URL("./page.template.html", import.meta.url), "utf8");
  const data = JSON.stringify(evidence).replaceAll("<", "\\u003c");
  mkdirSync(root("docs/wasm/"), { recursive: true });
  writeFileSync(root("docs/index.html"), template.replace("__EVIDENCE__", () => data));
  // The page's playground uploads these itself if testnet has been reset and
  // the code is no longer there.
  for (const name of ["tieout", "collector"]) copyFileSync(root(`wasm/${name}.wasm`), root(`docs/wasm/${name}.wasm`));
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
    `| Lockbox code, sha256 of \`wasm/tieout.wasm\` | \`${c.lockbox_code}\` |`,
    `| Collector code, sha256 of \`wasm/collector.wasm\` | \`${c.collector_code}\` |`,
    ...(life ? [`| Storage paid until | ledger ${life.until_ledger}, about ${life.days} days after the run |`] : []),
    "",
    "The transactions that carry the main claims:",
    "",
    `- ${link("transfer", "A plain transfer of 500 TUSD to an invoice address with nothing deployed there")}, then ` +
      `${link("collect_first", "a stranger collects it")} into the right invoice with no signature from seller or buyer.`,
    `- ${link("collect_again", "A second part payment to the same address")} is collected through the collector already there.`,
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
