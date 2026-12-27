// The seller's desk, offline: what it makes of money that came with no
// explanation, and of dust, and what it keeps of what is not on chain. The
// rest of it runs on testnet, in `npm run seller`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { USDC } from "../docs/currency.js";
import { MAX_BATCH, MAX_RECORDS, arrived, createSellerDesk, creditNote, searchBack, suggest, unexplained, worthCollecting } from "../docs/desk.js";
import { createInvoiceDesk } from "../docs/invoice.js";
import { ledgerKeys } from "../docs/ledger.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const [A, B] = [1, 2].map((n) => S.Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey());

test("the desk sends as many invoices at a time as the contract takes", () => {
  const source = read("contracts/tieout/src/lib.rs");
  assert.equal(Number(/MAX_RECORDS: u32 = (\d+)/.exec(source)[1]), MAX_RECORDS);
  assert.equal(Number(/MAX_BATCH: u32 = (\d+)/.exec(source)[1]), MAX_BATCH);
});

/** What a browser keeps. */
function memory() {
  const shelf = new Map();
  return { get: (k, fallback) => JSON.parse(shelf.get(k) ?? "null") ?? fallback, set: (k, v) => shelf.set(k, JSON.stringify(v)) };
}
const lockbox = S.StrKey.encodeContract(Buffer.alloc(32, 9));

/** A desk over a ledger made up here: one lockbox, and the invoices put into `invoices` by number. `prepare` stands in for the network's answer to a call. */
function madeUp({ invoices = new Map(), prepare = async () => "unsigned" } = {}) {
  const key = ledgerKeys(S), name = (k) => k.toXDR("base64");
  const own = (storage) => ({ instance: { storage: Object.entries(storage).map(([k, v]) => ({ key: S.nativeToScVal([k]), val: S.nativeToScVal(v) })) } });
  const parties = { seller: A, treasury: A, maker: A, checker: B, token: S.StrKey.encodeContract(Buffer.alloc(32, 8)) };
  const entries = () => new Map([
    [name(key.instance(lockbox)), own({
      Config: { ...Object.fromEntries(Object.entries(parties).map(([k, a]) => [k, new S.Address(a)])), collector_hash: Buffer.alloc(32, 1) },
      Books: { applied: 0n, credits: 0n, parked: 0n, reserved: 0n, shortfall: 0n, swept: 0n, given_back: 0n, entries: 0n, receipts: 0n, invoices: BigInt(invoices.size), journal: Buffer.alloc(32), period: S.xdr.ScVal.scvU32(1) },
      Page: Buffer.alloc(2450),
    })],
    [name(key.record(lockbox, "Invoices", S.xdr.ScVal.scvU32(0))), S.nativeToScVal([...invoices.keys()].map(BigInt), { type: "u64" })],
    ...[...invoices].map(([n, { amount, customer }]) => [name(key.record(lockbox, "Invoice", S.nativeToScVal(BigInt(n), { type: "u64" }))),
      S.nativeToScVal({ amount, paid: 0n, credited: 0n, customer: new S.Address(customer), customer_id: null, status: ["Open"], collector: false })]),
  ]);
  const server = {
    getLedgerEntries: async (...keys) => {
      const now = entries();
      return { latestLedger: 1, entries: keys.filter((k) => now.has(name(k))).map((k) => ({ key: k, val: { value: { val: now.get(name(k)) } }, lastModifiedLedgerSeq: 1 })) };
    },
  };
  const tokenOf = async (contract) => ({ contract, symbol: "XLM", builtIn: true });
  return createSellerDesk(S, { passphrase: S.Networks.TESTNET, server, prepare, tokenOf, loadWasm: async () => new Uint8Array(), memoOnly: async () => [] });
}

test("an invoice's note is kept once the invoice is there, whether or not the answer to recording it came", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const asked = { number: 20260042n, amount: 75n, customer: A, who: "Acme Ltd", label: "INV-2026-0042", note: "Hosting" };
  const invoices = new Map(), store = memory();
  const office = madeUp({ invoices });
  const box = office.follow(lockbox, { store });
  assert.equal(await box.record(A, [asked]), "unsigned");
  assert.deepEqual((await box.read()).invoices, []);

  // It went through, and nobody was told: not this tab, nor the one opened after it was closed.
  invoices.set("20260042", asked);
  for (const desk of [box, office.follow(lockbox, { store })]) {
    assert.deepEqual((await desk.read()).invoices.map((i) => [i.number, i.label, i.note, i.who]), [[20260042n, "INV-2026-0042", "Hosting", "Acme Ltd"]]);
  }

  // A note goes with the terms it was written for, not with whatever is recorded under the number.
  for (const change of [{ amount: 76n }, { customer: B }]) {
    const other = office.follow(lockbox);
    await other.record(A, [{ ...asked, ...change }]);
    assert.deepEqual((await other.read()).invoices.map((i) => i.label + i.note), [""]);
  }

  // The note of one that was never sent is not kept for longer than it could still have been.
  const gone = new Map(), late = madeUp({ invoices: gone }).follow(lockbox, { store: memory() });
  await late.record(A, [asked]);
  t.mock.timers.tick(599_000);
  await late.read();
  t.mock.timers.tick(2_000);
  await late.read();
  gone.set("20260042", asked);
  assert.deepEqual((await late.read()).invoices.map((i) => i.label + i.note), [""]);
});

