// The seller's desk following a lockbox, on a network in memory (model.mjs):
// what it shows is what is there, whatever anybody does.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { MAX_STRAYS, createSellerDesk, creditNote, worthCollecting } from "../docs/desk.js";
import { signer, withNumber } from "../docs/invoice.js";
import { balances, journalCsv } from "../docs/journal.js";
import { statement } from "../docs/sheet.js";
import { ledgerKeys, plain } from "../docs/ledger.js";
import { createPayIn } from "../docs/payin.js";
import { ERRORS, deriveInvoiceAddress, fromUnits } from "../docs/base.js";
import { C, G, Network, invocation, keyOf, loadWasm, memory } from "./model.mjs";

const [SELLER, TREASURY, CHECKER, ANN, BOB, EVE, ISSUER] = [1, 2, 3, 10, 11, 12, 50].map(G);
const TUSD = 10_000_000n;

/** A lockbox with these invoices, `[number, amount, customer]`, and a desk that follows it. */
function open({ invoices = [[1, 500, ANN], [2, 300, BOB]], ...options } = {}) {
  const net = new Network({ issuer: ISSUER, ...options }), box = net.lockbox(C(7));
  for (const who of [SELLER, TREASURY, CHECKER, ANN, BOB, EVE]) net.fund(who);
  for (const [number, amount, customer] of invoices) net.call(box.address, "create_invoice", BigInt(number), BigInt(amount) * TUSD, customer);
  net.close();
  const desk = net.desk(), office = createSellerDesk(S, desk, { gateway: net.gateway });
  const follow = (store = memory()) => office.follow(box.address, { store });
  /** Has whoever may take a step sign it and send it. */
  const act = async (who, prepared) => (await desk.submit(await signer(S, desk.passphrase, keyOf(who)).sign(await prepared))).value;
  return { net, box, desk, office, follow, act, payin: createPayIn(S, desk, { gateway: net.gateway, loadWasm }), address: (n) => box.addressFor(BigInt(n)) };
}
/** That the lockbox refused, and for this reason. */
const refusal = (name) => new RegExp(`Error\\(Contract, #${ERRORS.indexOf(name)}\\)`);
/** Money sent to the lockbox itself. */
const stray = (net, box, from, amount, options) => {
  const { hash } = net.send(from, box.address, BigInt(amount) * TUSD, options);
  net.close();
  return hash;
};
const shown = (now) => now.strays.map((s) => `${fromUnits(s.amount)} from ${{ [ANN]: "Ann", [BOB]: "Bob", [EVE]: "Eve", [ISSUER]: "the issuer" }[s.from] ?? s.from}`);

test("money that came for one invoice is never offered for another, whoever arranges the transaction it came in", async () => {
  const { net, box, follow } = open();
  stray(net, box, BOB, 300_000);
  net.call(box.address, "park");
  net.clawback(box.address, 1n);
  net.call(box.address, "park");
  net.close();
  // Eve sends one unit, covers a shortfall of one unit with half a million, and gets the rest back, all in one transaction. If hers were taken for
  // the transfer nobody has explained, she would have half a million in evidence for money that is Bob's.
  net.transaction(() => {
    net.transfer(EVE, box.address, 1n);
    box.cover(EVE, 500_000n * TUSD);
  });
  net.close();
  const now = await follow().catchUp();
  assert.deepEqual(shown(now), ["300,000 from Bob", "0.0000001 from Eve"]);

  // The same amount twice in one transaction: the transfer that was collected is not the one that is offered.
  const other = open();
  other.net.send(ANN, other.address(1), 7n * TUSD);
  const { hash } = other.net.transaction(() => {
    other.net.transfer(EVE, other.box.address, 7n * TUSD, { id: 2n });
    other.box.collect(1n);
  });
  other.net.close();
  const { strays: [found, ...rest] } = await other.follow().catchUp();
  assert.deepEqual([found.tx, found.index, found.from, found.reference, rest.length], [hash, 0, EVE, "2", 0]);
});

test("every transfer nobody has explained is found: after fifty others, while a proposal waits, and by a second look at the same time", async () => {
  const { net, box, follow } = open({ invoices: [[1, 1_000_000, ANN]] });
  const desk = follow();
  // The smallest came long before the others, so a search for it passes them all again.
  for (let i = 0; i <= MAX_STRAYS; i++) {
    stray(net, box, EVE, 1 + i);
    if (i === 0) net.close(9_000);
  }
  const [now, same] = await Promise.all([desk.catchUp(), desk.catchUp()]);
  assert.equal(now, same, "two at once are one look");
  assert.equal(now.strays.length, MAX_STRAYS);
  assert.deepEqual([now.strays.at(-1).amount, now.small, now.looking, now.missing], [2n * TUSD, TUSD, 0n, TUSD], "the smallest is not listed, and said to be there");
  const looked = searches(net);
  await desk.catchUp();
  assert.deepEqual(looked, [], "nor looked for while there is no room for it");

  // All of them are released, one after the other. As soon as there is room, the one that was too small is listed; and then another comes.
  const release = (strays) => strays.forEach(({ tx, index, amount }) => {
    const cited = [Buffer.from(tx, "hex"), index, 1n, amount];
    net.call(box.address, "propose", ...cited);
    net.call(box.address, "approve", ...cited);
    net.close();
  });
  release(now.strays.slice(2));
  const after = await desk.catchUp();
  assert.deepEqual([shown(after), after.small, after.missing], [["51 from Eve", "50 from Eve", "1 from Eve"], 0n, 0n]);
  release(now.strays.slice(0, 2));
  const waiting = stray(net, box, BOB, 40);
  assert.deepEqual(shown(await desk.catchUp()), ["40 from Bob", "1 from Eve"]);

  // Somebody opens the desk for the first time while that one is proposed, and then two more come.
  net.call(box.address, "propose", Buffer.from(waiting, "hex"), 0, 1n, 40n * TUSD);
  net.close();
  const late = follow();
  const first = await late.catchUp();
  assert.deepEqual(first.proposals.map((p) => [p.from, p.sent, p.left, p.amount]), [[BOB, 40n * TUSD, 40n * TUSD, 40n * TUSD]]);
  stray(net, box, BOB, 9);
  stray(net, box, ISSUER, 8);
  for (const now of [await late.catchUp(), await desk.catchUp()]) assert.deepEqual([shown(now), now.missing], [["9 from Bob", "8 from the issuer", "1 from Eve"], 0n]);
});

test("what was too small to list is found again even if it was the last to come", async () => {
  const { net, box, follow } = open({ invoices: [[1, 1_000_000, ANN]] }), desk = follow();
  for (let i = MAX_STRAYS; i >= 0; i--) stray(net, box, EVE, 1 + i);
  const now = await desk.catchUp();
  assert.deepEqual([now.strays.length, now.small], [MAX_STRAYS, TUSD]);
  for (const { tx, index, amount } of now.strays) for (const step of ["propose", "approve"]) net.call(box.address, step, Buffer.from(tx, "hex"), index, 1n, amount);
  net.close();
  assert.deepEqual(shown(await desk.catchUp()), ["1 from Eve"]);
});

/** The stretches of ledgers in which the sender of money is looked for from now on, each as [from, before]. */
function searches(net) {
  const looked = [];
  net.failing = (method, query) => {
    if (method === "getEvents" && query.startLedger && query.filters[0].contractIds[0] === net.token) looked.push([query.startLedger, query.endLedger]);
    return false;
  };
  return looked;
}

test("a sender is looked for only when money has come that nothing explains, in no ledger twice, and no further back than it takes", async () => {
  const { net, box, follow, address } = open({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 100, BOB]] }), store = memory(), desk = follow(store), looked = searches(net);
  const looks = async () => { looked.length = 0; return [shown(await desk.catchUp()), ...looked]; }, kept = () => JSON.parse([...store.shelf.values()][0]);
  net.close(20_000);
  net.send(ANN, address(1), 500n * TUSD);
  net.call(box.address, "collect", 1n);
  net.close();
  assert.deepEqual(await looks(), [[]], "all that came is accounted for");
  net.send(BOB, address(3), 100n * TUSD);
  net.call(box.address, "collect", 3n);
  net.close();
  assert.deepEqual(await looks(), [[]], "and so is what came since");
  net.close(5_000);
  const first = net.ledger, one = stray(net, box, BOB, 100);
  net.close(50);
  assert.deepEqual(await looks(), [["100 from Bob"], [first - 1_999, first + 1]]);
  assert.deepEqual(kept().gaps, [], "and that was all there was to look for");
  const second = net.ledger, other = stray(net, box, EVE, 200);
  assert.deepEqual(await looks(), [["200 from Eve", "100 from Bob"], [first + 1, second + 1]]);
  let ages = 0;
  const watching = net.failing;
  net.failing = (method, ...asks) => { ages += method === "getHealth"; return watching(method, ...asks); };
  assert.deepEqual(await looks(), [["200 from Eve", "100 from Bob"]], "nothing new");
  assert.equal(ages, 0, "nor is the network asked how far back it goes, once the desk goes on from where it was");
  net.failing = watching;

  // Once a transfer has been released in full there is nothing more to remember of it.
  for (const [tx, amount] of [[one, 100n], [other, 200n]]) for (const step of ["propose", "approve"]) net.call(box.address, step, Buffer.from(tx, "hex"), 0, 2n, amount * TUSD);
  net.close();
  assert.deepEqual(await looks(), [[]]);
  assert.deepEqual(kept().cited, []);

  // The issuer takes back a part before anybody has looked: more is found than was missing. What comes next is looked for all the same.
  stray(net, box, BOB, 300);
  net.clawback(box.address, 120n * TUSD);
  net.close(5_000);
  assert.deepEqual((await looks())[0], ["300 from Bob"]);
  stray(net, box, EVE, 50);
  assert.deepEqual((await looks())[0], ["300 from Bob", "50 from Eve"]);
});

