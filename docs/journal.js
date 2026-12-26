// The journal: every money movement a lockbox recorded, in order, and the
// running hash of it. The contract keeps both, so whoever knows a lockbox's
// address can read its journal back at any time, and see that it is whole.
//
// An entry is 49 bytes, big-endian:
//   kind[1] || reference[8] || amount[16] || applied[16] || time[8]
// and the hash after it is
//   sha256(previous hash[32] || number of the entry[8] || entry[49])
//
// `reference` is the invoice for a receipt or a credit note, the receipt for
// a refund, zero otherwise. `applied` is the part of a receipt that went to
// its invoice (the rest is credit), zero for other kinds. `time` is that of
// the ledger, in seconds.
import { hex, instanceStorage, ledgerKeys, readEntries, stored } from "./ledger.js";
import { be, sha256 } from "./base.js";

export const KINDS = {
  1: "pay-link receipt",
  2: "invoice-address receipt",
  3: "released receipt",
  4: "refund",
  5: "sweep",
  6: "parked",
  7: "clawback booked",
  8: "clawback covered",
  9: "credit note",
};

/** How many entries, and how many invoice numbers, the contract keeps in one record. `npm test` checks that it does. */
export const PAGE = 50;
const ENTRY = 49;

/** The entries in one page of the journal, as the contract keeps it: `bytes` is the record, `page` its number, from zero, and `count` how many entries it has if it is not full. */
export function entriesIn(bytes, page, count = PAGE) {
  const number = (from, length) => bytes.slice(from, from + length).reduce((n, byte) => (n << 8n) | BigInt(byte), 0n);
  return Array.from({ length: count }, (_, i) => {
    const at = i * ENTRY;
    return {
      entry: BigInt(page * PAGE + i + 1), kind: bytes[at], reference: number(at + 1, 8),
      amount: number(at + 9, 16), applied: number(at + 25, 16), time: number(at + 41, 8),
    };
  });
}

/** How many pages of the journal are full, and how many entries there are on the one after, for so many entries. */
export const pagesOf = (entries) => [Math.floor(Number(entries) / PAGE), Number(entries) % PAGE];

/**
 * A lockbox's books and its whole journal, as of one ledger. The books and
 * the page being filled are in the lockbox's instance, and a page that is
 * full is a record of its own that never changes.
 */
export async function readJournal(S, server, lockbox) {
  const key = ledgerKeys(S), kept = instanceStorage(S, (await readEntries(server, [key.instance(lockbox)]))[0]);
  const books = kept.get("Books"), [full, more] = pagesOf(books.entries);
  const pages = await readEntries(server, Array.from({ length: full }, (_, n) => key.record(lockbox, "Journal", S.nativeToScVal(n, { type: "u32" }))));
  return { books, entries: [...pages.flatMap((entry, n) => entriesIn(stored(S, entry), n)), ...entriesIn(kept.get("Page"), full, more)] };
}

/** One step of the hash chain. */
export async function nextHash(previous, { entry, kind, reference, amount, applied, time }) {
  if (!(Number(kind) in KINDS)) throw new Error(`unknown journal kind ${kind}`);
  if (previous.length !== 32) throw new Error("a journal hash is 32 bytes");
  return sha256(previous, be(entry, 8), be(kind, 1), be(reference, 8), be(amount, 16), be(applied, 16), be(time, 8));
}

/** The hash after all `entries`, in hex, starting from 32 zero bytes. */
export async function journalHash(entries) {
  let h = new Uint8Array(32);
  for (const e of entries) h = await nextHash(h, e);
  return hex(h);
}

/** Entries as stored in evidence/testnet.json (integers as strings), ready to hash. */
export function journalFromRecord(recorded) {
  return recorded.map(({ entry, kind, reference, amount, applied, time, tx }) => ({
    entry: BigInt(entry), kind: Number(kind), reference: BigInt(reference), amount: BigInt(amount), applied: BigInt(applied), time: BigInt(time),
    ...(tx ? { tx } : {}),
  }));
}

/** When an entry was made, in UTC, as a spreadsheet reads it. */
export const timeOf = ({ time }) => new Date(Number(time) * 1000).toISOString().slice(0, 19).replace("T", " ");

/**
 * The books the journal implies, for comparison with the contract's.
 *
 * `parked` here is parked plus reserved. Proposing a release only moves money
 * between those two and moves no money, so it has no journal entry; with no
 * proposal waiting, which `close` requires, the two are the same number.
 */