test("a customer can have two addresses, and an address two names: what was said last counts, and nothing said before is lost", async () => {
  const invoices = new Map([["1", { amount: 5n, customer: A }], ["2", { amount: 5n, customer: B }]]), store = memory(), office = madeUp({ invoices });
  const [one, other] = [office.follow(lockbox, { store }), office.follow(lockbox, { store })];
  const said = async (desk) => { const { invoices, names } = await desk.read(); return [invoices.map((i) => i.who), names]; };
  one.keep([{ who: "Acme Ltd", customer: A }]);
  assert.deepEqual(await said(one), [["Acme Ltd", ""], { "Acme Ltd": A }]);
  // They moved to another wallet. What was invoiced to the first is still theirs.
  other.keep([{ who: "ACME  ltd", customer: B }]);
  one.keep([]);
  for (const desk of [one, other, office.follow(lockbox, { store })]) assert.deepEqual(await said(desk), [["Acme Ltd", "ACME  ltd"], { "ACME  ltd": B }]);
  // And back; and a list calls them something else, which is as good a name for the same address.
  one.keep([{ who: "Acme Ltd", customer: A }, { who: "Acme (London)", customer: A }]);
  other.keep([]);
  for (const desk of [one, other]) assert.deepEqual(await said(desk), [["Acme (London)", "ACME  ltd"], { "Acme Ltd": A, "Acme (London)": A }]);
  // The same where nothing can be kept.
  const alone = office.follow(lockbox);
  for (const [who, customer] of [["Acme", A], ["acme", B], ["Acme", A]]) alone.keep([{ who, customer }]);
  assert.deepEqual(await said(alone), [["Acme", "acme"], { Acme: A }]);
});

test("two tabs on one desk do not lose each other's notes and names", () => {
  const store = memory();
  const office = createSellerDesk(S, createInvoiceDesk(S, { rpcUrl: "https://offline.invalid", loadWasm: async () => new Uint8Array() }));
  store.set(`tieout:desk:${lockbox}`, { about: [["1", { label: "", note: "first" }]], names: [[`acme ${A}`, { name: "Acme", address: A }]], lanes: [], cited: [], made: null, upTo: 5, searched: 5, gaps: [], dust: "0" });
  const [one, other] = [office.follow(lockbox, { store }), office.follow(lockbox, { store })];
  const kept = () => {
    const { about, names, upTo } = store.get(`tieout:desk:${lockbox}`);
    return [about.map(([n, { label, note }]) => `${n} ${label} ${note}`.replace(/ +/g, " ").trim()).sort(), names.map(([, { name, address }]) => `${name} ${address === A ? "A" : "B"}`).sort(), upTo];
  };
  one.keep([{ number: 2n, note: "from one" }, { who: "Globex", customer: A }]);
  other.keep([{ number: 3n, label: "INV-3", note: "from the other", who: "Initech", customer: B }]);
  one.keep([{ number: 1n, note: "changed" }]);
  other.keep([{ number: 4n, label: "", note: "" }]);
  assert.deepEqual(kept(), [["1 changed", "2 from one", "3 INV-3 from the other"], ["Acme A", "Globex A", "Initech B"], 5]);
  // Whoever said something last has the last word, whichever tab saves after that. A name is the same however it is written.
  other.keep([{ number: 1n, note: "changed again", who: "ACME", customer: A }]);
  one.keep([{ number: 5n }]);
  assert.deepEqual(kept(), [["1 changed again", "2 from one", "3 INV-3 from the other"], ["ACME A", "Globex A", "Initech B"], 5]);
});

