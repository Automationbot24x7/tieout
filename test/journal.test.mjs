// Offline: the journal hash chain and the accounting export, against the
// snapshot the contract stored on testnet (recorded in evidence/testnet.json).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as S from "@stellar/stellar-sdk";
import {
  KINDS, PAGE, balances, entriesIn, eventReader, journalCsv, journalFromRecord, journalHash, nextHash, pagesOf, readJournal,
} from "../docs/journal.js";
import { be } from "../docs/base.js";
import { EVIDENCE_DIR, loadEvidence } from "../app/evidence.mjs";
import { C, G, Network } from "./model.mjs";

const e = loadEvidence();
const journal = journalFromRecord(e.journal);

test("the recorded entries hash to the value the contract certified at close", async () => {
  assert.equal(await journalHash(journal), e.snapshot.journal);
  assert.equal(journal.length, Number(e.snapshot.entries));
});

test("changing, dropping or reordering any entry changes the hash", async () => {
  const certified = e.snapshot.journal;
  for (let i = 0; i < journal.length; i++) {
    const tampered = journal.map((j, n) => (n === i ? { ...j, amount: j.amount + 1n } : j));
    assert.notEqual(await journalHash(tampered), certified, `entry ${i + 1} amount`);
    const resplit = journal.map((j, n) => (n === i ? { ...j, applied: j.applied + 1n } : j));
    assert.notEqual(await journalHash(resplit), certified, `entry ${i + 1} applied part`);
    assert.notEqual(await journalHash(journal.filter((_, n) => n !== i)), certified, `entry ${i + 1} dropped`);
  }
  const swapped = [journal[1], journal[0], ...journal.slice(2)];
  assert.notEqual(await journalHash(swapped), certified);
});

test("every field of an entry is part of the hash", async () => {
  const zero = new Uint8Array(32), entry = { entry: 1n, kind: 1, reference: 1n, amount: 10n, applied: 10n, time: 5n };
  const first = await nextHash(zero, entry);
  assert.equal(first.length, 32);
  for (const [field, other] of Object.entries({ entry: 2n, kind: 2, reference: 2n, amount: 11n, applied: 0n, time: 6n })) {
    assert.notDeepEqual(first, await nextHash(zero, { ...entry, [field]: other }), field);
  }
  assert.notDeepEqual(first, await nextHash(first, entry), "previous hash");
  await assert.rejects(nextHash(first.slice(1), entry), /32 bytes/);
});

test("the recorded run exercised every kind of entry", () => {
  assert.deepEqual([...new Set(journal.map((j) => j.kind))].sort(), Object.keys(KINDS).map(Number));
});

test("balances implied by the journal equal the certified snapshot", () => {
  const b = balances(journal);
  for (const field of ["applied", "credits", "parked", "swept", "given_back", "receipts"]) {
    assert.equal(b[field], BigInt(e.snapshot[field]), field);
  }
  assert.equal(b.shortfall, 0n, "a period cannot close with a shortfall");
});

test("the accounting export balances, entry by entry and in total", () => {
  const csv = journalCsv(journal);
  assert.equal(csv, readFileSync(new URL("journal.csv", EVIDENCE_DIR), "utf8"), "evidence/journal.csv is current");
  const rows = csv.trim().split("\n").slice(1).map((r) => r.split(","));
  const stroops = (s) => (s ? BigInt(s.replace(".", "")) : 0n);
  const perEntry = new Map();
  const perAccount = new Map();
  for (const [entry, , , , account, debit, credit] of rows) {
    perEntry.set(entry, (perEntry.get(entry) ?? 0n) + stroops(debit) - stroops(credit));
    perAccount.set(account, (perAccount.get(account) ?? 0n) + stroops(debit) - stroops(credit));
  }
  for (const [entry, net] of perEntry) assert.equal(net, 0n, `entry ${entry} debits equal credits`);
  assert.ok(rows.every((r) => /^20\d\d-\d\d-\d\d \d\d:\d\d:\d\d$/.test(r[1]) && /^[0-9a-f]{64}$/.test(r[7])), "each line says when it was made, and in which transaction");
  const s = e.snapshot;
  assert.equal(perAccount.get("Treasury"), BigInt(s.swept));
  assert.equal(perAccount.get("Cash in lockbox"), BigInt(s.applied) + BigInt(s.credits) + BigInt(s.parked));
  assert.equal(-(perAccount.get("Customer credits") ?? 0n), BigInt(s.credits));
  assert.equal(-(perAccount.get("Unapplied cash") ?? 0n), BigInt(s.parked));
  assert.equal(perAccount.get("Clawed back by issuer") ?? 0n, 0n, "the clawback was covered in full");
  assert.equal(-perAccount.get("Seller's wallet"), BigInt(s.given_back), "what credit notes gave back came out of the seller's own wallet");
  assert.equal(-perAccount.get("Accounts receivable"), BigInt(s.applied) + BigInt(s.swept) - BigInt(s.given_back), "and is no longer what invoices were paid");
});