test("money too small to list is counted once, however many tabs are open", async (t) => {
  const { net, box, follow } = open(), store = memory(), tabs = [follow(store), follow(store)];
  for (let i = 0; i < MAX_STRAYS; i++) stray(net, box, EVE, 1 + i);
  for (const tab of tabs) assert.equal((await tab.catchUp()).strays.length, MAX_STRAYS);
  stray(net, box, BOB, 60);
  for (const tab of [...tabs, ...tabs]) {
    const now = await tab.catchUp();
    assert.deepEqual([now.strays.length, now.small, now.missing], [MAX_STRAYS, TUSD, TUSD]);
  }
  // The issuer takes back more than that, and what comes then has not been found yet: whatever is missing may be that.
  t.mock.method(console, "warn", () => {});
  net.clawback(box.address, 40n * TUSD);
  net.close();
  await tabs[0].catchUp();
  stray(net, box, BOB, 70);
  net.failing = (method, query) => method === "getEvents" && query.filters[0].contractIds[0] === net.token;
  const now = await tabs[0].catchUp();
  assert.deepEqual([now.missing, now.looking, now.small], [31n * TUSD, 31n * TUSD, 0n]);
});

test("the journal names the transaction behind every entry, also when the network has forgotten it", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { net, box, follow, address } = open(), store = memory(), here = follow(store), hashes = [], accounts = [60, 61].map(G);
  const does = (...call) => { hashes.push(net.call(box.address, ...call).hash); net.close(); };
  const named = async (desk) => (await desk.catchUp()).journal.entries.map((e) => e.tx);
  net.send(ANN, address(1), 520n * TUSD);
  does("collect", 1n);
  does("sweep");
  assert.deepEqual(await named(here), hashes);

  // For once what the lockbox has published cannot be read. Everything else is, and this is made up for.
  does("refund", ANN, 1n, 1n, 20n * TUSD, ANN);
  for (const who of accounts) {
    net.payIn(who, address(2));
    net.send(BOB, who, TUSD);
  }
  net.close();
  net.failing = (method, query) => method === "getEvents" && query.filters[0].contractIds[0] === box.address;
  const now = await here.catchUp();
  assert.deepEqual([now.journal.entries.map((e) => e.tx), now.invoices[1].lanes.map((l) => l.account).sort()], [[...hashes.slice(0, 2), undefined], [...accounts].sort()]);
  net.failing = () => false;
  assert.deepEqual(await named(here), hashes);

  // A tab nobody looked at for more than a week finds that the place it would go on from is gone, and goes on from the oldest there is.
  net.close(130_000);
  stray(net, box, EVE, 5);
  does("park");
  await here.catchUp();
  assert.deepEqual(await named(here), hashes);
  assert.deepEqual(await named(follow(store)), hashes, "and so does another tab of the same browser");
  assert.deepEqual(JSON.parse([...store.shelf.values()][0]).txs.map(([entry]) => entry), ["1", "2", "3", "4"], "events that are about no entry are not kept");
  assert.deepEqual(await named(follow()), hashes.map((hash, i) => (i === 3 ? hash : undefined)), "another browser can only be told of this week's");
});

test("a page of the journal is taken once, by whichever of two readings has it first", async () => {
  const { net, box, follow } = open(), desk = follow();
  for (const entries of [3, 60, 130, 131]) {
    while (Number(box.books.entries) < entries) {
      net.send(EVE, box.address, TUSD);
      net.call(box.address, "park");
    }
    net.close();
    for (const { journal } of await Promise.all([desk.read(), desk.read()])) {
      assert.deepEqual([journal.entries.map((e) => Number(e.entry)), journal.total, journal.same], [Array.from({ length: entries }, (_, i) => i + 1), entries, true]);
    }
  }
});

test("invoices are learnt as they are recorded, wherever in the lockbox's list the last one stood", async () => {
  const { net, box, follow } = open({ invoices: [] }), desk = follow(), all = [];
  for (const count of [0, 1, 20, 20, 9, 20, 20, 10, 5]) {
    const more = Array.from({ length: count }, (_, i) => ({ invoice: BigInt(all.length + i + 1), amount: TUSD, customer: ANN }));
    if (count > 0) net.call(box.address, "create_many", more);
    net.close();
    all.push(...more.map((terms) => terms.invoice));
    assert.deepEqual((await desk.catchUp()).invoices.map((i) => i.number), all);
  }
});

test("a lockbox that is gone, as after a reset of the network, is said to be", async () => {
  const { net, box, follow } = open(), desk = follow();
  await desk.catchUp();
  net.put(ledgerKeys(S).instance(box.address), undefined);
  net.close();
  await assert.rejects(desk.read(), /There is no contract at that address on testnet/);
});

test("a proposal shows what the transfer it cites brought, and one that cites something else is shown to", async () => {
  const { net, box, follow } = open({ invoices: [[1, 100, ANN], [2, 1000, EVE]] });
  const small = stray(net, box, EVE, 5), desk = follow();
  stray(net, box, ANN, 100);
  await desk.catchUp();
  // The first person is in league with Eve: her five are proposed as the evidence for Ann's hundred, and a transaction that is none at all.
  net.call(box.address, "propose", Buffer.from(small, "hex"), 0, 2n, 90n * TUSD);
  net.call(box.address, "propose", Buffer.alloc(32, 9), 0, 2n, 10n * TUSD);
  net.close();
  for (const { proposals, strays } of [await follow().catchUp(), await desk.catchUp()]) {
    assert.deepEqual(proposals.map((p) => [p.from, p.left, p.amount]).sort(), [[EVE, 5n * TUSD, 90n * TUSD], [null, 0n, 10n * TUSD]].sort());
    assert.deepEqual(strays.map((s) => s.from), [ANN]);
  }
});

test("what an earlier release left over is offered again with its sender, in a browser that has never seen it too", async () => {
  const { net, box, follow } = open({ invoices: [[1, 30, ANN], [2, 300, ANN]] });
  const tx = Buffer.from(stray(net, box, ANN, 100, { id: 1n }), "hex");
  net.call(box.address, "propose", tx, 0, 1n, 100n * TUSD);
  net.call(box.address, "approve", tx, 0, 1n, 100n * TUSD);
  net.close();
  const [left] = (await follow().catchUp()).strays;
  assert.deepEqual([left.from, left.sent, left.amount, left.reference], [ANN, 100n * TUSD, 70n * TUSD, "1"]);
});

test("servers that take turns, and are not equally far, hide nothing between them and take nothing back", async () => {
  const { net, box, follow } = open(), here = follow(), seen = [];
  let turn = 0;
  net.close(100);
  net.behind = () => [2, 0, 3, 0, 1][turn++ % 5];
  for (let n = 3; n < 23; n++) {
    net.call(box.address, "create_invoice", BigInt(n), 5n * TUSD, ANN);
    if (n % 5 === 0) net.payIn(G(100 + n), box.addressFor(BigInt(n)));
    net.send(ANN, [box.address, box.addressFor(BigInt(n)), n % 5 ? box.address : G(100 + n)][n % 3], TUSD);
    if (n % 4 === 0) net.call(box.address, "collect_many", Array.from({ length: 10 }, (_, i) => BigInt(n - i)).filter((m) => m > 2n));
    net.close();
    const now = await here.catchUp(), sum = (list, of) => list.reduce((total, x) => total + of(x), 0n);
    assert.ok(now.ties && now.journal.same);
    seen.push([now.ledger, now.invoices.length, now.journal.total, sum(now.strays, (s) => s.amount), now.waiting + now.inLanes + now.paid]);
  }
  for (const [i, figures] of seen.entries()) assert.ok(i === 0 || figures.every((n, k) => n >= seen[i - 1][k]), `${seen[i - 1]} and then ${figures}`);
  net.behind = () => 0;
  const now = await here.catchUp(), sent = (to) => net.inbound.filter((t) => t.to === to && t.kind === "stray").length;
  assert.deepEqual([now.invoices.length, now.strays.length, sent(box.address)], [22, 11, 11]);
  assert.equal(now.waiting + now.inLanes + now.paid, 9n * TUSD);
  // One that never gets there is as good as none.
  net.behind = () => 50;
  await assert.rejects(here.read(), (err) => err.silent && /is behind just now/.test(err.message));
});

test("the desk collects ten invoices with one signature, and eleven with two", async () => {
  for (const count of [10, 11]) {
    const all = Array.from({ length: count }, (_, i) => i + 1), { net, desk, follow, payin, address } = open({ invoices: all.map((n) => [n, 100, ANN]) });
    for (const n of all) net.send(ANN, address(n), 100n * TUSD);
    net.close();
    const books = follow(), { invoices } = await books.catchUp(), wallet = signer(S, desk.passphrase, keyOf(12)), said = [];
    const reasons = await books.book(EVE, invoices.filter(worthCollecting), { payin, act: async (what, xdr) => {
      const sent = await desk.submit(await wallet.sign(xdr));
      said.push(what(sent.value));
      return sent;
    } });
    assert.deepEqual([reasons, said], [[], ["Collected 1,000 TUSD for invoices 1, 2, 3, 4, 5, 6, 7, 8, 9, 10", ...(count > 10 ? ["Collected 100 TUSD for invoice 11"] : [])]]);
    assert.ok((await books.read()).invoices.every((i) => i.status === "Paid"));
  }
});