test("money is unexplained only if no event of the lockbox accounts for its transfer", () => {
  let at = 0;
  const id = () => String(++at).padStart(19, "0");
  const moved = (tx, from, amount) => ({ id: id(), tx, from, amount, reference: null });
  const event = (tx, name, topic, data) => ({ id: id(), tx, topics: [name, topic], data });
  const received = (tx, amount, rail = "InvoiceAddress", credit = 0n) => event(tx, "received", 1n, { rail: [rail], amount, credit });
  const left = (...published) => unexplained(published.filter((x) => !x.topics).reverse(), published.filter((x) => x.topics).reverse(), "TOKEN").map((t) => `${t.from} ${t.index}: ${t.amount}`);

  assert.deepEqual(left(moved("pay", "A", 100n), received("pay", 100n, "PayLink"), moved("stray", "B", 250n)), ["B 0: 250"]);
  assert.deepEqual(left(moved("rescue", "C", 9n), event("rescue", "rescued", 3n, { token: "TOKEN", amount: 9n })), []);
  // What the seller brings back from the treasury for a credit note is booked as that.
  assert.deepEqual(left(moved("note", "seller", 40n), event("note", "returned", undefined, { amount: 40n }), event("note", "credit_note", 3n, { credit: 40n })), []);
  // Another token's rescue, a release, and a credit note for what nobody had paid yet bring nothing in: a transfer in the same transaction is something else.
  assert.deepEqual(left(moved("x", "B", 3n), event("x", "rescued", 3n, { token: "EURO", amount: 3n }), moved("y", "B", 11n), received("y", 11n, "Released", 4n)), ["B 0: 3", "B 0: 11"]);
  assert.deepEqual(left(moved("z", "B", 12n), event("z", "credit_note", 3n, { credit: 0n })), ["B 0: 12"]);
  // An event whose transfer is not on the list takes away nobody else's.
  assert.deepEqual(left(received("lost", 5n), moved("w", "B", 13n)), ["B 0: 13"]);

  // Two of the same amount in one transaction: the one next to its event is the one it is about, and the other is what nobody has explained.
  assert.deepEqual(left(moved("t", "stray", 7n), moved("t", "address", 7n), received("t", 7n)), ["stray 0: 7"]);
  assert.deepEqual(left(moved("t", "address", 7n), received("t", 7n), moved("t", "stray", 7n)), ["stray 1: 7"]);

  // Whoever covers a shortfall signs for a sum, of which some may go back. The transfer just before the event is the cover, and one the
  // same account made earlier is not: taking that one for it would leave the cover looking like money to be released.
  const cover = (from, amount) => event("c", "covered", from, { amount });
  assert.deepEqual(left(moved("c", "A", 1n), moved("c", "A", 500_000n), cover("A", 1n)), ["A 0: 1"]);
  assert.deepEqual(left(moved("c", "A", 40n), moved("c", "B", 60n), cover("B", 40n)), ["A 0: 40"]);
});

test("the search for a transfer goes back from the newest ledger, in stretches the server can manage, and over none twice", async () => {
  const asked = [];
  const gaps = [[1_000, 40_000]];
  // The transfer looked for is in ledger 31,000, and the server gives up on anything over 3,000 ledgers.
  const look = async (from, before) => {
    if (before - from > 3_000) throw new Error("[-32001] request exceeded processing limit threshold");
    asked.push([from, before]);
    return from <= 31_000 && 31_000 < before;
  };
  await searchBack(gaps, { first: 1, look });
  assert.equal(asked[0][1], 40_000);
  asked.slice(1).forEach(([, before], i) => assert.equal(before, asked[i][0]));
  const [lowest] = asked.at(-1);
  assert.ok(lowest <= 31_000 && lowest > 25_000);
  assert.deepEqual(gaps, [[1_000, lowest]], "what is below is left for when it is needed");

  // Something newer came: that is searched first, and then on from where it stopped.
  gaps.push([40_000, 40_100]);
  asked.length = 0;
  await searchBack(gaps, { first: 20_000, look: async (from, before) => { asked.push([from, before]); return false; } });
  assert.deepEqual(asked.slice(0, 2).map(([, before]) => before), [40_100, lowest]);
  assert.equal(asked.at(-1)[0], 20_000, "and not beyond what the network keeps");
  assert.deepEqual(gaps, []);
});

test("a search takes longer steps for as long as the server manages them", async () => {
  const steps = [];
  await searchBack([[1, 100_001]], { first: 1, look: async (from, before) => void steps.push(before - from) });
  assert.deepEqual(steps, [2_000, 4_000, ...Array(11).fill(8_000), 6_000]);
});

test("a search stops when its time is up, and when the server fails for another reason", async () => {
  let time = 0;
  const gaps = [[0, 100_000]];
  await searchBack(gaps, { first: 1, clock: () => time, look: async () => { time += 4_000; return false; } });
  assert.equal(time, 8_000);
  assert.equal(gaps.length, 1);
  const before = structuredClone(gaps), tried = [];
  await assert.rejects(searchBack(gaps, { first: 1, look: async (from, to) => { tried.push(to - from); throw new Error("no such host"); } }), /no such host/);
  assert.deepEqual([gaps, tried], [before, [2_000, 1_000, 500, 250, 125]]);
});

