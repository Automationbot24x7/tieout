// Offline checks of the front page's tour (docs/playground.js), its steps
// and the page itself included, on a network in memory. `npm run playground`
// runs it on testnet.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { deriveInvoiceAddress, fromUnits, inOrder, patient, rpcServer, toUnits } from "../docs/base.js";
import { ledgerKeys } from "../docs/ledger.js";
import { createPlayground } from "../docs/playground.js";
import { invoiceAddress } from "../app/address.mjs";
import { loadEvidence } from "../app/evidence.mjs";
import { open } from "./browser.mjs";
import { C, G, Network, invocation, loadWasm } from "./model.mjs";
import { EVE, units } from "./shop.mjs";

const evidence = loadEvidence();
const file = (path) => readFileSync(new URL(`../${path}`, import.meta.url));

test("the page derives every recorded invoice address, pooled customer included", async () => {
  for (const inv of evidence.invoices) {
    const terms = { invoice: inv.invoice, amount: inv.amount, customer: inv.customer, customerId: inv.customer_id ?? null };
    const derived = await deriveInvoiceAddress(S, S.Networks.TESTNET, evidence.contracts.lockbox, terms);
    assert.equal(derived, inv.address, `invoice ${inv.invoice}`);
    assert.equal(derived, invoiceAddress(S.Networks.TESTNET, evidence.contracts.lockbox, terms));
  }
});

test("the contract files the page can upload are the deployed ones", () => {
  for (const name of ["tieout", "collector"]) {
    assert.ok(file(`docs/wasm/${name}.wasm`).equals(file(`wasm/${name}.wasm`)), name);
  }
});

test("amounts typed into the page convert exactly", () => {
  assert.equal(toUnits("25"), 250_000_000n);
  assert.equal(toUnits(" 12.5 "), 125_000_000n);
  assert.equal(toUnits("0.0000001"), 1n);
  assert.equal(fromUnits(toUnits("1234567.0000001")), "1,234,567.0000001");
  assert.equal(fromUnits(-125_000_000n), "-12.5");
  assert.throws(() => toUnits("0"), /more than zero/);
  for (const bad of ["", "-1", "1.00000001", "1e3", "abc", "1,5"]) assert.throws(() => toUnits(bad), /at most 7 decimals/, bad);
});

test("an RPC server that is busy, broken or out of reach is asked again, and any other failure is passed on at once", async (t) => {
  const busy = { code: -32004, message: "preflight queue full; retry later" };
  const broken = { code: -32603, message: "could not query captive core: http request failed with non-200 status code (404)" };
  const told = [], server = (failures, how = { pause: async () => {} }) => {
    const s = { calls: 0, simulateTransaction: async () => { s.calls += 1; if (failures.length) throw failures.shift(); return "simulated"; } };
    return patient(s, { waiting: (n) => told.push(n), ...how });
  };
  const thrice = server([busy, broken, new TypeError("Failed to fetch")]);
  assert.equal(await thrice.simulateTransaction({}), "simulated");
  assert.deepEqual([thrice.calls, told], [4, [1, 2, 3]]);
  const always = server(Array(99).fill(broken));
  await assert.rejects(always.simulateTransaction({}), (err) => /not answering just now/.test(err.message) && err.silent && err.cause === broken);
  assert.equal(always.calls, 8);
  // Soon at first, and then every few seconds.
  const waits = t.mock.method(globalThis, "setTimeout", (run) => queueMicrotask(run)).mock;
  await assert.rejects(server(Array(99).fill(broken), {}).simulateTransaction({}), /not answering just now/);
  assert.deepEqual(waits.calls.map((c) => c.arguments[1]), [300, 600, 1200, 2400, 4000, 4000, 4000]);
  t.mock.restoreAll();
  for (const plain of [new Error("HostError: Error(Contract, #5)"), new Error("timeout of 30000ms exceeded"), { code: -32600, message: "startLedger must be within the ledger range" }]) {
    const refusing = server([plain]);
    await assert.rejects(refusing.simulateTransaction({}), (err) => err === plain);
    assert.equal(refusing.calls, 1);
  }
});

