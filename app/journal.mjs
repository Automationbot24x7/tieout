// The journal: every money movement the lockbox recorded, in order, and the
// running hash the contract keeps of it.
//
// next = sha256(previous[32] || entry[8] || kind[1] || reference[8] || amount[16] || applied[16])
//
// 81 bytes, big-endian. `reference` is the invoice for a receipt, the receipt
// for a refund, zero otherwise. `applied` is the part of a receipt that went
// to its invoice (the rest is credit), zero for other kinds.
import { createHash } from "node:crypto";
import { i128, u64 } from "./address.mjs";

export const KINDS = {
  1: "pay-link receipt",
  2: "invoice-address receipt",
  3: "released receipt",
  4: "refund",
  5: "sweep",
  6: "parked",
  7: "clawback booked",
  8: "clawback covered",
};
const RAIL_KIND = { PayLink: 1, InvoiceAddress: 2, Released: 3 };

/** One step of the hash chain. */
export function nextHash(previous, entry, kind, reference, amount, applied) {
  if (!(Number(kind) in KINDS)) throw new Error(`unknown journal kind ${kind}`);
  const input = Buffer.concat([previous, u64(entry), Buffer.from([Number(kind)]), u64(reference), i128(amount), i128(applied)]);
  if (input.length !== 81) throw new Error("journal input must be 81 bytes");
  return createHash("sha256").update(input).digest();
}

/** The hash after all `entries`, starting from 32 zero bytes. */
export function journalHash(entries) {
  let h = Buffer.alloc(32);
  for (const e of entries) h = nextHash(h, e.entry, e.kind, e.reference, e.amount, e.applied);
  return h;
}

/** Entries as stored in evidence/testnet.json (integers as strings), ready to hash. */
export function journalFromRecord(recorded) {
  return recorded.map((j) => ({
    entry: BigInt(j.entry), kind: Number(j.kind), reference: BigInt(j.reference),
    amount: BigInt(j.amount), applied: BigInt(j.applied),
  }));
}

/**
 * Rebuilds the journal from the lockbox's own events (already decoded to
 * plain values). Events that are not money movements are ignored.
 */
export function journalFromEvents(events) {
  const entries = [];
  const add = (d, kind, reference, applied = 0n) =>
    entries.push({ entry: BigInt(d.entry), kind, reference: BigInt(reference), amount: BigInt(d.amount), applied: BigInt(applied) });
  for (const ev of events) {
    const [name, topic] = ev.topics;
    const d = ev.data ?? {};
    if (name === "received") add(d, RAIL_KIND[Array.isArray(d.rail) ? d.rail[0] : d.rail], topic, d.applied);
    else if (name === "refunded") add(d, 4, topic);
    else if (name === "swept") add(d, 5, 0n);
    else if (name === "parked") add(d, 6, 0n);
    else if (name === "shortfall_booked") add(d, 7, 0n);
    else if (name === "covered") add(d, 8, 0n);
  }
  entries.sort((a, b) => (a.entry < b.entry ? -1 : 1));
  entries.forEach((e, i) => {
    if (e.entry !== BigInt(i + 1)) throw new Error(`journal entry ${i + 1} is missing from the events`);
  });
  return entries;
}

/**
 * The books the journal implies, for comparison with the contract's.
 *
 * `parked` here is parked plus reserved. Proposing a release only moves money
 * between those two and moves no money, so it has no journal entry; with no
 * proposal waiting, which `close` requires, the two are the same number.
 */
export function balances(entries) {
  const b = { applied: 0n, credits: 0n, parked: 0n, shortfall: 0n, swept: 0n, receipts: 0n };
  for (const e of entries) {
    if (e.kind <= 3) {
      b.applied += e.applied;
      b.credits += e.amount - e.applied;
      b.receipts += 1n;
      if (e.kind === 3) b.parked -= e.amount;
    } else if (e.kind === 4) b.credits -= e.amount;
    else if (e.kind === 5) { b.applied -= e.amount; b.swept += e.amount; }
    else if (e.kind === 6) b.parked += e.amount;
    else if (e.kind === 7) b.shortfall += e.amount;
    else if (e.kind === 8) b.shortfall -= e.amount;
  }
  return b;
}

/**
 * The journal as balanced double-entry lines. Every entry debits and credits
 * the same amount, so the file ties out by construction and an importer can
 * check it.
 */
export function journalCsv(entries, decimals = 7) {
  const money = (n) => {
    const s = n.toString().padStart(decimals + 1, "0");
    return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
  };
  const rows = [["entry", "kind", "reference", "account", "debit", "credit"]];
  const line = (e, account, debit, credit) =>
    rows.push([e.entry, KINDS[e.kind], e.reference, account, debit ? money(debit) : "", credit ? money(credit) : ""]);
  for (const e of entries) {
    const credit = e.amount - e.applied;
    if (e.kind <= 2) {
      line(e, "Cash in lockbox", e.amount, 0n);
      if (e.applied > 0n) line(e, "Accounts receivable", 0n, e.applied);
      if (credit > 0n) line(e, "Customer credits", 0n, credit);
    } else if (e.kind === 3) {
      line(e, "Unapplied cash", e.amount, 0n);
      line(e, "Accounts receivable", 0n, e.amount);
    } else if (e.kind === 4) {
      line(e, "Customer credits", e.amount, 0n);
      line(e, "Cash in lockbox", 0n, e.amount);
    } else if (e.kind === 5) {
      line(e, "Treasury", e.amount, 0n);
      line(e, "Cash in lockbox", 0n, e.amount);
    } else if (e.kind === 6) {
      line(e, "Cash in lockbox", e.amount, 0n);
      line(e, "Unapplied cash", 0n, e.amount);
    } else if (e.kind === 7) {
      line(e, "Clawed back by issuer", e.amount, 0n);
      line(e, "Cash in lockbox", 0n, e.amount);
    } else if (e.kind === 8) {
      line(e, "Cash in lockbox", e.amount, 0n);
      line(e, "Clawed back by issuer", 0n, e.amount);
    }
  }
  return rows.map((r) => r.join(",")).join("\n") + "\n";
}