test("dust is not collected without being asked for", () => {
  const invoice = (amount, due, waiting, held = 0n) => ({ amount, due, waiting, lanes: held ? [{ held }] : [] });
  assert.equal(arrived(invoice(100n, 100n, 3n, 4n)), 7n);
  assert.ok(!worthCollecting(invoice(1000n, 1000n, 0n)), "nothing there");
  assert.ok(!worthCollecting(invoice(1000n, 1000n, 9n)), "under a hundredth");
  assert.ok(worthCollecting(invoice(1000n, 1000n, 10n)), "a hundredth");
  assert.ok(worthCollecting(invoice(1000n, 1000n, 5n, 5n)), "counting what is in a pay-in account");
  assert.ok(worthCollecting(invoice(1000n, 2n, 2n)), "the last of what was due");
  assert.ok(!worthCollecting(invoice(1000n, 0n, 2n)), "a speck on a paid invoice");
  assert.ok(!worthCollecting({ ...invoice(1000n, 1000n, 1000n), frozen: true }), "what nobody can move");
});

test("a credit note takes off what is still owed first, and then gives back what was paid", () => {
  const invoice = (due, paid, credited = 0n, status = "Partial") => ({ number: 7n, status, amount: due + paid + credited, due: status === "Cancelled" ? 0n : due, paid, credited });
  const says = (inv, amount) => { const { total, credit } = creditNote(inv, amount); return [total, credit]; };
  assert.deepEqual(says(invoice(60n, 40n), 60n), [60n, 0n]);
  assert.deepEqual(says(invoice(60n, 40n), 61n), [61n, 1n]);
  assert.deepEqual(says(invoice(60n, 40n), 100n), [100n, 40n]);
  assert.deepEqual(says(invoice(0n, 70n, 30n, "Paid"), 10n), [40n, 10n], "on top of an earlier one");
  assert.throws(() => says(invoice(0n, 70n, 30n, "Paid"), 71n), /^Error: That is more than the 0\.000007 there is left on invoice 7 to take off\.$/);
  // Nothing is owed on a cancelled invoice, so there is only what was paid.
  assert.deepEqual(says(invoice(60n, 40n, 0n, "Cancelled"), 40n), [40n, 40n]);
  assert.throws(() => says(invoice(60n, 40n, 0n, "Cancelled"), 41n), /more than the 0\.000004 there is left/);
  assert.throws(() => says(invoice(0n, 0n, 100n, "Cancelled"), 1n), /There is nothing left on invoice 7 to take off/);
});

test("the invoice suggested for unexplained money is one that a person would think of first, and none if several fit", () => {
  const invoice = (number, due, customer) => ({ number, due, customer });
  const open = [invoice(1n, 100n, "A"), invoice(2n, 50n, "A"), invoice(3n, 70n, "B"), invoice(4n, 0n, "C")];
  const said = (from, amount, reference = null) => { const s = suggest({ from, amount, reference }, open); return s && `${s.invoice.number}: ${s.why}`; };
  assert.equal(said("A", 100n, "3"), "3: The sender gave its number.");
  assert.equal(said("A", 50n), "2: Its customer sent this, and it is what is due.");
  assert.equal(said("A", 51n), null, "either of the customer's two");
  assert.equal(said("B", 5n, "999"), "3: Its customer sent this.");
  assert.match(said("X", 70n), /^3: The amount is what is due on it\. Its customer is not who sent this/);
  assert.equal(said("C", 5n, "4"), null, "nothing is due on that one");
});

test("USDC is Circle's on testnet, and a currency is named by its issuer", async () => {
  const [code, issuer] = USDC.split(":");
  assert.equal(code, "USDC");
  assert.ok(S.StrKey.isValidEd25519PublicKey(issuer));
  // The address the network derives for that asset's contract. `npm run seller` does not depend on it; the page does.
  assert.equal(new S.Asset(code, issuer).contractId(S.Networks.TESTNET), "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
  const office = createSellerDesk(S, createInvoiceDesk(S, { rpcUrl: "https://offline.invalid", loadWasm: async () => new Uint8Array() }));
  for (const wrong of ["USDC", "USDC:", `USDC:${A}x`, `TOOLONGACODE1:${A}`, "", "US-DC"]) {
    await assert.rejects(office.currency(wrong), /CODE:ISSUER/, wrong);
  }
});

test("a lockbox for which one account would be both maker and checker is not prepared", async () => {
  const office = createSellerDesk(S, createInvoiceDesk(S, { rpcUrl: "https://offline.invalid", loadWasm: async () => new Uint8Array() }));
  await assert.rejects(office.open(A, { treasury: A, currency: { contract: S.StrKey.encodeContract(Buffer.alloc(32, 9)) }, checker: A }), /two different accounts/);
});