test("whoever has just done something is not told how things were before", async () => {
  // Three servers that take turns, the second and the third a few ledgers behind.
  let turn = 0, waited = 0;
  const at = () => [10, 8, 9][turn++ % 3], late = { moment: async () => { waited += 1; } };
  const says = (questions, answer) => Object.fromEntries(questions.map((question) => [question, async () => answer()]));
  const server = inOrder({
    getTransaction: async (hash) => (hash === "done" ? { status: "SUCCESS", ledger: 11 } : { status: "NOT_FOUND" }),
    ...says(["getLedgerEntries", "simulateTransaction", "getEvents", "getHealth"], () => ({ latestLedger: at() })), ...says(["getLatestLedger"], () => ({ sequence: at() })),
  }, late);
  const asked = async (question) => { const answer = await server[question](); return answer.latestLedger ?? answer.sequence; };
  // Whatever is asked, no answer is older than one there was before it.
  assert.deepEqual([await asked("getEvents"), waited], [10, 0]);
  for (const question of ["getLedgerEntries", "simulateTransaction", "getHealth", "getLatestLedger", "getEvents"]) assert.equal(await asked(question), 10, question);
  assert.equal(waited, 10);
  // One that has not got to where the events are asked for from says how far it is. Any other reason to refuse is passed on.
  const range = (from, to) => async () => { throw new Error(`startLedger must be within the ledger range: ${from} - ${to}`); }, answers = [range(1, 9), range(1, 10), range(4, 12), range(3, 11)];
  const events = inOrder({ getLedgerEntries: async () => ({ latestLedger: 11 }), getEvents: () => answers.shift()() }, late);
  await events.getLedgerEntries();
  waited = 0;
  await assert.rejects(events.getEvents(), /4 - 12$/);
  await assert.rejects(events.getEvents(), /3 - 11$/, "one that is as far as any before it has another reason");
  assert.deepEqual([waited, answers.length], [2, 0]);
  // Two questions asked at once may be answered by two servers.
  turn = 0;
  const both = inOrder(says(["getLedgerEntries"], () => ({ latestLedger: at() })), late);
  assert.deepEqual((await Promise.all([1, 2].map(() => both.getLedgerEntries()))).map((a) => a.latestLedger), [10, 8]);
  // Nor is one from before a transaction that went through. A server that never gets there is as good as none.
  assert.equal((await server.getTransaction("other")).status, "NOT_FOUND");
  assert.equal(await asked("getLedgerEntries"), 10);
  await server.getTransaction("done");
  waited = 0;
  await assert.rejects(asked("getLedgerEntries"), (err) => err.silent && /^The testnet server is behind just now, so what it says is out of date\./.test(err.message));
  assert.equal(waited, 19);
});

test("an account that could not be asked about is not an account that is missing", async () => {
  const there = S.Keypair.random().publicKey();
  const accountKey = ledgerKeys(S).account(there);
  let answer = { latestLedger: 9, entries: [{ key: accountKey, val: { account: { seq_num: "41" } } }] };
  class Server { async getLedgerEntries() { if (answer instanceof Error) throw answer; return answer; } }
  const server = rpcServer({ ...S, rpc: { ...S.rpc, Server } });
  assert.equal((await server.getAccount(there)).sequenceNumber(), "41");
  answer = { latestLedger: 9, entries: [] };
  await assert.rejects(server.getAccount(there), /Account not found/);
  answer = new Error("timeout of 30000ms exceeded");
  await assert.rejects(server.getAccount(there), /timeout/);
});

const code = { lockbox: evidence.contracts.lockbox_code, collector: evidence.contracts.collector_code };
/** A tour on a network of its own, and what it says while it runs. */
const visit = (options = {}) => {
  const net = new Network(), said = [];
  return { net, said, tour: createPlayground(net.sdk, { code, loadWasm, onEvent: ({ type, who, what, error }) => said.push(`${type} ${who}: ${what}${error ? ` (${error})` : ""}`), ...options }) };
};