test("a receipt is read once, and again after a movement of money while something of it is still to go back", async () => {
  const { net, box, follow, address } = open({ invoices: [[1, 100, ANN], [2, 100, BOB], [3, 100, BOB]] }), desk = follow(), asked = [];
  net.failing = (method, ...keys) => {
    if (method === "getLedgerEntries") asked.push(...keys.map((key) => JSON.stringify(plain(key))).filter((key) => key.includes('"Receipt"')).map((key) => Number(/"u64":"?(\d+)/.exec(key)[1])));
    return false;
  };
  const pays = (n, amount) => {
    net.send(ANN, address(n), amount * TUSD);
    net.call(box.address, "collect", n);
    net.close();
  };
  const reads = async () => {
    asked.length = 0;
    const { ties, owed } = await desk.read();
    return [ties, owed / TUSD, ...asked];
  };
  pays(1n, 100n);
  pays(2n, 130n);
  assert.deepEqual(await reads(), [true, 30n, 1, 2]);
  assert.deepEqual(await reads(), [true, 30n], "nothing has moved");
  pays(3n, 40n);
  assert.deepEqual(await reads(), [true, 30n, 2, 3], "the first gave back nothing and never will");
  net.call(box.address, "refund", BOB, 2n, 1n, 30n * TUSD, BOB);
  net.close();
  assert.deepEqual(await reads(), [true, 0n, 2]);
  net.call(box.address, "sweep");
  net.close();
  assert.deepEqual(await reads(), [true, 0n]);
});

test("a desk opened again goes on from where it stopped", async () => {
  const { net, box, follow } = open(), store = memory(), asked = [];
  stray(net, box, BOB, 300);
  net.close(50_000);
  net.failing = (method, query) => { if (method === "getEvents") asked.push(query.startLedger ?? Number(BigInt(query.cursor.split("-")[0]) >> 32n)); return false; };
  const first = await follow(store).catchUp(), upTo = net.ledger;
  assert.ok(Math.min(...asked) < upTo - 50_000);
  asked.length = 0;
  net.close(100);
  const again = await follow(store).catchUp();
  assert.deepEqual([shown(first), shown(again)], [["300 from Bob"], ["300 from Bob"]]);
  assert.ok(asked.length > 0 && Math.min(...asked) >= upTo - 5, `asked from ${asked} on, having got to ${upTo}`);
});

test("a search the server cannot manage at once is made in smaller steps, and one that fails is made again", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { net, box, follow } = open();
  net.close(9_000);
  stray(net, box, ANN, 9);
  net.close(20_000);
  net.widest = 700;
  const store = memory(), desk = follow(store);
  net.failing = (method, query) => method === "getEvents" && query.filters[0].contractIds[0] === net.token;
  const now = await desk.catchUp();
  assert.deepEqual([shown(now), now.looking], [[], 9n * TUSD]);
  net.failing = () => false;
  // Closed in the middle of it and opened again, the desk goes on with it.
  for (const later of [follow(memory(new Map(store.shelf))), desk]) assert.deepEqual(shown(await later.catchUp()), ["9 from Ann"]);
});

test("a pay-in account counts only if nothing can sign for it, and nobody can hide a real one", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const issuer of [ISSUER, null]) {
    const { net, follow, address } = open({ issuer });
    const [real, later, keyed, signed, away, mute, moved, one, two, turned] = [60, 61, 62, 63, 64, 65, 66, 67, 68, 69].map(G), to = address(1);
    // One that paid into another invoice before, one that passed on another currency, and one that its maker did not let the gateway move money out of.
    net.payIn(moved, address(2), { life: 3, weight: 1 });
    net.payIn(turned, to, { life: 3, weight: 1, token: C(99) });
    net.close(10);
    net.payIn(moved, to);
    net.payIn(turned, to);
    net.payIn(mute, to, { approved: false });
    net.payIn(real, to);
    net.payIn(keyed, to, { weight: 1 });
    net.payIn(signed, to, { signers: [{ key: EVE, weight: 1 }] });
    net.payIn(away, C(99));
    net.payIn(later, to);
    for (const [who, amount] of [[real, 40n], [keyed, 5000n], [signed, 6000n], [away, 7000n], [later, 2n], [moved, 8000n], [turned, 9000n]]) net.send(ANN, who, amount * TUSD);
    net.close();
    const store = memory(), desk = follow(store), arrived = (now) => now.invoices.flatMap((i) => i.lanes.map((l) => [l.account, l.held / TUSD, l.stranded]));
    assert.deepEqual(arrived(await follow().read()), [[later, 2n, 0n]], "the newest is known without reading what was published");
    assert.deepEqual(arrived(await desk.catchUp()), [[real, 40n, 0n], [later, 2n, 0n]], "the newest is not the only one, and those with a key are none");
    assert.equal((await desk.read()).inLanes, 42n * TUSD);
    net.send(ANN, mute, 3n * TUSD);
    net.close();
    const [stuck] = (await desk.read()).invoices[0].lanes;
    assert.deepEqual([stuck.account, stuck.held, stuck.stranded, stuck.why], [mute, 0n, 3n * TUSD, "that does not let the gateway move it"]);
    await desk.catchUp();

    // After a week the network has forgotten who opened what. A new tab of this browser has not, and another browser can only be told of the newest.
    net.close(130_000);
    assert.deepEqual(arrived(await follow(store).catchUp()), [[mute, 0n, 3n * TUSD], [real, 40n, 0n], [later, 2n, 0n]]);
    assert.deepEqual(arrived(await follow().catchUp()), [[later, 2n, 0n]]);

    // An account that is emptied counts for nothing, and one whose route has ended holds what nobody can move any more.
    net.call(net.gateway, "forward", later);
    // In its last days an empty one is looked at as before: somebody may still pay.
    net.close(1_340_000);
    await desk.catchUp();
    net.send(ANN, later, TUSD);
    net.close();
    assert.deepEqual(arrived(await desk.read()).at(-1), [later, 1n, 0n]);
    net.call(net.gateway, "forward", later);
    net.close(1_500_001);
    // This desk was left open all that time, and the network no longer has the events it would go on from. It shows what is there all the same.
    for (let look = 0; look < 2; look++) {
      const { invoices: [invoice] } = await desk.catchUp();
      assert.deepEqual(invoice.lanes.map((l) => [l.account, l.held, l.stranded / TUSD, l.why]), [mute, real].map((who) => [who, 0n, who === real ? 40n : 3n, "whose time has run out"]));
      assert.equal(invoice.waiting, 3n * TUSD);
    }
    // From here on it hears of others as before, and not only of the newest.
    for (const who of [one, two]) {
      net.payIn(who, address(2));
      net.send(ANN, who, TUSD);
    }
    net.close();
    assert.deepEqual((await desk.catchUp()).invoices[1].lanes.map((l) => l.account), [one, two]);
    // A week later the empty one is not looked at any more.
    net.close(121_000);
    await desk.catchUp();
    assert.deepEqual(JSON.parse([...store.shelf.values()][0]).lanes.map(([who]) => who), [mute, real, one, two]);
  }
});

test("a pay-in account that is gone, cannot hold the currency any more or passes on another does not keep the desk from the rest", async () => {
  for (const issuer of [ISSUER, null]) {
    const { net, follow, address } = open({ issuer }), [gone, bare, other, real] = [60, 61, 62, 63].map(G), desk = follow();
    for (const who of [gone, bare, real]) net.payIn(who, address(1));
    net.payIn(other, address(1), { token: C(99) });
    for (const who of [other, real]) net.send(ANN, who, 10n * TUSD);
    net.leave(gone, { merge: true });
    if (issuer) net.leave(bare);
    net.close();
    for (const now of [await desk.catchUp(), await desk.read()]) assert.deepEqual(now.invoices[0].lanes.map((l) => [l.account, l.held]), [[real, 10n * TUSD]]);
  }
});

test("while what the gateway has published cannot be read, everything else is, and its accounts are found afterwards", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { net, box, follow, address } = open(), [older, newer] = [60, 61].map(G), desk = follow();
  for (const who of [older, newer]) {
    net.payIn(who, address(1));
    net.send(ANN, who, TUSD);
  }
  stray(net, box, BOB, 300);
  net.call(box.address, "park");
  net.close();
  net.failing = (method, query) => method === "getEvents" && query.filters[0].contractIds[0] === net.gateway;
  const lanes = (now) => now.invoices[0].lanes.map((l) => l.account).sort(), now = await desk.catchUp();
  assert.deepEqual([now.journal.same, shown(now), lanes(now)], [true, ["300 from Bob"], [newer]]);
  net.failing = () => false;
  assert.deepEqual(lanes(await desk.catchUp()), [older, newer].sort());
});

test("a browser that has never seen a lockbox finds every invoice and every proposal, however old and however many", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { net, box, office, follow } = open(), lost = [60, 61].map(G);
  // Numbered out of turn, more than one request can ask for, and recorded so long ago that the network has forgotten that they were.
  const older = Array.from({ length: 240 }, (_, i) => 20_260_001n + BigInt((i * 7) % 240));
  for (let i = 0; i < 240; i += 20) net.call(box.address, "create_many", older.slice(i, i + 20).map((invoice) => ({ invoice, amount: TUSD, customer: ANN })));
  const tx = stray(net, box, BOB, 300);
  net.call(box.address, "propose", Buffer.from(tx, "hex"), 0, 2n, 300n * TUSD);
  net.close(130_000);
  // Two pay-in accounts, opened this week for an invoice that is among the last on the list.
  for (const who of lost) {
    net.payIn(who, box.addressFor(older.at(-1)));
    net.send(ANN, who, 10n * TUSD);
  }
  net.close();
  const now = await follow().catchUp();
  assert.deepEqual(now.invoices.map((i) => i.number), [1n, 2n, ...older], "in the order they were recorded");
  assert.deepEqual([now.next, now.ties, now.missing], [20_260_241n, true, 0n]);
  assert.deepEqual(now.proposals.map((p) => [p.tx, p.index, p.invoice, p.amount, p.from]), [[tx, 0, 2n, 300n * TUSD, null]], "though nobody can say any more who sent that");
  assert.deepEqual(now.invoices.at(-1).lanes.map((l) => [l.account, l.held]), lost.map((who) => [who, 10n * TUSD]));

  // A request that fails while the desk is opened does not end the count: it is asked again, and nothing less is shown meanwhile.
  for (let fails = 0; fails < 8; fails++) {
    let asked = 0;
    net.failing = (method) => method === "getLedgerEntries" && asked++ === fails;
    const desk = office.follow(box.address), first = await desk.read().catch(() => null);
    net.failing = () => false;
    assert.ok(first === null || first.invoices.length === 242, `request ${fails}`);
    assert.equal((await desk.read()).invoices.length, 242, `request ${fails}`);
  }
});

