// Keeps a lockbox alive for longer: its contracts and every record it has,
// found by reading the lockbox itself.
//
// Stored state on Stellar pays rent. When that runs out it is archived: it is
// still there to be read, and whoever needs it next pays to have it back.
// Anyone may pay to extend any of it beforehand, and no key of the lockbox is
// needed. This uses a new throwaway account funded by the testnet faucet.
//
//   npm run extend                        the recorded lockbox, for 170 days
//   npm run extend -- <lockbox> [days]    any other lockbox, or fewer days
import { pathToFileURL } from "node:url";
import * as S from "@stellar/stellar-sdk";
import { deriveInvoiceAddress } from "../docs/base.js";
import { PAGE, pagesOf } from "../docs/journal.js";
import { executableOf, hex, instanceStorage, readEntries, stored } from "../docs/ledger.js";
import { PASSPHRASE, bytes, explorerTx, extendLifetime, funded, ledgerKey, money, server, u32, u64 } from "./chain.mjs";
import { loadEvidence } from "./evidence.mjs";

const LEDGERS_PER_DAY = 17_280;
/** The network lets nothing be paid for much further ahead than this. */
export const MOST_DAYS = 170;
/** How many entries one transaction extends. */
const BATCH = 100;

/** Every ledger entry a lockbox depends on, in two groups: contracts (code and instances, the large entries) and its records. */
export async function everythingOf(lockbox) {
  const [entry] = await readEntries(server, [ledgerKey.instance(lockbox)]);
  if (!entry) throw new Error(`there is no contract at ${lockbox} on testnet`);
  const kept = instanceStorage(S, entry), { token, collector_hash } = kept.get("Config"), books = kept.get("Books");
  const upTo = (last, name, id, first = 1) => Array.from({ length: Number(last) - first + 1 }, (_, i) => ledgerKey.record(lockbox, name, id(first + i)));
  const read = async (keys) => (await readEntries(server, keys)).map((e) => stored(S, e));

  const lists = upTo(Math.ceil(Number(books.invoices) / PAGE) - 1, "Invoices", u32, 0), numbers = (await read(lists)).flat();
  const invoices = numbers.map((n) => ledgerKey.record(lockbox, "Invoice", u64(n))), receipts = upTo(books.receipts, "Receipt", u64);
  const collected = (await read(invoices)).flatMap((inv, i) => (inv.collector ? [{ ...inv, invoice: numbers[i], customerId: inv.customer_id }] : []));
  const collectors = await Promise.all(collected.map((terms) => deriveInvoiceAddress(S, PASSPHRASE, lockbox, terms)));
  const released = (await read(receipts)).map(({ rail: [name, ...transfer] }) => name === "Released" && transfer).filter(Boolean);
  return {
    contracts: [
      ledgerKey.code(executableOf(entry).wasm), ledgerKey.code(hex(collector_hash)), ...[lockbox, token, ...collectors].map(ledgerKey.instance),
    ],
    records: [
      ledgerKey.balance(token, lockbox), ledgerKey.record(lockbox, "Proposals"), ...lists, ...invoices, ...receipts,
      ...upTo(pagesOf(books.entries)[0] - 1, "Journal", u32, 0), ...upTo(books.period - 1, "Snapshot", u32),
      ...released.map(([tx, index]) => ledgerKey.record(lockbox, "Released", bytes(tx), u32(index))),
    ],
  };
}

/**
 * How long entries are paid for, in words. `until` has the last ledger of
 * each, null for one that is not there, and 0 or a ledger gone by for one
 * that the network has archived.
 */
export function paidFor(until, now) {
  const there = until.filter((ledger) => ledger !== null), alive = there.filter((ledger) => ledger >= now), first = Math.min(...alive), archived = there.length - alive.length;
  return [
    alive.length ? `${archived ? `${alive.length} of ${there.length} entries are` : `all ${there.length} entries are`} paid for until ledger ${first}, about ${Math.floor((first - now) / LEDGERS_PER_DAY)} days from now` : "",
    archived ? `${archived === there.length ? "all of it" : `the other ${archived}`} the network has archived: nothing is lost, and the next call that needs ${archived === 1 ? "it" : "them"} brings ${archived === 1 ? "it" : "them"} back for a fee` : "",
  ].filter(Boolean).join("; ");
}

/** What the recorded run used besides its lockbox. */
const besides = ({ contracts: c }) => [
  ...[c.gateway_code, c.pooled_payer_code].map(ledgerKey.code), ...[c.gateway, c.pooled_payer, c.other_token].map(ledgerKey.instance),
];

/** Extends all of it, and `more`, and says what each transaction did. */
export async function extendAll(kp, lockbox, days, more = []) {
  const { contracts, records } = await everythingOf(lockbox), done = [];
  for (const [what, keys] of [["contracts", [...contracts, ...more]], ["records", records]]) {
    for (let i = 0; i < keys.length; i += BATCH) {
      const part = keys.slice(i, i + BATCH), r = await extendLifetime(kp, part, days * LEDGERS_PER_DAY);
      done.push({ what, entries: part.length, tx: r.hash, ledger: r.ledger, fee_stroops: r.fee });
    }
  }
  return { days, until_ledger: done[0].ledger + days * LEDGERS_PER_DAY, transactions: done };
}
/** The same for a recorded run and everything it used. */
export const extendRecorded = (kp, evidence, days) => extendAll(kp, evidence.contracts.lockbox, days, besides(evidence));

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const words = process.argv.slice(2), evidence = loadEvidence();
  const lockbox = words.find((w) => S.StrKey.isValidContract(w)) ?? evidence.contracts.lockbox;
  const days = Number(words.find((w) => /^\d+$/.test(w)) ?? MOST_DAYS);
  if (days < 1 || days > MOST_DAYS) {
    console.error(`Give a number of days from 1 to ${MOST_DAYS}.`);
    process.exit(2);
  }
  console.log(`Extending lockbox ${lockbox} and all it has recorded to ${days} days from now`);
  const [payer] = await funded(1);
  const { transactions } = await (lockbox === evidence.contracts.lockbox ? extendRecorded(payer, evidence, days) : extendAll(payer, lockbox, days));
  for (const t of transactions) console.log(`  ok   ${t.entries} ${t.what}, ${money(t.fee_stroops)} XLM\n       ${explorerTx(t.tx)}`);
}
