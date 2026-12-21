// Offline: the journal hash chain and the accounting export, against the
// snapshot the contract stored on testnet (recorded in evidence/testnet.json).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { balances, journalCsv, journalFromEvents, journalFromRecord, journalHash, nextHash } from "../app/journal.mjs";
import { EVIDENCE_DIR, loadEvidence } from "../app/evidence.mjs";

const e = loadEvidence();
const journal = journalFromRecord(e.journal);

test("the recorded entries hash to the value the contract certified at close", () => {
  assert.equal(journalHash(journal).toString("hex"), e.snapshot.journal);
  assert.equal(journal.length, Number(e.snapshot.entries));
});

test("changing, dropping or reordering any entry changes the hash", () => {
  const certified = e.snapshot.journal;
  for (let i = 0; i < journal.length; i++) {
    const tampered = journal.map((j, n) => (n === i ? { ...j, amount: j.amount + 1n } : j));
    assert.notEqual(journalHash(tampered).toString("hex"), certified, `entry ${i + 1} amount`);
    const resplit = journal.map((j, n) => (n === i ? { ...j, applied: j.applied + 1n } : j));
    assert.notEqual(journalHash(resplit).toString("hex"), certified, `entry ${i + 1} applied part`);
    assert.notEqual(journalHash(journal.filter((_, n) => n !== i)).toString("hex"), certified, `entry ${i + 1} dropped`);
  }
  const swapped = [journal[1], journal[0], ...journal.slice(2)];
  assert.notEqual(journalHash(swapped).toString("hex"), certified);
});

test("every field of an entry is part of the hash", () => {
  const zero = Buffer.alloc(32);
  const first = nextHash(zero, 1n, 1, 1n, 10n, 10n);
  assert.equal(first.length, 32);
  assert.notDeepEqual(first, nextHash(zero, 1n, 2, 1n, 10n, 10n), "kind");
  assert.notDeepEqual(first, nextHash(zero, 1n, 1, 2n, 10n, 10n), "reference");
  assert.notDeepEqual(first, nextHash(zero, 1n, 1, 1n, 10n, 0n), "applied: the same payment booked as credit");
  assert.notDeepEqual(first, nextHash(first, 1n, 1, 1n, 10n, 10n), "previous hash");
});

test("the recorded run exercised every kind of entry", () => {
  assert.deepEqual([...new Set(journal.map((j) => j.kind))].sort(), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("balances implied by the journal equal the certified snapshot", () => {
  const b = balances(journal);
  for (const field of ["applied", "credits", "parked", "swept", "receipts"]) {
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
  for (const [entry, , , account, debit, credit] of rows) {
    perEntry.set(entry, (perEntry.get(entry) ?? 0n) + stroops(debit) - stroops(credit));
    perAccount.set(account, (perAccount.get(account) ?? 0n) + stroops(debit) - stroops(credit));
  }
  for (const [entry, net] of perEntry) assert.equal(net, 0n, `entry ${entry} debits equal credits`);
  const s = e.snapshot;
  assert.equal(perAccount.get("Treasury"), BigInt(s.swept));
  assert.equal(perAccount.get("Cash in lockbox"), BigInt(s.applied) + BigInt(s.credits) + BigInt(s.parked));
  assert.equal(-(perAccount.get("Customer credits") ?? 0n), BigInt(s.credits));
  assert.equal(-(perAccount.get("Unapplied cash") ?? 0n), BigInt(s.parked));
  assert.equal(perAccount.get("Clawed back by issuer") ?? 0n, 0n, "the clawback was covered in full");
});

test("a journal rebuilt from events refuses a gap", () => {
  const event = (entry) => ({ topics: ["swept"], data: { amount: 1n, entry } });
  assert.equal(journalFromEvents([event(2n), event(1n)]).length, 2, "order does not matter");
  assert.throws(() => journalFromEvents([event(1n), event(3n)]), /entry 2 is missing/);
});

test("an entry of a kind the contract does not have is refused", () => {
  assert.throws(() => nextHash(Buffer.alloc(32), 1, 9, 0, 1, 0));
  assert.throws(() => nextHash(Buffer.alloc(32), 1, 257, 0, 1, 0), "257 must not be read as kind 1");
});