test("money that waits in an invoice's pay-in account is booked before the invoice is cancelled", async () => {
  const { net, box, desk, follow, payin, address } = open({ invoices: [[1, 500, ANN], [2, 300, BOB]] }), here = follow(), said = [];
  const lane = [60, 61].map(G), wallet = signer(S, desk.passphrase, keyOf(1)), since = [63, 64].map(G);
  lane.forEach((who, i) => net.payIn(who, address(i + 1)));
  net.close();
  // What this desk has seen of it does not count: the money comes afterwards, some of it to accounts that were opened afterwards.
  await here.catchUp();
  for (const who of since) net.payIn(who, address(1));
  net.send(ANN, lane[0], 150n * TUSD);
  since.forEach((who, i) => net.send(ANN, who, [30n, 20n][i] * TUSD));
  net.send(ANN, address(1), 100n * TUSD);
  net.send(BOB, lane[1], 300n * TUSD);
  net.close();
  const act = async (what, xdr) => { const sent = await desk.submit(await wallet.sign(xdr)); said.push(typeof what === "string" ? what : what(sent.value)); return sent; };
  const cancel = (n) => here.cancel(SELLER, n, { payin, act });
  assert.equal(await cancel(1n), 0n);
  assert.deepEqual(said.sort(), ["Cancelled invoice 1", ...[150, 20, 30].map((n) => `Passed on ${n} TUSD from invoice 1's pay-in account`)]);
  const { invoices: [one], books, credits } = await here.read();
  assert.deepEqual([one.status, one.paid, books.applied, credits], ["Cancelled", 300n * TUSD, 300n * TUSD, []]);
  // What was in the other one's pays for all of it. Then there is nothing left to cancel, and it is not.
  await assert.rejects(cancel(2n), refusal("InvoiceNotOpen"));
  assert.equal(box.invoiceAt(2n).status, "Open");
  assert.equal((await here.read()).waiting, 300n * TUSD);
  await assert.rejects(cancel(9n), { message: "There is no invoice 9 on the list." });
});

test("an invoice is not cancelled while money for it could not be passed on, unless nobody ever can", async () => {
  const { net, box, desk, follow, payin } = open({ invoices: [[3, 50, ANN], [4, 50, BOB]] }), here = follow(), wallet = signer(S, desk.passphrase, keyOf(1)), real = net.simulate.bind(net);
  const act = async (_what, xdr) => desk.submit(await wallet.sign(xdr)), cancel = (n) => here.cancel(SELLER, n, { payin, act }), status = (n) => box.invoiceAt(n).status;
  const [open3, frozen] = [G(62), G(64)];
  net.payIn(open3, box.addressFor(3n));
  net.send(ANN, open3, 9n * TUSD);
  net.close();
  const passing = (tx) => JSON.stringify(plain(tx.operations[0].func ?? null)).includes('"forward"');
  // No answer; one that says there is nothing there; and a price that nobody agreed to.
  net.failing = (method, tx) => method === "simulateTransaction" && passing(tx);
  await assert.rejects(cancel(3n), (err) => /^Invoice 3 is not cancelled: some of what was paid for it is still in a pay-in account, and could not be passed on just now\. Try again in a moment\.$/.test(err.message) && /not answering just now/.test(err.cause.message));
  net.failing = () => false;
  net.simulate = (now, tx) => { if (passing(tx)) net.held = () => 0n; try { return real(now, tx); } finally { delete net.held; } };
  await assert.rejects(cancel(3n), /^Error: Invoice 3 is not cancelled/);
  net.simulate = (now, tx) => { const sim = real(now, tx); if (passing(tx)) sim.transactionData.setResourceFee("17000000"); return sim; };
  await assert.rejects(cancel(3n), (err) => err.declined && /^This could cost up to 1\.71 XLM in network fees/.test(err.message));
  net.simulate = real;
  assert.deepEqual([status(3n), net.held(open3)], ["Open", 9n * TUSD]);

  // What the issuer has frozen stays where it is, and how much that is, is said. So it is if the invoice's own address is what is frozen.
  net.authorise(open3, false);
  net.close();
  assert.deepEqual([await cancel(3n), status(3n), net.held(open3)], [9n * TUSD, "Cancelled", 9n * TUSD]);
  net.payIn(frozen, box.addressFor(4n));
  net.send(BOB, frozen, 5n * TUSD);
  net.authorise(box.addressFor(4n), false);
  net.close();
  assert.deepEqual([await cancel(4n), status(4n), net.held(frozen)], [5n * TUSD, "Cancelled", 5n * TUSD]);
});

test("a pay-in account opened before its invoice was recorded is found once it is", async () => {
  const { net, box, desk, follow } = open(), here = follow(), [older, newer] = [60, 61].map(G);
  const to = await deriveInvoiceAddress(S, desk.passphrase, box.address, { invoice: 9n, amount: 90n * TUSD, customer: ANN, customerId: null });
  for (const who of [older, newer]) {
    net.payIn(who, to);
    net.send(ANN, who, 40n * TUSD);
  }
  net.close();
  assert.equal((await here.catchUp()).inLanes, 0n);
  net.call(box.address, "create_invoice", 9n, 90n * TUSD, ANN);
  net.close();
  assert.deepEqual((await here.catchUp()).invoices.at(-1).lanes.map((l) => [l.account, l.held]).sort(), [[older, 40n * TUSD], [newer, 40n * TUSD]].sort());
});

test("a contract that gives itself a route to an invoice does not keep the desk from working", async () => {
  const { net, follow, address, payin, desk, box } = open(), stranger = C(77);
  net.open(stranger, net.token, address(1), net.ledger + 100_000);
  net.close();
  const { invoices } = await follow().catchUp();
  assert.deepEqual(invoices.map((i) => [i.number, i.lanes]), [[1n, []], [2n, []]]);
  const invoice = await desk.load(box.address, 1);
  assert.deepEqual([await payin.find(invoice), await (await payin.openings(invoice))()], [null, []]);
});

test("a credit note gives back what was paid out of the seller's own wallet, wherever the payment has gone, and never more than was meant", async () => {
  const { net, box, act, follow, address } = open({ invoices: [[1, 500, ANN]] }), desk = follow(), held = net.held(SELLER);
  net.send(BOB, address(1), 400n * TUSD);
  net.call(box.address, "collect", 1n);
  net.close();
  const note = async (amount) => creditNote((await desk.catchUp()).invoices[0], amount * TUSD);
  const stands = async () => { const { invoices: [i], books: b, ties, journal, strays } = await desk.catchUp(); return [i.status, i.due, i.paid, i.credited, b.applied, b.credits, b.swept].map((x) => (typeof x === "bigint" ? Number(x / TUSD) : x)).concat(ties, journal.same, strays.length); };
  // A hundred are still owed: those go first, and what was paid stays the treasury's.
  const first = await note(130n);
  assert.deepEqual(first, { number: 1n, total: 130n * TUSD, credit: 30n * TUSD });
  assert.equal(await act(1, desk.creditNote(SELLER, first)), 30n * TUSD);
  assert.equal(net.held(SELLER), held - 30n * TUSD);
  assert.deepEqual(await stands(), ["Paid", 0, 370, 130, 400, 30, 0, true, true, 0]);
  // Pressed again after its answer was lost, it does not come off twice.
  await assert.rejects(desk.creditNote(SELLER, first), refusal("InvalidAmount"));

  // Everything has gone to the treasury, which makes no difference.
  net.call(box.address, "sweep");
  net.call(box.address, "create_invoice", 2n, 5n * TUSD, ANN);
  net.call(box.address, "pay", EVE, 2n, 5n * TUSD);
  net.close();
  const second = await note(70n);
  assert.deepEqual(second, { number: 1n, total: 200n * TUSD, credit: 70n * TUSD });
  await assert.rejects(desk.creditNote(SELLER, { ...second, credit: 69n * TUSD }), refusal("LimitExceeded"));
  assert.equal(await act(1, desk.creditNote(SELLER, second)), 70n * TUSD);
  assert.equal(net.held(SELLER), held - 100n * TUSD);
  assert.deepEqual(await stands(), ["Paid", 0, 300, 200, 5, 100, 400, true, true, 0]);

  // Somebody pays or takes back between the look and the signature: a note that would come to something else is not prepared.
  net.call(box.address, "create_invoice", 3n, 100n * TUSD, BOB);
  net.close();
  const { invoices } = await desk.catchUp(), third = creditNote(invoices[2], 40n * TUSD);
  assert.equal(third.credit, 0n);
  net.call(box.address, "pay", EVE, 3n, 100n * TUSD);
  net.close();
  await assert.rejects(desk.creditNote(SELLER, third), refusal("LimitExceeded"));
  // One that would come to less is not prepared either: what the wallet shows is what is meant.
  const paid = await desk.catchUp(), fourth = creditNote(paid.invoices[2], 40n * TUSD);
  assert.equal(fourth.credit, 40n * TUSD);
  await assert.rejects(desk.creditNote(SELLER, { ...fourth, credit: 41n * TUSD }), /^Error: Invoice 3 has just changed: 40 would be owed back, not 41\. Look at it again\.$/);
});

test("nothing is promised to an address that a refund would be lost at, nor sent there", async () => {
  const { net, box, office, follow, desk, address } = open({ invoices: [[1, 500, EVE]] }), here = follow(), numbered = new S.MuxedAccount(new S.Account(EVE, "0"), "7").accountId();
  net.wantsMemo(EVE);
  net.close();
  const row = (customer) => [{ number: 5n, amount: TUSD, customer }];
  await assert.rejects(here.record(SELLER, row(EVE)), new RegExp(`The customer of invoice 5, ${EVE}, asks for a memo with every payment, as an exchange does`));
  // One of several, too. With a number in it an address says itself whose it is.
  await assert.rejects(here.record(SELLER, [...row(ANN), { number: 6n, amount: TUSD, customer: EVE }]), /The customer of invoice 6, /);
  for (const fine of [ANN, C(30), numbered]) await assert.doesNotReject(here.record(SELLER, row(fine)));
  assert.match(await office.cannotReceive(EVE, await office.currency(`TUSD:${ISSUER}`)), /^asks for a memo with every payment, .* and a contract cannot send one$/);
  // The invoice had been recorded before that was so. Its refund waits until it can be told whose it is.
  net.send(ANN, address(1), 520n * TUSD);
  net.call(box.address, "collect", 1n);
  net.close();
  const { credits: [credit] } = await here.catchUp();
  await assert.rejects(here.refund(SELLER, credit), /asks for a memo with every payment/);
  net.wantsMemo(EVE, "0");
  net.close();
  await assert.doesNotReject(here.refund(SELLER, credit));
  assert.deepEqual(await desk.memoOnly([]), []);
});

