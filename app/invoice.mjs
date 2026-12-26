// One invoice as its buyer would check it before paying: read from the
// lockbox on testnet and verified, not trusted. Read-only, no keys.
//
//   npm run invoice                       invoice 2 of the recorded lockbox, paid by a plain transfer
//   npm run invoice -- 5                  another invoice of the recorded lockbox
//   npm run invoice -- <lockbox C...> 3   any lockbox
//   npm run invoice -- "<link>"           the invoice a link leads to
//
// The page docs/pay.html shows the same thing and lets a wallet pay it.
import { pathToFileURL } from "node:url";
import * as S from "@stellar/stellar-sdk";
import { cleared, explain, isNumber } from "../docs/invoice.js";
import { createPayIn, when } from "../docs/payin.js";
import { fromUnits } from "../docs/base.js";
import { loadEvidence } from "./evidence.mjs";
import { explorerContract, invoiceDesk } from "./chain.mjs";

/**
 * What its buyer should know about an invoice, as lines of text, and whether
 * every comparison was made and passed. Only then is its address among them,
 * as on the page. `named` is a pay-in address that came with the link.
 */
export async function report(desk, { lockbox, number, made = null, payin = null, named = null }) {
  const inv = await desk.load(lockbox, number), checks = await desk.check(inv, { made }), passed = cleared(checks);
  const lines = [`Invoice ${inv.number}   ${inv.state}\n`], money = (n) => `${fromUnits(n)} ${inv.token.symbol}`;
  const term = (name, value) => lines.push(`  ${name.padEnd(12)} ${value}`);
  const each = (c) => lines.push(`  ${(c.pass === false ? "DIFF" : c.mark).padEnd(4)}  ${c.title}\n        ${c.detail}`);
  lines.push(passed ? "Every comparison below passed. The line marked \"read\" reports what the lockbox says; the one marked \"you\" is yours to check.\n"
    : checks.some((c) => c.pass === false) ? "A check FAILED. Do not pay this invoice. Its address is not given here.\n"
      : "A check could not be made: see the line marked \"unchecked\". Do not pay this invoice until it can. The seller's own link names the transaction it needs.\n");

  term("invoiced", money(inv.amount));
  if (inv.credited > 0n) term("taken off", `${money(inv.credited)} since, by the seller`);
  term("booked", money(inv.paid));
  if (inv.waiting > 0n) term("waiting", `${money(inv.waiting)} at the address, not yet collected`);
  term("still due", money(inv.outstanding));
  if (passed) term(inv.outstanding > 0n ? "pay to" : "address", inv.address);
  term("token", inv.token.issuer ? `${inv.token.symbol}, issued by ${inv.token.issuer}` : inv.token.symbol);
  term("refunds to", `${inv.customer}${inv.customerId === null ? "" : `, customer number ${inv.customerId}`}`);
  term("lockbox", `${inv.lockbox}\n               ${explorerContract(inv.lockbox)}\n`);
  checks.forEach(each);

  // Ordinary accounts that pass money on to this invoice, for payers who can
  // only send an ordinary payment. Anyone can list an account here, so each
  // is checked, and one that fails is reported but is not the invoice's fault.
  if (payin && inv.token.builtIn) {
    try {
      const newest = await payin.find(inv);
      const listed = await payin.openings(inv).then((more) => more()).catch(() => void lines.push("\n  Which other pay-in accounts it has been given this week could not be looked up."));
      const accounts = [...new Set([named, newest, ...(listed ?? [])].filter(Boolean))], lanes = await payin.lanes(inv, accounts);
      for (const account of accounts) {
        const lane = lanes.find((l) => l.account === account), found = account === named || account === newest ? await payin.check(account, inv) : null;
        if (found || lane?.held > 0n || lane?.stranded > 0n) lines.push(`\n  pay-in address  ${account}`);
        if (found) lines.push(`                  ${found.every((c) => c.pass === true) ? "passes every check: an ordinary payment to it can only end up at this invoice" : "TURNED DOWN: do not pay it"}`);
        found?.forEach(each);
        // Money already in the account is worth saying whatever the checks found: anyone can pass it on.
        if (lane?.held > 0n) lines.push(`  read  It holds ${money(lane.held)} that has not been passed on. Anyone can call forward(${account}) on ${payin.gateway}, before about ${when(lane.until)}.`);
        if (lane?.stranded > 0n) lines.push(`  read  ${money(lane.stranded)} is in this account, ${lane.why}. Nobody can move it.`);
      }
    } catch (err) {
      lines.push(`\n  pay-in addresses could not be read: ${explain(err)}`);
    }
  }
  return { lines, passed };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const words = process.argv.slice(2), recorded = loadEvidence().contracts;
  const link = words.filter((w) => URL.canParse(w)).map((w) => new URL(w).searchParams)[0];
  /** What was asked for: by name in a link, or whichever word has the right shape. */
  const given = (name, fits) => (link ? [link.get(name) ?? ""] : words).find(fits);
  const lockbox = given("lockbox", (w) => /^C[A-Z2-7]{55}$/.test(w)) ?? (link ? "" : recorded.lockbox);
  const number = given("invoice", isNumber) ?? (link ? "" : "2");
  if (!lockbox || !number) {
    console.log("That link does not name a lockbox and an invoice.");
    process.exit(2);
  }
  // The transaction that created the lockbox. If nothing names it, it is looked for among the seller's own.
  const made = given("made", (w) => /^[0-9a-f]{64}$/.test(w)) ?? (lockbox === recorded.lockbox ? recorded.lockbox_tx : null);
  const desk = invoiceDesk(), payin = recorded.gateway ? createPayIn(S, desk, { gateway: recorded.gateway, loadWasm: desk.loadWasm }) : null;
  try {
    const { lines, passed } = await report(desk, { lockbox, number, made, payin, named: given("payin", S.StrKey.isValidEd25519PublicKey) });
    console.log(lines.join("\n"));
    process.exitCode = passed ? 0 : 1;
  } catch (err) {
    console.log(`Invoice ${number} of ${lockbox} cannot be read. ${explain(err)}`);
    process.exitCode = 2;
  }
}