test("what is more than was due is booked as owed to the customer, whichever way it came", () => {
  for (const kind of [1, 2]) {
    const lines = journalCsv([{ entry: 1n, kind, reference: 7n, amount: 130n, applied: 100n, time: 1_800_000_000n }]).trim().split("\n").slice(1);
    assert.deepEqual(lines.map((line) => line.split(",").slice(4, 7)), [["Cash in lockbox", "0.0000130", ""], ["Accounts receivable", "", "0.0000100"], ["Customer credits", "", "0.0000030"]]);
  }
});

test("a record of the journal is taken apart as the contract puts it together", async () => {
  const source = readFileSync(new URL("../contracts/tieout/src/lib.rs", import.meta.url), "utf8");
  assert.equal(Number(/^const PAGE: u64 = (\d+);$/m.exec(source)[1]), PAGE);
  // 120 entries: two pages that are full, and one with twenty.
  const all = Array.from({ length: 120 }, (_, i) => ({ entry: BigInt(i + 1), kind: 1 + (i % 9), reference: BigInt(i) << 40n, amount: BigInt(i + 1) << 90n, applied: BigInt(i), time: 1_800_000_000n + BigInt(i) }));
  const page = (n) => Buffer.concat(all.slice(n * PAGE, (n + 1) * PAGE).map((x) => Buffer.concat([be(x.kind, 1), be(x.reference, 8), be(x.amount, 16), be(x.applied, 16), be(x.time, 8)])));
  assert.deepEqual([pagesOf(0n), pagesOf(49n), pagesOf(50n), pagesOf(120n)], [[0, 0], [0, 49], [1, 0], [2, 20]]);
  assert.deepEqual([...entriesIn(page(0), 0), ...entriesIn(page(1), 1), ...entriesIn(page(2), 2, 20)], all);
  // The same through a lockbox in memory: what a script reads is what the contract posted, however many pages there are.
  const net = new Network(), box = net.lockbox(C(1));
  net.fund(G(10), { amount: 10n ** 12n });
  net.close();
  for (const count of [0, 49, 50, 101]) {
    while (box.books.entries < BigInt(count)) {
      net.send(G(10), C(1), 1n);
      net.call(C(1), "park");
    }
    net.close();
    const { books, entries } = await readJournal(net.sdk, new net.sdk.rpc.Server(""), C(1));
    assert.deepEqual([entries.length, books.entries, await journalHash(entries)], [count, BigInt(count), box.books.journal]);
    assert.ok(entries.every((x, i) => x.entry === BigInt(i + 1) && x.kind === 6 && x.amount === 1n));
  }
});

test("a record of the run is read back as it was, with the transaction of each entry if that is known", () => {
  const entry = { entry: 1n, kind: 3, reference: 7n, amount: 9n, applied: 4n, time: 1_800_000_000n };
  for (const x of [entry, { ...entry, tx: "ab".repeat(32) }]) {
    assert.deepEqual(journalFromRecord(JSON.parse(JSON.stringify([x], (_k, v) => (typeof v === "bigint" ? String(v) : v)))), [x]);
  }
});

test("an entry of a kind the contract does not have is refused", async () => {
  const source = readFileSync(new URL("../contracts/tieout/src/types.rs", import.meta.url), "utf8");
  assert.deepEqual([...source.matchAll(/^pub const KIND_\w+: u8 = (\d+);$/gm)].map((m) => m[1]), Object.keys(KINDS));
  for (const kind of [0, 10, 257]) await assert.rejects(nextHash(new Uint8Array(32), { entry: 1, kind, reference: 0, amount: 1, applied: 0, time: 0 }), new RegExp(`unknown journal kind ${kind}`));
});