test("a pay-in account made at the desk is in the invoice's link, for as long as it can be used", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { net, box, desk, follow, payin, address } = open({ invoices: [[1, 500, ANN], [2, 300, BOB]] }), store = memory(), here = follow(store);
  net.close(10);
  const wallet = signer(S, desk.passphrase, keyOf(1)), [, two] = (await here.catchUp()).invoices;
  // Somebody else's for the same invoice is looked at for money, and never handed out from here.
  net.payIn(G(70), address(2));
  net.close();
  const { account } = await here.payInFor(wallet, two, payin);
  const named = async (desk) => (await desk.catchUp()).invoices.map((i) => i.payin);
  // Another tab, whose server has not heard of the account yet, does not have it forgotten.
  net.behind = () => 5;
  assert.deepEqual(await named(createSellerDesk(S, net.desk(), { gateway: net.gateway }).follow(box.address, { store })), [null, null]);
  net.behind = () => 0;
  assert.deepEqual(await named(follow(store)), [null, account]);
  assert.deepEqual(await named(here), [null, account]);
  net.payIn(G(71), address(2));
  net.close();
  assert.deepEqual(await named(here), [null, account]);
  assert.deepEqual(await named(follow(store)), [null, account], "also tomorrow");
  assert.deepEqual(await named(follow()), [null, null], "another browser does not know who made it");
  net.close(1_555_200 - 86_400);
  await here.catchUp().catch(() => {});
  assert.deepEqual(await named(here), [null, null], "with less than five days left it is not given to anybody new");
});

test("a pay-in account that cannot be passed on, or is emptied first, does not keep the rest from being collected", async () => {
  const { net, box, desk, follow, payin, address } = open();
  const [emptied, frozen, real] = [60, 61, 62].map(G), said = [];
  for (const who of [emptied, frozen, real]) {
    net.payIn(who, address(1));
    net.send(ANN, who, 10n * TUSD);
  }
  net.send(BOB, address(2), 300n * TUSD);
  net.close();
  const box1 = follow(), { invoices } = await box1.catchUp(), wallet = signer(S, desk.passphrase, keyOf(12));
  net.authorise(frozen, false);
  const act = async (what, xdr) => {
    // Whoever made the first account takes its money back between the moment it is looked at and the moment it is passed on.
    if (said.length === 0) net.send(emptied, EVE, 10n * TUSD);
    said.push("asked");
    const sent = await desk.submit(await wallet.sign(xdr));
    said.push(what(sent.value));
    return sent;
  };
  const reasons = await box1.book(EVE, invoices.filter(worthCollecting), { payin, act });
  assert.deepEqual(said.filter((s) => s !== "asked"), ["Passed on 10 TUSD from invoice 1's pay-in account", "Collected 310 TUSD for invoices 2, 1"]);
  assert.equal(reasons.length, 2);
  assert.equal(box.books.applied, 310n * TUSD);

  // What waits at an address that the issuer has frozen would keep the others from being collected with it.
  for (const n of [1, 2]) net.send(EVE, address(n), 7n * TUSD);
  net.authorise(address(2), false);
  net.close();
  assert.deepEqual(await box1.book(EVE, (await box1.read()).invoices.map((i) => ({ ...i, lanes: [] })), { payin, act }), []);
  assert.deepEqual(said.at(-1), "Collected 7 TUSD for invoice 1");
  assert.deepEqual(await box1.book(EVE, [], { payin, act }), [], "nothing to book is no reason to complain");

  // If that is all there was to book, it is said why nothing came of it.
  const stuck = { ...invoices[0], waiting: 0n, lanes: invoices[0].lanes.filter((lane) => lane.account === frozen) };
  await assert.rejects(box1.book(EVE, [stuck], { payin, act }), { message: reasons[1].message });

  // Whoever does not want to sign is not asked again.
  for (const who of [emptied, real]) net.send(ANN, who, 10n * TUSD);
  net.close();
  let asked = 0;
  const no = async () => { asked += 1; throw new Error("The user rejected this request."); };
  await assert.rejects(box1.book(EVE, (await box1.read()).invoices, { payin, act: no }), /rejected/);
  assert.equal(asked, 1);
  // Nor is whoever does not want to pay so much for one.
  const simulate = net.simulate.bind(net);
  asked = 0;
  net.simulate = (now, tx) => { const sim = simulate(now, tx); asked += 1; sim.transactionData?.setResourceFee("17000000"); return sim; };
  await assert.rejects(box1.book(EVE, (await box1.read()).invoices, { payin, act }), /so it was not prepared/);
  assert.equal(asked, 1);
});

test("the books tie out by a sum of their own, and figures that do not agree are not passed off as if they did", async () => {
  const { net, box, office, address, follow } = open();
  net.send(ANN, address(1), 520n * TUSD);
  net.call(box.address, "collect", 1n);
  net.close();
  const quiet = follow(), now = await quiet.catchUp();
  assert.deepEqual([now.ties, now.paid, now.owed, now.filed.length], [true, 500n * TUSD, 20n * TUSD, 1]);
  net.asked = 0;
  await quiet.read();
  assert.equal(net.asked, 1, "one question when nothing has moved");
  // A server with an older record of an invoice. And one that leaves out what has to be there: nothing is made of the rest.
  const right = net.entry.bind(net), names = (key, record) => JSON.stringify(key, (_k, v) => (typeof v === "bigint" ? String(v) : v)).includes(record);
  let often = Infinity;
  net.entry = (key, ledger) => right(key, names(key, "Invoice") && often-- > 0 ? ledger - 1 : ledger);
  assert.equal((await office.follow(box.address).read()).ties, false);
  for (const record of ["Invoices", "Invoice", "Receipt"]) {
    net.entry = (key, ledger) => (JSON.stringify(plain(key)).includes(`"${record}"`) ? [] : right(key, ledger));
    await assert.rejects(office.follow(box.address).read(), /left out something that this lockbox keeps, so nothing it says is shown/, record);
  }
  net.entry = (key, ledger) => right(key, names(key, "Invoice") && often-- > 0 ? ledger - 1 : ledger);
  // If it was only that money moved between two answers, looking again settles it.
  const desk = office.follow(box.address);
  await desk.read();
  often = 2;
  assert.equal((await desk.read()).ties, true);
  assert.equal(often, -2);
});

// A wallet shows little of what it signs, and what a call authorises is first said by the server that was asked to try it out.
test("nothing a page prepares is given to a wallet if the server has it authorise one thing more", async () => {
  const { net, box, desk, office, follow, payin, address } = open({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 80, BOB]] }), here = follow(), TX = "ab".repeat(32);
  const invoice = (n) => desk.load(box.address, n);
  net.send(ANN, address(1), 520n * TUSD);
  net.call(box.address, "collect", 1n);
  for (const n of [2, 3]) net.send(BOB, address(n), 10n * TUSD);
  net.payIn(G(71), address(2));
  net.send(BOB, G(71), 5n * TUSD);
  const tx = stray(net, box, EVE, 70);
  stray(net, box, EVE, 5);
  net.call(box.address, "propose", Buffer.from(tx, "hex"), 0, 2n, 70n * TUSD);
  net.close();
  const { credits: [credit], strays, proposals: [proposal], invoices: [, , third] } = await here.catchUp(), [currency, other] = [await office.currency(`TUSD:${ISSUER}`), await office.currency(`OTHER:${ISSUER}`)];
  assert.deepEqual([credit.credit, proposal.amount, strays.length], [20n * TUSD, 70n * TUSD, 1]);
  const contract = net.another(new S.Asset("EURO", ISSUER)), euro = await office.currency(`EURO:${ISSUER}`);
  for (const who of [BOB, TREASURY]) net.put(net.place(who, contract), { amount: 0n, limit: 1000n, authorized: true }, (v) => ({ trustline: { balance: String(v.amount), limit: String(v.limit), flags: 1 } }));
  for (const who of [address(3), box.address]) net.send(ISSUER, who, 60n, { token: contract });
  const calls = {
    "open a lockbox": () => office.open(SELLER, { treasury: TREASURY, currency, checker: CHECKER }).then((made) => made.xdr),
    "add a currency": () => office.addCurrency(SELLER, other), "upload code": () => office.upload(SELLER, "tieout"),
    "record one": () => here.record(SELLER, [{ number: 8n, amount: TUSD, customer: ANN }]), "record two": () => here.record(SELLER, [8n, 9n].map((number) => ({ number, amount: TUSD, customer: ANN }))),
    cancel: () => here.cancel(SELLER, third.number, { payin, act: async () => {} }), "collect one": () => here.collect(EVE, [2n]), "collect two": () => here.collect(EVE, [2n, 3n]),
    sweep: () => here.sweep(EVE), refund: () => here.refund(SELLER, credit),
    propose: () => here.propose(SELLER, { tx: TX, index: 0, invoice: 2n, amount: TUSD }),
    approve: () => here.approve(CHECKER, proposal), reject: () => here.reject(CHECKER, proposal), withdraw: () => here.withdraw(SELLER, proposal),
    "pay an invoice": async () => desk.payment(ANN, await invoice(2), TUSD), "collect it from its page": async () => desk.collection(ANN, await invoice(2)),
    "pass on what is in a pay-in account": () => payin.forward(EVE, G(71)),
    park: () => { net.send(EVE, box.address, TUSD); net.close(); return here.park(EVE); },
    "a credit note on what was paid": () => here.creditNote(SELLER, { number: 1n, total: 5n * TUSD, credit: 5n * TUSD }),
    "one on what is still owed": () => here.creditNote(SELLER, { number: 2n, total: 5n * TUSD, credit: 0n }),
    close: () => { if (box.proposal(Buffer.from(tx, "hex"), 0)) net.call(box.address, "withdraw", Buffer.from(tx, "hex"), 0); net.close(); return here.close(SELLER, 1); },
    cover: () => { net.clawback(box.address, 40n * TUSD); net.close(); return here.cover(SELLER, 39n * TUSD); },
    "send the wrong currency back": () => here.sendOn(EVE, euro, third), "or on to the treasury": () => here.sendOn(EVE, euro),
    "open a pay-in account's route": async () => payin.plan(SELLER, await invoice(2)),
  };
  const simulate = net.simulate.bind(net);
  for (const [what, prepare] of Object.entries(calls)) {
    net.simulate = simulate;
    await assert.doesNotReject(prepare(), what);
    net.simulate = (now, tx) => {
      const answer = simulate(now, tx);
      const more = new S.xdr.SorobanAuthorizationEntry({ credentials: S.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation(net.token, "transfer", [tx.source, EVE].map((a) => new S.Address(a).toScVal())) });
      return { ...answer, result: { ...answer.result, auth: [...answer.result.auth, more] } };
    };
    await assert.rejects(prepare(), /authorise something other than what it is for, so it was not prepared|is not the one a payer would accept\. Nothing was sent/, what);
  }
});