export function balances(entries) {
  const b = { applied: 0n, credits: 0n, parked: 0n, shortfall: 0n, swept: 0n, given_back: 0n, receipts: 0n };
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
    else if (e.kind === 9) { b.given_back += e.amount; b.credits += e.amount; b.receipts += 1n; }
  }
  return b;
}

/**
 * What an entry debits and what it credits, by kind. A receipt that paid an
 * invoice and left something over credits two accounts. And a credit note is
 * two movements: the seller pays in what it gives back, and that is then owed
 * to the customer.
 */
const ACCOUNTS = {
  1: ["Cash in lockbox", "Accounts receivable"],
  2: ["Cash in lockbox", "Accounts receivable"],
  3: ["Unapplied cash", "Accounts receivable"],
  4: ["Customer credits", "Cash in lockbox"],
  5: ["Treasury", "Cash in lockbox"],
  6: ["Cash in lockbox", "Unapplied cash"],
  7: ["Clawed back by issuer", "Cash in lockbox"],
  8: ["Cash in lockbox", "Clawed back by issuer"],
  9: ["Cash in lockbox", "Seller's wallet"],
};

/**
 * The journal as balanced double-entry lines. Every entry debits and credits
 * the same amount, so the file ties out by construction and an importer can
 * check it. The transaction, where it is known, says where an entry came
 * from: it is the server's word, and the one thing here that the contract's
 * hash does not cover.
 *
 * The lockbox's books are of money. That a credit note made an invoice
 * smaller is for the seller's own books. What is here is the part of it that
 * had been paid.
 */
export function journalCsv(entries, decimals = 7) {
  const money = (n) => {
    const s = n.toString().padStart(decimals + 1, "0");
    return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
  };
  const rows = [["entry", "time (UTC)", "kind", "reference", "account", "debit", "credit", "transaction"]];
  for (const e of entries) {
    const line = (account, debit, credit) => rows.push([e.entry, timeOf(e), KINDS[e.kind], e.reference, account, debit, credit, e.tx]);
    const [debited, credited] = ACCOUNTS[e.kind], over = e.kind <= 2 ? e.amount - e.applied : 0n;
    line(debited, money(e.amount), "");
    if (e.amount > over) line(credited, "", money(e.amount - over));
    if (over > 0n) line("Customer credits", "", money(over));
    if (e.kind === 9) {
      line("Accounts receivable", money(e.amount), "");
      line("Customer credits", "", money(e.amount));
    }
  }
  return rows.map((r) => r.join(",")).join("\n") + "\n";
}

/**
 * Reads a contract's events in order. Returns a function that gives the
 * events since it was last called and the ledger it has read up to, so a
 * page can keep following.
 *
 * One request looks through about ten thousand ledgers, half a day, and says
 * how far it got whether or not it found anything. So an answer with nothing
 * in it does not mean there is nothing more: go on until the newest ledger,
 * or, if there is an `endLedger`, until just before that one.
 */
export function eventReader(S, server, contract, startLedger, { topics, endLedger } = {}) {
  const filters = [{ type: "contract", contractIds: [contract], topics }];
  const limit = 1000;
  let reached = null;
  return async function more() {
    const found = new Map();
    // Moved on only once everything has been read: if a request fails, the next call starts over from here.
    let cursor = reached;
    for (;;) {
      const page = await server.getEvents(cursor ? { cursor, filters, limit } : { startLedger, ...(endLedger ? { endLedger } : {}), filters, limit });
      for (const ev of page.events) {
        if (endLedger && ev.ledger >= endLedger) continue;
        found.set(ev.id, {
          id: ev.id, ledger: ev.ledger, at: ev.ledgerClosedAt, tx: ev.txHash,
          topics: ev.topic.map((t) => S.scValToNative(t)), data: S.scValToNative(ev.value),
        });
      }
      const still = page.cursor === cursor;
      cursor = page.cursor;
      const ledger = Number(BigInt(cursor.split("-")[0]) >> 32n);
      const last = endLedger ? endLedger - 1 : page.latestLedger;
      if (still || ledger > last || (page.events.length < limit && ledger >= last)) {
        reached = cursor;
        return { events: [...found.values()], ledger };
      }
    }
  };
}

/** The oldest ledger whose events the network still has, about a week ago, with a little room for those it drops meanwhile. */
export const oldestKept = async (server) => (await server.getHealth()).oldestLedger + 20;

/** Every event a contract published from `startLedger` on, or from there to just before `endLedger`, decoded. */
export const eventsOf = async (S, server, contract, startLedger, options) =>
  (await eventReader(S, server, contract, startLedger, options)()).events;