// A public RPC server looks through ten thousand ledgers a request and says
// how far it got. Stopping at the first answer with nothing in it would lose
// everything a lockbox did after a quiet half day.
test("events are read up to the newest ledger, across stretches with nothing in them", async () => {
  const at = (ledger, n = 0) => ({
    id: `${(BigInt(ledger) << 32n) + BigInt(n)}-0`, ledger, txHash: "ab".repeat(32),
    topic: [S.nativeToScVal("swept", { type: "symbol" })], value: S.nativeToScVal(BigInt(ledger)),
  });
  let latest = 45_000;
  const all = [at(12_000), at(38_000), at(38_000, 1)];
  const asked = [];
  const server = {
    async getEvents({ startLedger, cursor }) {
      asked.push(startLedger ?? cursor);
      const after = cursor ? Number(BigInt(cursor.split("-")[0]) >> 32n) + 1 : startLedger;
      const upTo = Math.min(after + 9_999, latest);
      return {
        latestLedger: latest, cursor: `${(BigInt(upTo) << 32n) + 0xffff_ffffn}-4294967295`,
        events: all.filter((ev) => ev.ledger >= after && ev.ledger <= upTo),
      };
    },
  };
  const more = eventReader(S, server, "C".padEnd(56, "A"), 1_000);
  const first = await more();
  assert.deepEqual(first.events.map((x) => x.data), [12_000n, 38_000n, 38_000n]);
  assert.equal(first.ledger, 45_000);
  assert.equal(asked.length, 5);
  // Asked again, it goes on from there and gives only what is new.
  latest = 45_003;
  all.push(at(45_002));
  assert.deepEqual((await more()).events.map((x) => x.data), [45_002n]);
  assert.deepEqual((await more()).events, []);
});

test("events are read to just before a given ledger, and all of them", async () => {
  const event = (ledger, n) => ({ id: `${ledger}-${String(n).padStart(4, "0")}`, n, ledger, txHash: "ab".repeat(32), topic: [S.nativeToScVal("swept", { type: "symbol" })], value: S.nativeToScVal(n) });
  // More in one ledger than fits in an answer, and some in the ledger that is asked to be left out.
  const many = Array.from({ length: 2_300 }, (_, n) => event(500, n)), recent = [...many, event(599, 0), event(600, 0), event(601, 0)];
  const reading = async ({ latest = 700, all = recent, ...options } = {}) => {
    const requests = [];
    const server = {
      async getEvents({ startLedger, endLedger = Infinity, cursor, limit }) {
        requests.push(cursor ?? startLedger);
        const [ledger, n] = cursor ? [Number(BigInt(cursor.split("-")[0]) >> 32n), Number(cursor.split("-")[1])] : [startLedger, -1];
        const found = all.filter((e) => e.ledger < endLedger && e.ledger <= latest && (e.ledger > ledger || (e.ledger === ledger && e.n > n))).slice(0, limit);
        const place = found.length === limit ? [found.at(-1).ledger, found.at(-1).n] : [Math.min(latest, endLedger - 1), 4294967295];
        return { latestLedger: latest, events: found, cursor: `${BigInt(place[0]) << 32n}-${place[1]}` };
      },
    };
    const more = eventReader(S, server, "C".padEnd(56, "A"), 400, options);
    return { requests, more, found: await more() };
  };
  const whole = await reading();
  assert.deepEqual([whole.found.events.length, whole.requests.length, whole.found.ledger], [recent.length, 3, 700]);
  assert.deepEqual([(await whole.more()).events.length, whole.requests.length], [0, 4]);
  const part = await reading({ endLedger: 600 });
  assert.deepEqual([part.found.events.length, part.found.events.at(-1).ledger, part.requests.length], [2_301, 599, 3], "the later answers go past the end, and what is there is left out");
  assert.equal((await reading({ endLedger: 600, latest: 599 })).found.events.length, 2_301);
  // An answer that is full may have left something out of the very last ledger. One that ends after it has not.
  const last = await reading({ latest: 500 });
  assert.deepEqual([last.found.events.length, last.requests.length], [2_300, 3]);
  const before = await reading({ endLedger: 460, all: [...Array.from({ length: 1_000 }, (_, n) => event(450, n)), ...many] });
  assert.deepEqual([before.found.events.length, before.requests.length], [1_000, 2]);
  // A server that gets no further is not asked for ever.
  let asked = 0;
  const stuck = { getEvents: async () => ({ latestLedger: 700, events: [], cursor: `${450n << 32n}-${(asked += 1) && 0}` }) };
  assert.deepEqual([await eventReader(S, stuck, "C".padEnd(56, "A"), 400)(), asked], [{ events: [], ledger: 450 }, 2]);
});