/** Nine calls that hand out a receipt each, prepared at one moment, when the journal has `entries` entries. */
async function nineAtOnce(entries) {
  const shop = open({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 200, EVE], [4, 100, ANN], ...[5, 6, 7, 8, 9].map((n) => [n, 50, G(12 + n)])] }), { net, box, desk, follow, address } = shop, here = follow();
  for (const [n, amount] of [[1, 10n], [2, 300n], [3, 200n], ...[5, 6, 7, 8, 9].map((n) => [n, 50n])]) net.send(EVE, address(n), amount * TUSD);
  for (const n of [5, 6, 7, 8, 9]) net.fund(G(12 + n), { amount: 0n });
  net.call(box.address, "pay", ANN, 4n, 100n * TUSD);
  net.call(box.address, "propose", Buffer.from(stray(net, box, EVE, 40), "hex"), 0, 1n, 40n * TUSD);
  while (box.books.entries < BigInt(entries)) {
    stray(net, box, BOB, 1);
    net.call(box.address, "park");
  }
  net.close();
  const { proposals: [proposal], invoices } = await here.catchUp();
  // To each of them the network has said that its receipt would be the second.
  const collection = (who, n) => [who, desk.load(box.address, n).then((inv) => desk.collection(G(who), inv))];
  const ready = await Promise.all([
    [10, here.collect(ANN, [1n])], collection(11, 2), [12, here.collect(EVE, [3n])], [3, here.approve(CHECKER, proposal)], [1, here.creditNote(SELLER, creditNote(invoices[3], 30n * TUSD))],
    ...[5, 6, 7, 8, 9].map((n) => collection(12 + n, n)),
  ].slice(0, 9).map(async ([who, prepared]) => [who, await prepared]));
  return { ...shop, here, ready };
}

/** The records of a lockbox that a prepared call says it may write, by name. */
const writes = (xdr) => plain(S.TransactionBuilder.fromXDR(xdr, S.Networks.TESTNET).toEnvelope()).tx.tx.ext.v1.resources.footprint.read_write.map((k) => k.contract_data?.key.vec?.[0].symbol);

test("nine calls prepared at one moment all go through, whichever comes first", async () => {
  for (const order of [(ready) => ready, (ready) => ready.reverse()]) {
    const { here, ready, act } = await nineAtOnce(3);
    assert.ok(!ready.some(([, xdr]) => writes(xdr).includes("Journal")), "a page of the journal that is far from full is not paid for");
    for (const [who, xdr] of order(ready)) await act(who, xdr);
    const now = await here.catchUp();
    assert.deepEqual([now.filed.length, now.ties, now.journal.same, now.journal.total], [10, true, true, 12]);
    assert.deepEqual(now.invoices.slice(0, 4).map((i) => [i.status, i.paid / TUSD]), [["Partial", 50n], ["Paid", 300n], ["Paid", 200n], ["Paid", 70n]]);
  }
});

test("nor does it take more than there is room for when each of them finds dust to book, or fills a page of the journal", async () => {
  // Every call finds dust as well, so each posts two entries. Four calls are eight entries on. The page may fill at any of them, or not at all.
  for (const entries of [30, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49]) {
    const { net, box, here, ready, act } = await nineAtOnce(entries);
    for (const [who, xdr] of ready.slice(0, 5).reverse()) {
      stray(net, box, BOB, 1);
      await act(who, xdr);
    }
    const now = await here.catchUp();
    assert.deepEqual([now.filed.length, now.ties, now.journal.same, now.journal.total], [6, true, true, entries + 10], `from ${entries} entries`);
  }
});

test("a call that hands out no receipt has room for dust and for a page of the journal too", async () => {
  const { net, box, follow, act } = open({ invoices: [[1, 500, ANN]] }), here = follow();
  net.call(box.address, "pay", ANN, 1n, 100n * TUSD);
  while (box.books.entries < 49n) {
    stray(net, box, BOB, 1);
    net.call(box.address, "park");
  }
  net.close();
  const pages = [];
  for (const [who, prepare] of [[1, () => here.close(SELLER, 1)], [11, () => here.sweep(BOB)], [1, () => here.close(SELLER, 2)]]) {
    const xdr = await prepare();
    assert.ok(!writes(xdr).includes("Receipt"), "and it names none");
    pages.push(writes(xdr).includes("Journal"));
    stray(net, box, BOB, 1);
    await act(who, xdr);
  }
  const { journal, ties, books } = await here.catchUp();
  assert.deepEqual([journal.total, journal.same, ties, books.period, pages], [53, true, true, 3, [true, false, false]]);
});

test("what a pay-in account holds for an invoice is counted from what was there before, and can be passed on until its route ends", async () => {
  const { net, office, follow, payin, address } = open(), [lane, bare, idle, tight] = [80, 81, 82, 83].map(G), to = address(1), here = follow();
  const inv = { address: to, token: await office.currency(`TUSD:${ISSUER}`) }, lanes = () => payin.lanes(inv, [ANN, G(99), lane, bare, idle]), holds = async () => (await lanes()).map((l) => [l.held / TUSD, l.stranded / TUSD, l.why]);
  // Five were there before its route, so they are not the invoice's. One cannot hold the token, and one may not.
  const ends = net.ledger + 100;
  net.payIn(lane, to, { amount: 5n * TUSD, life: 100 });
  net.payIn(bare, to, { limit: null });
  net.payIn(idle, to);
  net.authorise(idle, false);
  net.close();
  assert.deepEqual(await holds(), [[0n, 0n, null], [0n, 0n, null], [0n, 0n, "that the issuer has frozen"]]);
  assert.deepEqual((await lanes()).map((l) => [l.account, l.usable, Math.round((l.until - Date.now()) / 5000)]), [[lane, false, 100], [bare, true, 1_500_000], [idle, true, 1_500_000]], "a customer's account is none, nor is one that is not there");
  // Its issuer takes three of the five back. That is no debt of the invoice's, and the first three to arrive after it make up for them.
  net.clawback(lane, 3n * TUSD);
  net.close();
  assert.deepEqual((await holds())[0], [0n, 0n, null]);
  net.send(ANN, lane, 10n * TUSD);
  net.close(ends - net.ledger);
  assert.deepEqual((await holds())[0], [7n, 0n, null], "the next ledger is the last of its route");
  assert.equal((await here.catchUp()).inLanes, 7n * TUSD);
  net.close();
  assert.deepEqual((await here.read()).invoices[0].lanes.map((l) => [l.account, l.held, l.stranded, l.why]), [[lane, 0n, 7n * TUSD, "whose time has run out"]]);
  assert.throws(() => net.call(net.gateway, "forward", lane));

  // One that lets the gateway move seven and no more.
  net.payIn(tight, to, { approved: 7n * TUSD });
  for (const [more, ...now] of [[7n, 7n, 0n, null], [1n, 0n, 8n, "that does not let the gateway move it"]]) {
    net.send(ANN, tight, more * TUSD);
    net.close();
    const [is] = await payin.lanes(inv, [tight]);
    assert.deepEqual([is.held / TUSD, is.stranded / TUSD, is.why], now);
  }

  // An account made at the desk, and not looked at again until its route had ended. Nobody can say any more how much of what is in it was its own.
  const plainly = open({ issuer: undefined }), store = memory(), desk = plainly.follow(store), { invoices: [first] } = await desk.catchUp();
  await desk.payInFor(signer(S, plainly.desk.passphrase, keyOf(1)), first, plainly.payin);
  plainly.net.close(1_700_000);
  assert.deepEqual((await plainly.follow(store).catchUp()).invoices[0].lanes, []);
});