test("the tour goes from new accounts to a sweep, and says at each step what is where", async () => {
  const { net, said, tour } = visit();
  const { lockbox } = await tour.start(), { buyer, treasury } = tour.accounts();
  assert.deepEqual([tour.lockbox, net.lockboxes.get(lockbox).parties.treasury], [lockbox, treasury]);
  const inv = await tour.invoice(toUnits("25"));
  assert.equal(inv.derived, inv.address);
  /** The invoice's status, what waits at its address and whether something runs there; then what the lockbox holds, how it is booked, and whether that ties out. */
  const stands = async () => {
    const { invoices: [i], balance, books, tiesOut, shortfall } = await tour.state();
    assert.deepEqual([tiesOut, shortfall], [true, 0n]);
    return `${i.status} ${fromUnits(i.waiting)} ${i.deployed} | ${[balance, books.applied, books.credits, books.parked].map(fromUnits)}`;
  };
  assert.equal(await stands(), "Open 0 false | 0,0,0,0");
  assert.equal((await tour.pay(1, toUnits("30"))).emptyBefore, true);
  assert.equal(await stands(), "Open 30 false | 0,0,0,0");
  assert.equal(await tour.creditOn(1), null);
  assert.equal((await tour.collect(1)).collected, toUnits("30"));
  assert.equal(await stands(), "Paid 0 true | 30,25,5,0");
  const credit = await tour.creditOn(1);
  assert.equal(credit.refund_to, buyer);
  assert.equal(await tour.creditOn(2), null, "it is not another invoice's");
  assert.equal(await tour.refundToSeller(credit), "WrongRecipient");
  await tour.refund(credit);
  assert.equal((await tour.missend(toUnits("3"))).parked, toUnits("3"));
  assert.equal(await stands(), "Paid 0 true | 28,25,0,3");
  const had = (await tour.state()).treasury;
  assert.equal((await tour.sweep()).swept, toUnits("25"));
  assert.equal((await tour.state()).treasury - had, toUnits("25"));
  assert.equal(await stands(), "Paid 0 true | 3,0,0,3");
  // What is under way is said before it is done.
  assert.deepEqual(said.filter((_, i) => i % 2 === 0), said.filter((_, i) => i % 2 === 1).map((s) => s.replace(/^\w+/, "working").replace(/ \(\w+\)$/, "")));
  assert.deepEqual(said.filter((s) => !s.startsWith("working")), [
    "done faucet: Four new test accounts are funded by the testnet faucet", "done seller: Seller deploys a lockbox", "done seller: Seller records invoice 1 for 25 XLM",
    "done buyer: Buyer sends 30 XLM to invoice 1's address", "done passerby: A passer-by collects invoice 1",
    "refused seller: Seller tries to send the buyer's credit to the seller's own account (WrongRecipient)", "done seller: Seller refunds 5 XLM to the buyer",
    "done buyer: Buyer sends 3 XLM straight to the lockbox, with no invoice", "done passerby: A passer-by asks the lockbox to book what it holds",
    "done passerby: A passer-by sweeps applied cash to the treasury",
  ]);
  // The books are complete with what somebody has proposed to release, and with what nobody has booked yet.
  net.call(lockbox, "propose", Buffer.alloc(32, 1), 0, 1n, toUnits("2"));
  net.transfer(buyer, lockbox, toUnits("7"));
  net.close();
  const { balance, books, unbooked, tiesOut } = await tour.state();
  assert.deepEqual([balance, books.parked, books.reserved, unbooked].map(fromUnits).concat(tiesOut), ["10", "1", "2", "7", true]);
  // A contract that let the seller have it would not go unnoticed.
  net.lockboxes.get(lockbox).refund = () => S.nativeToScVal(0n);
  await assert.rejects(tour.refundToSeller(credit), /^Error: Expected the contract to refuse, and it did not\.$/);
});

test("the tour signs nothing that authorises more than the step it is at", async () => {
  const { net, tour } = visit(), simulate = net.simulate.bind(net);
  const greedy = (now, tx) => {
    const answer = simulate(now, tx);
    const more = new S.xdr.SorobanAuthorizationEntry({ credentials: S.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation(net.token, "transfer", [tx.source, C(9)].map((a) => new S.Address(a).toScVal())) });
    return answer.result ? { ...answer, result: { ...answer.result, auth: [...answer.result.auth, more] } } : answer;
  };
  for (const step of [() => tour.start(), () => tour.invoice(toUnits("25")), () => tour.pay(1, toUnits("30")), () => tour.collect(1), () => tour.creditOn(1).then(tour.refund), () => tour.missend(toUnits("3")), () => tour.sweep()]) {
    net.simulate = greedy;
    await assert.rejects(step(), /authorise something other than what it is for, so it was not prepared/, String(step));
    net.simulate = simulate;
    await step();
  }
});

test("the tour brings the contracts' code along if testnet has been wiped, and says what went wrong", async () => {
  const bare = visit({ loadWasm: undefined });
  bare.net.wiped();
  await assert.rejects(bare.tour.start(), /testnet was reset. Run `npm run fresh`/);
  const { net, said, tour } = visit();
  net.wiped();
  const { lockbox } = await tour.start();
  assert.deepEqual(said.filter((s) => /^done seller/.test(s)).map((s) => s.slice(20)), ["uploads the collector code", "uploads the lockbox code", "puts XLM's own contract on the network", "deploys a lockbox"]);

  // A call can meet another that changes what it was prepared for. It is prepared again, twice, and then given up.
  await tour.invoice(toUnits("25"));
  let prepared = 0;
  net.failing = (method) => { prepared += method === "simulateTransaction"; };
  await assert.rejects(tour.collect(1), (err) => err.refusal === "NothingToCollect");
  assert.equal(prepared, 1, "a refusal is an answer, and nothing is tried again after one");
  assert.equal(said.at(-1), "refused passerby: A passer-by collects invoice 1 (NothingToCollect)");
  await tour.pay(1, toUnits("25"));
  const { carryOut } = net, box = net.lockboxes.get(lockbox);
  let races = 2;
  net.carryOut = (...tx) => (races-- > 0 ? net.transfer(C(8), C(9), 1n) : carryOut.apply(net, tx));
  assert.equal((await tour.collect(1)).collected, toUnits("25"));
  races = 3;
  await assert.rejects(tour.sweep(), /The transaction failed, so nothing moved/);
  assert.match(said.at(-1), /^failed passerby: .*The transaction failed/);
  // Error numbers mean something else in the token, and a refusal of its own is not put down to the lockbox.
  await assert.rejects(tour.pay(1, toUnits("99999999")), (err) => /has too little of this token/.test(err.message) && err.refusal === undefined);
  assert.match(said.at(-1), /^failed buyer: Buyer sends 99,999,999 XLM/);
  net.include = () => ({ status: "ERROR" });
  await assert.rejects(tour.sweep(), /turned the transaction away before including it/);
  assert.equal(box.books.swept, 0n);
  net.failing = (method) => method === "requestAirdrop";
  await assert.rejects(tour.start(), /^Error: The testnet faucet did not fund G\w{55} \(fetch failed\)\. Try again in a moment\.$/);

  // `npm run playground -- --upload` sends the code although it is there, to see that this works.
  const anyway = visit({ forceUpload: true });
  await anyway.tour.start();
  assert.equal(anyway.said.filter((s) => /^done seller: Seller uploads/.test(s)).length, 2);
});