test("the wrong currency goes back to the invoice's customer, or from the lockbox itself to the treasury, and nowhere else", async () => {
  const { net, box, office, follow, act, address } = open({ invoices: [[1, 500, ANN], [2, 300, S.encodeMuxedContractAddress(C(30), "77")], [3, 100, withNumber(S, BOB, 5n)]] }), here = follow();
  const asset = new S.Asset("EURO", ISSUER), euro = net.another(asset), give = (who, amount) => net.put(net.place(who, euro), { amount, limit: 1000n, authorized: true }, (v) => ({ trustline: { balance: String(v.amount), limit: String(v.limit), flags: 1 } }));
  for (const who of [address(1), address(2), box.address]) net.send(ISSUER, who, 60n, { token: euro });
  net.close();
  const currency = await office.currency(`EURO:${ISSUER}`), { invoices: [first, second, third] } = await here.catchUp();
  assert.deepEqual([first.waiting, first.due], [0n, 500n * TUSD], "it pays nothing");
  // Ann cannot hold it yet. Whoever sent it can: she has only to say so.
  assert.deepEqual(await here.misSent(currency, first), { amount: 60n, to: ANN, why: "has no trustline for EURO" });
  assert.match((await here.misSent(currency)).why, /no trustline for EURO/);
  for (const who of [ANN, TREASURY]) give(who, 0n);
  net.close();
  assert.deepEqual(await here.misSent(currency, first), { amount: 60n, to: ANN, why: null });
  assert.deepEqual(await here.misSent(currency, second), { amount: 60n, to: C(30), why: null });
  assert.deepEqual(await here.misSent(currency), { amount: 60n, to: TREASURY, why: null });
  // Whoever asks for a memo cannot be sent it, as no contract can give one. A customer number says as much as a memo.
  give(BOB, 0n);
  for (const who of [ANN, BOB]) net.wantsMemo(who);
  net.close();
  assert.match((await here.misSent(currency, first)).why, /^asks for a memo with every payment/);
  assert.equal((await here.misSent(currency, third)).why, null);
  net.wantsMemo(ANN, null);
  net.close();
  // Anyone can send it on, and it goes there.
  for (const invoice of [first, second, undefined]) assert.equal(await act(12, here.sendOn(EVE, currency, invoice)), 60n);
  assert.deepEqual([ANN, C(30), TREASURY, box.address, EVE].map((who) => net.held(who, euro)), [60n, 60n, 60n, 0n, 0n]);
  assert.equal(net.events.findLast((e) => e.contract === euro && S.scValToNative(e.topic[2]) === C(30)).value.value.length, 2, "with the customer's number");
  assert.deepEqual([(await here.misSent(currency, first)).amount, (await here.catchUp()).ties, box.books.entries], [0n, true, 0n]);
  await assert.rejects(here.sendOn(EVE, currency, first), refusal("NothingToCollect"));
  await assert.rejects(here.sendOn(EVE, currency), refusal("NothingToSweep"));
  // The lockbox's own is no mistake.
  const own = await office.currency(`TUSD:${ISSUER}`);
  await assert.rejects(here.misSent(own, first), /TUSD is what this lockbox takes/);
  await assert.rejects(here.sendOn(EVE, own, first), refusal("WrongToken"));
});

test("the desk says until when the network has been paid to keep the lockbox, and which transaction made it as long as it was told once", async () => {
  // Its own record is good for ever here, so what runs out first is its code.
  const { net, box, office } = open(), made = "ab".repeat(32), here = office.follow(box.address, { made });
  assert.equal((await here.verify()).until, 1_000_000 + 2_073_600);
  // Nobody to ask about the past, and the code archived.
  net.failing = (method) => method === "history";
  net.wiped();
  const { until, made: still } = await here.verify();
  assert.deepEqual([until, still], [0, made]);
});

test("closing a period twice, in two tabs or after a lost answer, closes one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { box, act, follow } = open();
  const [one, other] = [follow(), follow()], { period } = (await one.read()).books;
  const first = await one.close(SELLER, period);
  t.mock.timers.tick(2_000);
  const second = await other.close(SELLER, period);
  assert.equal((await act(1, first)).period, 1);
  await assert.rejects(act(1, second), /turned the transaction away/);
  await assert.rejects(other.close(SELLER, period), /Period 1 is closed already/);
  assert.equal(box.books.period, 2);
});

test("whether an address can be paid is found out before a lockbox is tied to it for good", async () => {
  const { net, office } = open(), currency = await office.currency(`TUSD:${ISSUER}`);
  const why = (address, amount) => office.cannotReceive(address, currency, amount);
  assert.equal(await why(TREASURY), null);
  assert.equal(await why(C(80)), null, "a contract needs no trustline");
  assert.equal(await why(ISSUER), null, "nor does the issuer");
  assert.match(await why(G(90)), /no account/);
  net.fund(G(91), { limit: null });
  net.fund(G(92), { amount: 60n * TUSD, limit: 100n * TUSD });
  net.fund(G(93));
  net.authorise(G(93), false);
  net.authorise(C(81), false);
  net.close();
  assert.match(await why(G(91)), /no trustline for TUSD/);
  assert.match(await why(G(92)), /room for only 40 TUSD/);
  assert.equal(await why(G(92), 40n * TUSD), null);
  assert.match(await why(G(92), 41n * TUSD), /room for only 40 TUSD/);
  for (const frozen of [G(93), C(81)]) assert.match(await why(frozen), /not allowed by the issuer/);
  // What has been promised to an open offer is not free either. As the network writes a trustline: of its 100, 60 are there and 15 on their way.
  const asset = S.xdr.TrustLineAsset.assetTypeCreditAlphanum4(new S.xdr.AlphaNum4({ assetCode: Buffer.from("TUSD"), issuer: keyOf(50).xdrAccountId() }));
  net.put(net.place(G(92)), { amount: 60n * TUSD }, () => S.xdr.LedgerEntryData.trustline(new S.xdr.TrustLineEntry({
    accountId: keyOf(92).xdrAccountId(), asset, balance: 60n * TUSD, limit: 100n * TUSD, flags: 1,
    ext: S.xdr.TrustLineEntryExt.v1(new S.xdr.TrustLineEntryV1({ liabilities: new S.xdr.Liabilities({ buying: 15n * TUSD, selling: 0n }), ext: S.xdr.TrustLineEntryV1Ext.v0() })),
  })));
  net.close();
  assert.match(await why(G(92), 40n * TUSD), /room for only 25 TUSD/);

  // XLM reaches an account that does not exist, and creates it, if there is enough.
  const xlm = { symbol: "XLM", issuer: null };
  assert.deepEqual([await office.cannotReceive(G(90), xlm), await office.cannotReceive(G(90), xlm, TUSD)], [null, null]);
  assert.match(await office.cannotReceive(G(90), xlm, TUSD - 1n), /at least 1 XLM/);
  assert.deepEqual([await office.cannotReceive(G(90), xlm, 0n), await office.cannotReceive(TREASURY, xlm, 1n)], [null, null], "nothing to send, or an account that is there");
});

test("what an issuer can do is said as it is: what it does not do today it can start, unless it has given that up", async () => {
  for (const [flags, options, rules] of [
    [0, {}, { fixed: false, canFreeze: false, canTakeBack: false, approvesHolders: false }],
    [2 | 8, {}, { fixed: false, canFreeze: true, canTakeBack: true, approvesHolders: false }],
    [1, {}, { fixed: false, canFreeze: false, canTakeBack: false, approvesHolders: true }],
    [4, {}, { fixed: true, canFreeze: false, canTakeBack: false, approvesHolders: false }],
    [0, { weight: 0 }, { fixed: true, canFreeze: false, canTakeBack: false, approvesHolders: false }],
    [0, { weight: 0, signers: [{ key: EVE, weight: 1 }] }, { fixed: false, canFreeze: false, canTakeBack: false, approvesHolders: false }],
  ]) {
    const { net, office } = open();
    net.fund(ISSUER, { flags, ...options });
    net.close();
    assert.deepEqual((await office.currency(`TUSD:${ISSUER}`)).rules, rules, JSON.stringify([flags, options]));
  }
});

// ---- whole lives, at random --------------------------------------------------------------------

/** Numbers that look random and are the same every time. */
function dice(seed) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const between = (a, b) => a + Math.floor(next() * (b - a + 1));
  return { chance: (p) => next() < p, between, pick: (items) => items[between(0, items.length - 1)] };
}

/** What anybody can do to a lockbox, and what its people do with what a desk shows them. */
const DOINGS = {
  record: ({ net, box, numbers, dice }) => {
    const number = BigInt(dice.chance(0.7) ? numbers.length + 1 : dice.between(1000, 10 ** 9)), customer = dice.pick([ANN, BOB, S.encodeMuxedContractAddress(C(30), "77")]);
    net.call(box.address, "create_invoice", number, BigInt(dice.between(10, 5000)), customer);
    numbers.push(number);
  },
  stray: ({ net, box, someone, amount, dice, numbers }) => net.send(dice.chance(0.2) ? ISSUER : someone(), box.address, amount(), { id: dice.chance(0.4) ? dice.pick(numbers) : null }),
  pay: ({ net, box, someone, amount, some, dice }) => net.call(box.address, "pay", someone(), some(), amount(), dice.chance(0.3) ? 5n : null),
  transfer: ({ net, box, someone, amount, some }) => net.send(someone(), box.addressFor(some()), amount()),
  collect: ({ net, box, some }) => net.call(box.address, "collect", some()),
  collectMany: ({ net, box, some }) => net.call(box.address, "collect_many", [...new Set([some(), some(), some()])]),
  park: ({ net, box }) => net.call(box.address, "park"),
  sweep: ({ net, box }) => net.call(box.address, "sweep"),
  close: ({ net, box }) => net.call(box.address, "close"),
  cancel: ({ net, box, some }) => net.call(box.address, "cancel_invoice", some()),
  /** As the desk works it out, if it has the invoice as it is; and now and then something else. */
  creditNote: ({ net, box, some, amount, now, dice }) => {
    const n = some(), inv = now?.invoices.find((i) => i.number === n), left = inv && (inv.status === "Cancelled" ? inv.paid : inv.amount - inv.credited);
    const { total, credit } = left > 0n && dice.chance(0.8) ? creditNote(inv, dice.chance(0.3) ? left : 1n + (amount() * left) / 6001n) : { total: amount(), credit: dice.chance(0.5) ? amount() : 0n };
    net.call(box.address, "credit_note", n, total, credit + (dice.chance(0.3) ? amount() : 0n));
  },
  /** Money for terms nobody recorded: it passes through the lockbox on its way back. */
  rescue: ({ net, box, someone, amount, dice }) => net.transaction(() => {
    const customer = someone(), invoice = 2_000_000_000n + BigInt(dice.between(1, 10));
    net.transfer(someone(), box.addressOf(invoice, { amount: 5n, customer, customer_id: null }), amount());
    box.rescue(invoice, 5n, customer, net.token);
  }),
  clawback: ({ net, box, dice }) => {
    const held = net.held(box.address);
    // Booked at once: money that is taken and replaced by a gift before the next call looks as if nothing had happened.
    net.call(box.address, "park");
    if (held > 0n) net.clawback(box.address, BigInt(dice.between(1, Number(held < 3000n ? held : 3000n))));
    net.call(box.address, "park");
  },
  cover: ({ net, box, someone, amount }) => net.call(box.address, "cover", someone(), amount()),
  /** Several things in one transaction, some of the same amount. */
  mixed: ({ net, box, someone, amount, some, dice }) => net.transaction(() => {
    const invoice = some(), waiting = net.held(box.addressFor(invoice)), n = amount();
    if (dice.chance(0.5)) net.transfer(someone(), box.address, dice.chance(0.5) && waiting > 0n ? waiting : n);
    if (waiting > 0n) box.collect(invoice);
    else box.pay(someone(), invoice, n);
    if (dice.chance(0.5)) net.transfer(someone(), box.address, dice.chance(0.5) ? n : n + 1n);
  }),
  /** The seller sends it, or whoever it is owed to takes it. */
  refund: ({ net, box, now, dice }) => {
    const [r] = now?.credits ?? [];
    if (r) net.call(box.address, "refund", dice.pick([SELLER, r.refund_to]), BigInt(r.receipt), r.credit, r.credit, withNumber(S, r.refund_to, r.refund_id));
  },
  /** Pay-in accounts, some of which are good for a day only, or were made to deceive. */
  openLane: ({ net, box, lanes, some, dice }) => {
    const account = G(1000 + lanes.length), invoice = some(), made = dice.pick([{}, {}, {}, { life: 17_280 }, { approved: false }, { weight: 1 }, { token: C(99) }]);
    net.payIn(account, box.addressFor(invoice), made);
    lanes.push({ account, invoice, opened: net.ledger, expires: net.ledger + (made.life ?? 1_500_000), ...made });
  },
  payLane: ({ net, lanes, someone, amount, dice }) => lanes.length > 0 && net.send(someone(), dice.pick(lanes).account, amount()),
  passOn: ({ net, lanes, dice }) => lanes.length > 0 && net.call(net.gateway, "forward", dice.pick(lanes).account),
  propose: ({ net, box, now, dice }) => {
    const cited = now?.strays[dice.between(0, 2)], invoice = now?.invoices.find((i) => i.due > 0n);
    if (cited && invoice) net.call(box.address, "propose", Buffer.from(cited.tx, "hex"), cited.index, invoice.number, cited.amount);
  },
  approve: ({ net, box, now }) => {
    const [p] = now?.proposals ?? [];
    if (p) net.call(box.address, "approve", Buffer.from(p.tx, "hex"), p.index, p.invoice, p.amount);
  },
  reject: ({ net, box, now }) => {
    const [p] = now?.proposals ?? [];
    if (p) net.call(box.address, "reject", Buffer.from(p.tx, "hex"), p.index);
  },
};

/**
 * Compares everything a desk shows with what is there. The network lists a
 * week of what happened. What came before that a desk has to know only if it
 * looked in time; but what it does say of it has to be right.
 */
async function compare(now, { net, box, numbers, lanes }) {
  const { books } = box;
  assert.deepEqual({ ...now.books, journal: now.journal.hash }, books);
  assert.ok(now.ties, "ties out");
  assert.deepEqual(now.invoices.map((i) => [i.number, i.amount, i.paid, i.credited, i.due, i.status, i.customer, i.customerId, i.waiting]), numbers.map((n) => {
    const inv = box.invoiceAt(n);
    return [n, inv.amount, inv.paid, inv.credited, box.due(inv), inv.status, inv.customer, inv.customer_id, net.held(box.addressFor(n))];
  }));
  assert.deepEqual(now.proposals.map((p) => [p.tx, p.index, p.invoice, p.amount]).sort(), box.waiting.map((p) => [p.tx, p.index, p.invoice, p.amount]).sort());
  const receipts = Array.from({ length: Number(books.receipts) }, (_, i) => [i + 1, box.get("Receipt", BigInt(i + 1))]);
  assert.deepEqual(now.credits.map((r) => [r.receipt, r.credit, r.refund_to]), receipts.filter(([, r]) => r.credit > 0n).map(([n, r]) => [n, r.credit, r.refund_to]));

  assert.ok(now.journal.same, "the journal is whole, and is the one the contract has the hash of");
  const { receipts: _, ...implied } = balances(now.journal.entries);
  assert.deepEqual(implied, { applied: books.applied, credits: books.credits, parked: books.parked + books.reserved, shortfall: books.shortfall, swept: books.swept, given_back: books.given_back });
  const cents = (text) => BigInt(text.replace(".", "") || 0);
  assert.equal(journalCsv(now.journal.entries).trim().split("\n").slice(1).map((l) => l.split(",")).reduce((sum, r) => sum + cents(r[5]) - cents(r[6]), 0n), 0n);

  // As a bank would state it: it ends with what the books say is there, and each invoice got what its receipts say was applied to it.
  const lines = statement(now), into = (n) => (sum, l) => sum + (l.what === `Invoice ${n}` ? l.amount : 0n);
  assert.equal(lines.at(-1)?.balance ?? 0n, books.applied + books.credits + books.parked + books.reserved - books.shortfall);
  assert.deepEqual(Array.from({ length: books.period }, (_, i) => statement(now, i + 1)).flat(), lines, "the periods, one after the other");
  for (const s of now.snapshots) assert.equal(statement(now, s.period).at(-1)?.balance ?? s.applied + s.credits + s.parked, s.applied + s.credits + s.parked, "and each ends with what was certified");
  for (const n of numbers) assert.equal(lines.reduce(into(n), 0n), receipts.reduce((sum, [, r]) => sum + (r.invoice === n ? r.applied : 0n), 0n));

  // Each transfer that nothing explains is offered once, with what is left of it, and no other is.
  const week = net.ledger - 120_900, sorted = (list) => list.map((x) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? String(v) : v))).sort();
  const left = net.inbound.filter((t) => t.kind === "stray").map((t) => [`${t.tx}:${t.index}`, t, box.get("Released", t.tx, t.index) ?? t.amount]).filter(([, , n]) => n > 0n);
  const offered = [...now.strays.map((s) => [s, s.amount]), ...now.proposals.filter((p) => p.from).map((p) => [p, p.left])].map(([s, n]) => [`${s.tx}:${s.index}`, s.from, s.reference, n]);
  const [all, recent] = [left, left.filter(([, t]) => t.ledger > week)].map((list) => sorted(list.map(([at, t, n]) => [at, t.from, t.reference, n])));
  assert.equal(new Set(sorted(offered)).size, offered.length);
  for (const one of sorted(offered)) assert.ok(all.includes(one), `${one} is no such transfer`);
  for (const one of recent) assert.ok(sorted(offered).includes(one), `${one} is not offered`);
  const sum = (list, of) => list.reduce((total, x) => total + of(x), 0n);
  assert.deepEqual([now.looking, now.missing], [0n, sum(left, ([, , n]) => n) - sum(offered, ([, , , n]) => n) - sum(now.proposals.filter((p) => !p.from), (p) => p.amount)]);

  // Money in a pay-in account that can go nowhere but to its invoice is counted for that invoice, or said to be stuck for good.
  const inLane = lanes.filter((l) => !l.weight && !l.token && net.held(l.account) > 0n).map((l) => {
    const held = net.held(l.account), moves = l.approved !== false && l.expires >= net.ledger - 1;
    return [l, [l.account, l.invoice, moves ? held : 0n, moves ? 0n : held]];
  });
  const said = sorted(now.invoices.flatMap((i) => i.lanes.map((l) => [l.account, i.number, l.held, l.stranded]))), latest = new Map(lanes.map((l) => [l.invoice, l]));
  for (const one of said) assert.ok(sorted(inLane.map(([, l]) => l)).includes(one), `${one} is not in a pay-in account`);
  // The network forgets a route once it has ended. A desk that never saw it does not know of it.
  for (const [l, what] of inLane) if (l.expires >= net.ledger && (l.opened > week || latest.get(l.invoice) === l)) assert.ok(said.includes(sorted([what])[0]), `${sorted([what])} is not said`);
}

async function live(seed) {
  const net = new Network({ issuer: ISSUER }), box = net.lockbox(C(7)), office = createSellerDesk(S, net.desk(), { gateway: net.gateway });
  for (const who of [SELLER, TREASURY, CHECKER, ANN, BOB, EVE]) net.fund(who);
  const random = dice(seed), numbers = [], story = [];
  // Two tabs in one browser, now and then loaded again.
  const store = memory(), tabs = [0, 1].map(() => office.follow(box.address, { store }));
  const life = { net, box, numbers, lanes: [], dice: random, now: null, some: () => random.pick(numbers), someone: () => random.pick([ANN, BOB, EVE]), amount: () => BigInt(random.between(1, random.chance(0.2) ? 3 : 6000)) };
  DOINGS.record(life);
  const look = async (tab) => {
    if (net.order > 0) net.close();
    // Some questions go unanswered, and some are answered by a server that is behind.
    net.failing = () => random.chance(0.05);
    net.behind = () => (random.chance(0.2) ? random.between(1, 3) : 0);
    life.now = await tabs[tab].catchUp().catch(() => tabs[tab].read()).catch(() => life.now);
    [net.failing, net.behind] = [() => false, () => 0];
  };
  for (let step = 0; step < 100; step++) {
    const [name, act] = random.pick(Object.entries(DOINGS));
    story.push(name);
    try { act(life); } catch (err) { if (!/Error\(Contract/.test(err.message)) throw err; story.push("(refused)"); }
    if (random.chance(0.6)) net.close(random.chance(0.05) ? random.between(1000, random.chance(0.2) ? 200_000 : 12_000) : 1);
    if (random.chance(0.3)) await look(random.between(0, 1));
    if (random.chance(0.04)) tabs[random.between(0, 1)] = office.follow(box.address, { store });
  }
  net.close();
  // Both tabs, the same browser tomorrow, and one that has never been here.
  for (const desk of [...tabs, office.follow(box.address, { store }), office.follow(box.address, { store: memory() })]) {
    await desk.catchUp();
    await compare(await desk.catchUp(), life).catch((err) => { throw Object.assign(err, { message: `life ${seed}: ${err.message}\n${story.join(" ")}` }); });
  }
}
test("whatever happens to a lockbox, in whatever order, what a desk shows is what is there", async (t) => {
  t.mock.method(console, "warn", () => {});
  // `LIVES=1000 node --test test/life.test.mjs` for more of them.
  const lives = Number(process.env.LIVES ?? 8);
  for (let seed = 1; seed <= lives; seed++) await live(seed);
});