test("the tour on the front page goes from Start to the end, also on a testnet that has been wiped", async () => {
  const net = new Network().wiped();
  net.fund(G(EVE));
  const page = await open("index.html", { net });
  // The recorded lockbox is gone. What was recorded is shown as that, and its journal still adds up.
  assert.match(page.text("live-pill"), /^Showing the recorded run; the live lockbox could not be read$/);
  assert.match(page.text("journal-result"), /^matches/);

  /** The step that is shown after pressing a button, and the books: held, booked, applied, credits, parked, reserved, swept. */
  const press = async (button) => {
    await page.press(button);
    assert.match(page.text("tie"), /ties out/);
    return [page.document.querySelector("#step h4").textContent, page.text("tie").match(/\d+/g).join(" ")];
  };
  const invoice = [["Invoice the buyer", "0 0 0 0 0 0 0"], ["Pay the invoice's address", "0 0 0 0 0 0 0"]];
  assert.deepEqual([await press("Start"), await press("Record the invoice")], invoice);
  await press("I paid it from my own wallet");
  assert.match(page.text("oops"), /^Nothing has reached this invoice's address yet/);
  assert.deepEqual(await press("Send it"), ["Anyone can collect", "0 0 0 0 0 0 0"]);
  assert.match(page.text("step"), /30 XLM is sitting at the address, where there is still no contract/);
  assert.deepEqual(await press("Collect"), ["5 XLM too much came in", "30 30 25 5 0 0 0"]);
  assert.deepEqual(await press("Seller keeps it"), ["5 XLM too much came in", "30 30 25 5 0 0 0"]);
  assert.match(page.text("log"), /^SellerSeller tries to send the buyer's credit to the seller's own account refused: WrongRecipient/);
  assert.deepEqual(await press("Refund the buyer"), ["Now send money with no invoice at all", "25 25 25 0 0 0 0"]);
  assert.deepEqual(await press("Mis-send it"), ["Sweep to the treasury", "28 28 25 0 3 0 0"]);
  assert.deepEqual(await press("Sweep"), ["The books still tie out", "3 3 0 0 3 0 25"]);
  assert.match(page.text("step"), /treasury received 25 XLM\. The lockbox holds 3 XLM/);

  // A second invoice, paid in two parts: here, and from somewhere else.
  await press("Another invoice");
  await page.fill("amt-invoice", "10,5");
  await press("Record the invoice");
  assert.match(page.text("oops"), /amount/i);
  await page.fill("amt-invoice", "10");
  await press("Record the invoice");
  await page.fill("amt-pay", "4");
  await press("Send it");
  assert.deepEqual(await press("Collect"), ["Send the rest", "7 7 4 0 3 0 25"]);
  assert.match(page.text("step"), /Invoice 2 still needs 6 XLM/);
  const { href } = page.document.querySelectorAll(".open-inv")[1], address = page.document.querySelectorAll(".addr")[1].textContent;
  net.send(G(EVE), address, units(6));
  net.close();
  assert.equal((await press("I paid it from my own wallet"))[0], "Anyone can collect");
  assert.deepEqual(await press("Collect"), ["Now send money with no invoice at all", "13 13 10 0 3 0 25"]);
  assert.deepEqual(await press("Skip"), ["Sweep to the treasury", "13 13 10 0 3 0 25"]);

  // The buyer's page of that invoice, by the link beside it.
  const theirs = await open("pay.html", { net, query: href.slice(href.indexOf("?")) });
  assert.match(theirs.text("address"), new RegExp(address));
});
