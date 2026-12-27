// The seller's desk as its page is used: its own script, in a small browser
// (browser.mjs), on a network in memory (model.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { USDC } from "../docs/currency.js";
import { withNumber } from "../docs/invoice.js";
import { ledgerKeys, plain } from "../docs/ledger.js";
import { open } from "./browser.mjs";
import { C, G, LOCKBOX_CODE, Network, keyOf } from "./model.mjs";
import { ANN, BOB, CHECKER, EVE, ISSUER, SELLER, TREASURY, TUSD, browserOf, overheard, shop, short, units, varialOf } from "./shop.mjs";

/** Has the server give one part of what a lockbox keeps in its own record as `change` makes it: a list, empty for nothing at all. */
function meddled(net, box, name, change) {
  const right = net.entry.bind(net), id = ledgerKeys(S).instance(box.address).toXDR("base64");
  net.entry = (key, ledger) => right(key, ledger).map((found) => {
    if (key.toXDR("base64") !== id) return found;
    const { executable, storage } = found.val.value.val.instance;
    return { ...found, val: { value: { val: { instance: { executable, storage: storage.flatMap((part) => (S.scValToNative(part.key)[0] === name ? change(part) : [part])) } } } } };
  });
}

test("a lockbox is opened with test wallets, and opened once even if the answer is lost", async () => {
  const net = new Network({ issuer: G(ISSUER) }), shelf = new Map();
  for (const n of [TREASURY]) net.fund(G(n));
  net.close();
  const page = await open("desk.html", { net, shelf }), funding = overheard(net, page);
  await page.press("Use test wallets");
  assert.deepEqual([funding, page.warnings], [["Making three test accounts and asking the testnet faucet to fund them…"], []]);
  // Three accounts of this browser's, from the faucet. After testnet has been wiped they are the same three.
  const mine = () => Object.values(JSON.parse(shelf.get("tieout:test-wallets"))).map((secret) => S.Keypair.fromSecret(secret).publicKey()), three = mine();
  const wiped = new Network({ issuer: G(ISSUER) });
  for (const after of [net, wiped]) {
    if (after === wiped) await open("desk.html", { net: wiped, shelf });
    assert.deepEqual([three.length, mine(), await after.desk().missing(three)], [3, three, []]);
  }
  const other = async (page) => {
    const radio = page.document.querySelectorAll("input").find((i) => i.getAttribute("value") === "other");
    radio.checked = true;
    await page.fill(radio, "other");
    await page.fill("o-asset", `TUSD:${G(ISSUER)}`);
  };
  await other(page);
  assert.match(page.text("o-rules"), /does not freeze it or take it back today. It can give itself the power to do both at any time./);
  // The treasury offered is the seller's own account, which is given a trustline first. An opening that never went out is not remembered.
  const opening = overheard(net, page, (method, tx) => method === "sendTransaction" && tx.operations[0].func?.type === "hostFunctionTypeCreateContractV2");
  await page.press("Open the lockbox");
  assert.deepEqual([net.lockboxes.size, page.text("known")], [0, ""]);
  assert.deepEqual(opening, ["Opening the lockbox…", "Letting the treasury hold TUSD…", "Waiting for testnet…", "Preparing the lockbox…", "Waiting for testnet…"]);
  assert.match(page.text("bar"), /^The network did not take the transaction in the time it had\. It can no longer go through, and nothing was sent\./);
  // One that may have gone out, and nobody could be asked, is remembered as that. If it never did, another is opened and it is forgotten.
  let gone = false;
  net.failing = (method, tx) => (gone ||= method === "sendTransaction" && tx.operations[0].func?.type === "hostFunctionTypeCreateContractV2");
  await page.press("Open the lockbox");
  assert.match(page.text("known"), /^C\w{5}….{6} TUSD, [\d-]{10}\. Whether it was opened is not known: look before opening another$/);
  net.failing = (method) => method === "getTransaction" && net.lockboxes.size > 0;
  await page.press("Open the lockbox");
  assert.match(page.text("bar"), /Look at how things stand before doing it again/);
  assert.equal(net.lockboxes.size, 1);
  net.failing = () => false;
  await page.press("Open the lockbox");
  const [box] = net.lockboxes.values();
  assert.equal(net.lockboxes.size, 1);
  assert.match(page.text("bar"), /This lockbox had been opened after all/);
  assert.deepEqual(Object.fromEntries(new URL(page.url).searchParams), { lockbox: box.address }, "which transaction it was is not known, and not made up");
  assert.equal(page.document.activeElement?.id, "d-title", "the keyboard is at the top of the desk, not nowhere");
  assert.ok(page.text("d-line").includes(box.address));
  assert.equal(page.text("tie-line").slice(0, 8), "ties out");
  assert.equal(net.get(net.place(box.parties.treasury)).amount, 0n);
  const log = () => page.document.querySelectorAll("#log li span").map((said) => said.textContent);
  assert.deepEqual(log(), ["Trustline for TUSD"]);

  // The next day the same browser has the wallets, and a list of its lockboxes.
  const tomorrow = await open("desk.html", { net, shelf }), day = "TUSD, \\d{4}-\\d\\d-\\d\\d";
  assert.match(tomorrow.text("known"), new RegExp(`^${short(box.address)} ${day}$`));
  // One more on the same terms is a second lockbox. Nothing is asked for that is there already.
  await other(tomorrow);
  await tomorrow.press("Open the lockbox");
  const [, second] = net.lockboxes.values(), { lockbox, made } = Object.fromEntries(new URL(tomorrow.url).searchParams);
  assert.deepEqual([net.lockboxes.size, lockbox, tomorrow.text("bar"), tomorrow.text("log")], [2, second.address, "", "Opened the lockboxview"]);
  assert.deepEqual(tomorrow.went, []);
  tomorrow.back();
  assert.deepEqual(tomorrow.went, [tomorrow.url], "going back from a lockbox loads the page again");
  assert.match(made, /^[0-9a-f]{64}$/);
  assert.match((await open("desk.html", { net, shelf })).text("known"), new RegExp(`^${short(second.address)} ${day}${short(box.address)} ${day}$`));
  const back = await open("desk.html", { net, shelf, query: `?lockbox=${box.address}` });
  assert.match(back.text("who"), /^Your test wallets.*the seller and the treasury/);
  // Without its transaction in the link, the desk looks for what created the lockbox, and finds it.
  await back.unfold("books");
  assert.match(back.text("books"), /It was created with that code, so it has never run any othercreated in [0-9a-f]{64}/);
  // From then on this browser knows, and finds that transaction's own record even if nobody can list what the seller has done.
  net.failing = (method, url) => method === "history" && url.includes("/accounts/");
  const [known, stranger] = [await open("desk.html", { net, shelf, query: `?lockbox=${box.address}` }), await open("desk.html", { net, query: `?lockbox=${box.address}` })];
  for (const page of [known, stranger]) await page.pass(60_000);
  await known.unfold("books");
  assert.match(known.text("books"), /so it has never run any othercreated in [0-9a-f]{64}/);
  assert.match(stranger.text("alerts"), /Until this can be shown, your invoices' pages do not say where to pay\./);
});

test("the desk says how long the network has been paid to keep the lockbox, and that nothing is lost once it no longer is", async () => {
  const { net, box, seller } = await shop(), key = ledgerKeys(S), right = net.entry.bind(net);
  const kept = async (...days) => {
    const lives = new Map([key.instance(box.address), key.code(LOCKBOX_CODE)].map((k, i) => [k.toXDR("base64"), days[i] && net.ledger + days[i] * 17_280]));
    net.entry = (k, ledger) => right(k, ledger).map((entry) => ({ ...entry, liveUntilLedgerSeq: lives.get(k.toXDR("base64")) ?? entry.liveUntilLedgerSeq }));
    const page = await seller();
    await page.pass(15_000);
    return page.document.querySelectorAll("#books p").map((p) => p.textContent).find((text) => /The network has/.test(text));
  };
  const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  for (const days of [[30, 60], [60, 30]]) assert.match(await kept(...days), new RegExp(`^The network has been paid to keep it and its code until about ${day(30)}\\. `));
  for (const days of [[0, 60], [60, 0]]) assert.match(await kept(...days), /^The network has archived/);
  // It is paid for in ledgers, and when the network closes them twice as fast, they last half as long.
  net.setting("configSettingScpTiming", { scp_timing: { ledger_target_close_time_milliseconds: 2500 } });
  net.close();
  assert.match(await kept(30, 60), new RegExp(` until about ${day(15)}\\. `));
});

test("whoever has no wallet opens a lockbox with one press, and pays an invoice in it with a few more", async () => {
  const net = new Network(), page = await open("desk.html", { net }), steps = overheard(net, page);
  net.close();
  await page.press("Open one with test wallets");
  const [box] = net.lockboxes.values(), [seller, second, customer] = Object.values(JSON.parse(page.shelf.get("tieout:test-wallets"))).map((secret) => S.Keypair.fromSecret(secret).publicKey());
  assert.deepEqual([box.parties.seller, box.parties.treasury, box.parties.checker], [seller, seller, second]);
  assert.deepEqual(steps, ["Making three test accounts and asking the testnet faucet to fund them…", "Preparing the lockbox…", "Waiting for testnet…"]);
  assert.match(page.text("d-line"), new RegExp(`^${box.address}`));
  // The next lockbox is opened with the wallets there are.
  assert.ok((await open("desk.html", { net, shelf: page.shelf })).find("Open the lockbox"));

  await page.fill("n-amount", "25");
  assert.equal(page.document.getElementById("n-customer").value, customer);
  await page.press("Record it");
  await page.press("Copy link");
  assert.equal(page.shelf.has("tieout:keeps"), false, "what it tried the browser with is not left there");
  const theirs = await open("pay.html", { net, shelf: page.shelf, query: new URL(page.copied[0]).search });
  await theirs.press("Use a test wallet");
  await theirs.press("Pay with Test wallet 3");
  assert.equal(net.held(box.addressFor(1n)), units(25));
  await page.pass(10_000);
  await page.press("Collect 25 XLM");
  assert.deepEqual([box.invoiceAt(1n).status, box.books.applied], ["Paid", units(25)]);
});

test("before a lockbox is opened the desk says what the currency's issuer can do, and what would go wrong", async () => {
  const net = new Network({ issuer: G(ISSUER) }), shelf = browserOf(SELLER, CHECKER, ANN);
  for (const n of [SELLER, TREASURY, CHECKER, ANN]) net.fund(G(n));
  net.fund(G(77), { limit: null });
  net.fund(G(78), { amount: units(20), limit: units(500) });
  net.close();
  const page = await open("desk.html", { net }), said = () => page.text("bar").replace(/Close$/, "");
  const choose = async (kind, asset = `TUSD:${G(ISSUER)}`) => {
    const radio = page.document.querySelectorAll("input").find((i) => i.getAttribute("value") === kind);
    radio.checked = true;
    await page.fill(radio, kind);
    if (kind === "other") await page.fill("o-asset", asset);
    return page.text("o-rules");
  };
  assert.equal(page.text("o-rules"), "Nobody can freeze it or take it back.");
  assert.ok(page.document.getElementById("o-asset").hidden);
  const issued = `Issued by ${G(ISSUER)}.`;
  for (const [flags, rules] of [
    [0, `${issued} Its issuer does not freeze it or take it back today. It can give itself the power to do both at any time.`],
    [2, `${issued} Its issuer can freeze what anyone holds, a lockbox included. It can give itself the power to take it back at any time.`],
    [2 + 4, `${issued} Its issuer can freeze what anyone holds, a lockbox included.`],
    [2 + 8, `${issued} Its issuer can take it back from anyone, a lockbox included. If that happens the lockbox shows it, and nothing leaves until it is covered.`],
    [4, `${issued} Its issuer cannot freeze it or take it back, and has given up the power to change that.`],
    [1, "Its issuer approves each holder, and every invoice's address would be a new one. A lockbox does not work with it."],
  ]) {
    net.fund(G(ISSUER), { flags });
    net.close();
    assert.equal(await choose("other"), rules);
    assert.ok(!page.document.getElementById("o-asset").hidden);
  }
  assert.equal(await choose("other", ""), "");
  assert.equal(await choose("other", "TUSD"), "Write the currency as CODE:ISSUER, for example USDC:G…, or XLM.");
  assert.equal(await choose("other", `TUSD:${G(99)}`), "That issuer has no account on testnet.");
  assert.equal(await choose("USDC"), "That issuer has no account on testnet.");
  const [, circle] = USDC.split(":");
  net.fund(circle, { flags: 2 + 8 });
  net.close();
  assert.match(await choose("USDC"), new RegExp(`^Issued by ${circle}\\. Its issuer can take it back from anyone`));
  // The answer about the one before comes last, and is not shown for this one.
  let late;
  net.holding = (method, ...keys) => (late || !JSON.stringify(keys.map(plain)).includes(G(ISSUER)) ? undefined : new Promise((resolve) => { late = resolve; }));
  assert.equal(await choose("other"), "");
  await choose("XLM");
  late();
  await page.settle();
  net.holding = () => {};
  assert.equal(page.text("o-rules"), "Nobody can freeze it or take it back.");

  const attempt = async (treasury, checker) => {
    await page.fill("o-treasury", treasury);
    await page.fill("o-checker", checker);
    await page.press("Open the lockbox");
    return said();
  };
  await page.fill("o-treasury", G(TREASURY));
  for (const [key, value] of shelf) page.shelf.set(key, value);
  await page.press("Use test wallets");
  assert.match(page.text("who-opens"), /^Your test walletsTest wallet 1will be the seller.*Test wallet 2the second person.*Test wallet 3a customer/);
  assert.equal(page.document.getElementById("o-treasury").value, G(TREASURY), "what somebody typed is left alone");
  for (const missing of [["", G(CHECKER)], [G(TREASURY), ""]]) assert.equal(await attempt(...missing), "", "a browser does not send a form that lacks something");
  assert.equal(await attempt("the bank", G(CHECKER)), "The treasury is not a Stellar address.");
  assert.equal(await attempt(G(TREASURY), G(CHECKER).slice(1)), "The second person is not a Stellar address.");
  await choose("other");
  assert.equal(await attempt(G(TREASURY), G(CHECKER)), "That currency's issuer approves each holder, so invoices in it could not be paid at an address of their own.");
  net.fund(G(ISSUER));
  net.close();
  const useless = (why) => `The treasury ${why}, so it could not be paid. It cannot be changed once the lockbox is open.`;
  assert.equal(await attempt(G(77), G(CHECKER)), useless("has no trustline for TUSD"));
  assert.equal(await attempt(G(78), G(CHECKER)), useless("has a trustline that leaves room for only 480 TUSD"));
  assert.equal(await attempt(G(79), G(CHECKER)), useless("has no account on testnet yet"));
  const twoOfThem = "The two who release unexplained money together have to be two different accounts.";
  assert.equal(await attempt(G(TREASURY), G(SELLER)), twoOfThem);
  assert.equal(await attempt(C(5), G(SELLER)), twoOfThem, "a contract can be the treasury");
  assert.equal(net.lockboxes.size, 0);

  // With a wallet that is new to a testnet that was wiped: what is missing is put there first, and each step is listed.
  net.wiped();
  const before = { lockbox: C(9), symbol: "XLM", opened: "2026-12-01T09:00:00Z", unanswered: "on other terms" }, kept = new Map([["tieout:desks", JSON.stringify([before])]]);
  const fresh = await open("desk.html", { net, shelf: kept, wallet: varialOf(80) });
  await fresh.press("Connect Varial (Freighter)");
  assert.match(fresh.text("who-opens"), /^Your walletVarialwill be the sellerG\w{55}Use another wallet$/);
  assert.equal(fresh.document.getElementById("o-treasury").value, G(80));
  const other = fresh.document.querySelectorAll("input").find((i) => i.getAttribute("value") === "other");
  other.checked = true;
  for (const [field, value] of [[other, "other"], ["o-asset", `TUSD:${G(ISSUER)}`], ["o-treasury", G(TREASURY)], ["o-checker", G(CHECKER)]]) await fresh.fill(field, value);
  // The servers asked for it first have not heard of it yet.
  let unheard = 2;
  net.behind = (method) => (method === "getLedgerEntries" && net.lockboxes.size > 0 && unheard-- > 0 ? 9 : 0);
  const steps = overheard(net, fresh), sends = "Waiting for testnet…", code = "Putting the contract code on the network…";
  await fresh.press("Open the lockbox");
  assert.ok(unheard <= 0);
  assert.deepEqual(steps, ["Opening the lockbox…", "Asking the testnet faucet to create your account…", "Putting TUSD's contract on the network…", sends, code, sends, code, sends, "Preparing the lockbox…", sends]);
  assert.deepEqual(fresh.document.querySelectorAll("#log li").map((li) => li.textContent), ["Opened the lockboxview", "Code of the lockboxview", "Code of the collectorview", "Contract for TUSDview"]);
  assert.deepEqual([fresh.text("opening"), fresh.text("loading"), fresh.went], ["", "", []]);
  assert.deepEqual([fresh.text("money-actions"), fresh.text("tie-line")], ["", "ties out The lockbox holds 0 TUSD: 0 applied + 0 owed back + 0 unexplained."]);
  assert.deepEqual([fresh.find("Record it").disabled, fresh.find("Record it").title, fresh.document.getElementById("n-customer").value], [false, "", ""]);
  assert.throws(() => fresh.find("Journal (CSV)"), /there is no button/, "nothing has happened that a journal could tell of");
  assert.doesNotMatch(fresh.text("books"), /Journal hash/);
  const [box] = net.lockboxes.values(), name = short(box.address);
  assert.deepEqual([box.parties.seller, new URL(fresh.url).searchParams.get("lockbox"), fresh.document.title], [G(80), box.address, `Lockbox ${name} · TieOut`]);
  assert.match(fresh.text("who"), /^Your walletVarialthe seller/);
  assert.equal(fresh.text("invoices"), "None yet. Record one: it gets its own address, and a page to send to your customer.");
  assert.match(fresh.text("books"), /^Period 1No money has moved yet\.Close period 1/);
  // What was offered for one wallet does not stay behind when another takes its place: the treasury is for good.
  const swap = await open("desk.html", { net, shelf, wallet: varialOf(80) }), offered = () => ["o-treasury", "o-checker"].map((id) => swap.document.getElementById(id).value);
  assert.deepEqual(offered(), [G(SELLER), G(CHECKER)]);
  await swap.press("Use Varial instead");
  assert.deepEqual(offered(), ["", ""]);
  await swap.press("Connect Varial (Freighter)");
  assert.deepEqual(offered(), [G(80), ""]);
  assert.match((await open("desk.html", { net, shelf: kept })).text("known"), new RegExp(`^${name} TUSD, [\\d-]{10}${short(C(9))} XLM, 2026-12-01\\. Whether it was opened is not known`));
  // Somebody who has no part in it may look, and the buttons say whose they are.
  const visitor = await open("desk.html", { net, query: `?lockbox=${box.address}`, wallet: varialOf(EVE) });
  assert.match(visitor.text("who"), /^Who are you\?/);
  await visitor.press("Connect Varial (Freighter)");
  assert.match(visitor.text("who"), /^Your walletVarialno part in this lockbox/);
  assert.deepEqual([visitor.find("Record it").disabled, visitor.find("Record it").title], [true, `Only the seller, ${G(80)}, can record invoices`]);
  assert.deepEqual([visitor.find("Close period 1").disabled, visitor.find("Close period 1").title], [true, `Only the seller, ${G(80)}, can do this`]);
});

test("the new-invoice form refuses what is not meant, and records a number once", async () => {
  const { net, box, seller } = await shop({ invoices: [] });
  const page = await seller();
  const recorded = () => [1, 2, 3, 4, 5].filter((n) => box.get("Invoice", BigInt(n)));
  for (const [id, value, answer] of [
    ["n-note", `call me ${keyOf(9).secret()}`, /There is a secret key in this form/],
    ["n-amount", "1,250", /1250 or 1.25/],
    ["n-amount", "0,125", /./],
    ["n-number", "0", /whole number, from 1/],
    ["n-number", "12a", /whole number, from 1/],
    ["n-customer", G(9).slice(0, -1) + "A", /The customer's address is not a Stellar address/],
    ["n-customer", "Globex", /There is no address for "Globex" yet/],
  ]) {
    await page.fill("n-amount", "20");
    const before = page.document.getElementById(id).value;
    await page.fill(id, value);
    await page.press("Record it");
    assert.match(page.text("bar"), answer, value);
    assert.deepEqual(recorded(), []);
    await page.fill(id, before);
  }
  // The answer is lost. The form keeps the number, so pressing again cannot record a second one.
  await page.fill("n-amount", "20");
  await page.fill("n-note", "October retainer");
  net.failing = (method) => method === "getTransaction";
  await page.press("Record it");
  net.failing = () => false;
  await page.press("Record it");
  assert.match(page.text("bar"), /An invoice with that number is already recorded/);
  assert.deepEqual(recorded(), [1]);
  assert.match(page.text("invoices"), /1October retainer/, "and its note is kept");
  // One that is recorded leaves the form ready for the next, with the next number and the same customer.
  await page.fill("n-number", "2");
  const told = overheard(net, page);
  await page.press("Record it");
  assert.deepEqual(told, ["Recording invoice 2…", "Waiting for testnet…"]);
  const form = ["n-number", "n-amount", "n-customer", "n-note"].map((id) => page.document.getElementById(id).value);
  assert.deepEqual([recorded(), form, page.text("log")], [[1, 2], ["3", "", G(ANN), ""], "Recorded invoice 2view"]);
  assert.deepEqual(page.went, [], "a form is not sent anywhere else as well");
});

test("a sheet is shown as it was understood, recorded twenty to a signature, and not twice", async () => {
  const { net, box, seller } = await shop({ invoices: [] });
  const page = await seller();
  await page.unfold("many");
  const sheet = Array.from({ length: 25 }, (_, i) => `INV-${String(i + 1).padStart(4, "0")}\t1,2${10 + i}.50\t${G(BOB)}\tNote ${i + 1}`).join("\r\n");
  assert.equal(page.text("m-preview"), "", "nothing is said of an empty box");
  assert.ok(page.find("Fill in an example"));
  await page.fill("m-text", `Number\tAmount\tCustomer\tNote\r\n${sheet}`);
  assert.match(page.text("m-preview"), /25 invoices, 30,562.5 TUSD in all.Record all 25 \(2 signatures\)$/);
  assert.throws(() => page.find("Fill in an example"), /there is no button/, "nothing takes the place of what somebody has put there");
  assert.equal(page.document.querySelectorAll("#m-preview .oops").length, 0);
  const told = overheard(net, page);
  await page.press("Record all 25 (2 signatures)");
  assert.deepEqual(told, ["Recording 20 invoices with one signature…", "Waiting for testnet…", "Recording 5 invoices with one signature…", "Waiting for testnet…"]);
  assert.equal(page.text("bar"), "25 invoices recorded. Each has its own link, in the list.Close");
  assert.equal(box.get("Invoice", 25n).amount, units(1234.5));
  await page.fill("m-text", sheet);
  assert.equal(page.text("m-preview"), "25 of these rows are recorded already, with the same terms, and are left out.");
  await page.fill("m-text", `\t1,234.50\t${G(BOB)}`);
  assert.match(page.text("m-preview"), /One row has no number, and is for the same customer and amount as invoice 25, recorded already\. Recorded again, it becomes a second invoice: take out what is not new\.1 invoice, 1,234.5 TUSD in all\.Record it$/);
  await page.press(/^Download the list/);
  await page.pass(10_000);
  assert.equal(page.offered.size, 0, "the browser does not keep it for longer than it takes to save it");
  assert.match(await page.files.at(-1).text(), /\n25,INV-0025,1234.5,0,0,1234.5,TUSD,Open,,G\w{55},C\w{55},Note 25,http:/);

  // Lists are cut short where they get long, and say so. What is wrong is said for each row, and nothing can be recorded before it is right.
  const lines = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join("\n");
  await page.fill("m-text", lines(41, (i) => `${101 + i}\t1\t${G(ANN)}`));
  const listed = () => page.document.querySelectorAll("#m-preview tbody tr").length;
  assert.equal(listed(), 40);
  assert.match(page.text("m-preview"), /and 1 more\.41 invoices, 41 TUSD in all\.Record all 41 \(3 signatures\)$/);
  await page.fill("m-text", lines(40, (i) => `${101 + i}\t1\t${G(ANN)}`));
  assert.equal(listed(), 40);
  assert.doesNotMatch(page.text("m-preview"), / more\./);
  await page.fill("m-text", `${lines(8, (i) => `${201 + i}\tnothing\t${G(ANN)}`)}\n300\t1\t${G(ANN)}`);
  assert.deepEqual([listed(), page.document.querySelectorAll("#m-preview .oops div").map((d) => d.textContent.slice(0, 6))], [1, ["Row 1:", "Row 2:", "Row 3:", "Row 4:", "Row 5:", "Row 6:", "and 2 "]]);
  assert.equal(page.document.querySelectorAll("#m-preview button").length, 0);
  await page.fill("m-text", lines(6, (i) => `${201 + i}\tnothing\t${G(ANN)}`));
  assert.equal(page.document.querySelectorAll("#m-preview .oops div").length, 6, "all of them, and nothing about more");
  // One that can be recorded waits until nothing is wrong with the others, and nobody among them is unknown.
  await page.fill("m-text", `301\t1\t${G(ANN)}\n302\tnothing\t${G(ANN)}\n303\t1\tInitech`);
  assert.match(page.text("m-preview"), /^Row 2: .*One customer has no address here yet\..*1 invoice, 1 TUSD in all\.$/);
  assert.deepEqual(page.document.querySelectorAll("#m-preview button").map((b) => b.textContent), ["Remember it"]);
  await page.fill("m-text", lines(8, (i) => `\t${1210 + i}.5\t${G(BOB)}`));
  assert.match(page.text("m-preview"), /8 rows have no number, and are for the same customer and amount as invoices 1, 2, 3, 4, 5, 6 and others, recorded already\. Recorded again, they become second invoices: take out what is not new\.8 invoices, /);
  await page.fill("m-text", lines(6, (i) => `\t${1210 + i}.5\t${G(BOB)}`));
  assert.match(page.text("m-preview"), /as invoices 1, 2, 3, 4, 5, 6, recorded already\./);
  // On another computer the sheet is where the notes still are.
  const elsewhere = await seller();
  assert.doesNotMatch(elsewhere.text("invoices"), /Note 7/);
  await elsewhere.unfold("many");
  await elsewhere.fill("m-text", sheet.split("\r\n")[6]);
  assert.match(elsewhere.text("m-preview"), /^Invoice 7 is recorded already, with the same terms, and is left out\./);
  await elsewhere.fill("m-text", `7\t1,216.50\t${G(BOB)}`);
  assert.equal(elsewhere.text("m-preview"), "Invoice 7 is recorded already, with the same terms, and is left out.", "there is no note to keep");
  await elsewhere.fill("m-text", sheet.split("\r\n")[6]);
  await elsewhere.press("Keep what the list says of it in this browser");
  await elsewhere.fill("m-text", sheet);
  await elsewhere.press("Keep what the list says of them in this browser");
  assert.match(elsewhere.text("invoices"), /Note 7/);
  assert.equal(elsewhere.text("m-preview"), "25 of these rows are recorded already, with the same terms, and are left out.");
  await elsewhere.fill("m-text", `7\t1,216.50\tAcme Ltd ${G(BOB)}`);
  await elsewhere.press("Keep what the list says of it in this browser");
  assert.match(elsewhere.text("invoices"), /Acme Ltd/);
  // Twenty go with one signature.
  await page.fill("m-text", `${sheet}\n${lines(20, (i) => `${31 + i}\t1\t${G(ANN)}`)}`);
  assert.match(page.text("m-preview"), /left out\.20 new invoices, 20 TUSD in all\.Record all 20$/);
  await page.press("Record all 20");
  assert.equal(page.text("bar"), "20 invoices recorded. Each has its own link, in the list.Close");
  assert.match(page.text("log"), /^Recorded invoices 31 to 50viewRecorded invoices 21 to 25viewRecorded invoices 1 to 20view$/);
  assert.deepEqual([page.document.getElementById("m-text").value, page.text("m-preview")], ["", ""]);
});

test("the list an accounting program exports asks once whose address each name is, and is recorded under the seller's own numbers", async () => {
  const { net, box, address, send, seller } = await shop({ invoices: [] });
  const page = await seller(), listed = (page) => page.document.querySelectorAll("#invoices tbody tr").map((tr) => tr.children.slice(0, 3).map((cell) => cell.textContent).join(" | "));
  await page.unfold("many");
  await page.press("Fill in an example");
  const left = "One is left out because there is nothing to pay on it, or not yet.";
  assert.equal(page.text("m-preview"), `${left}One customer has no address here yet. Give each theirs, this once: it is where any overpayment goes back to.Northwind StudioRemember it`);
  // A row that is wrong is one reason not to record anything yet, and a customer without an address another.
  const example = page.document.getElementById("m-text").value;
  await page.fill("m-text", `${example}\nNorthwind Studio,INV-0103,,,,nothing,nothing,TUSD,Awaiting Payment`);
  assert.equal(page.document.querySelectorAll("#m-preview .oops div").length, 1);
  assert.deepEqual(page.document.querySelectorAll("#m-preview button").map((b) => b.textContent), ["Remember it"]);
  await page.fill("m-text", `${example}\nNorthwind Studio,INV-0097,,,,10.00,0.00,TUSD,Paid`);
  assert.match(page.text("m-preview"), /^2 are left out because there is nothing to pay on them, or not yet\./);
  await page.fill("m-text", "Invoice no,Type,Client,Total\n1,Credit note,Initech,5.00\n2,Quote,Initech,5.00");
  assert.equal(page.text("m-preview"), "2 rows are left out because they are not invoices: Credit note, Quote.");
  await page.fill("m-text", example);
  // Of the test wallets one is a customer, and is offered. Any other address is typed.
  assert.equal(page.document.getElementById("m-who-0").value, G(ANN));
  for (const [typed, answer] of [[G(ANN).slice(0, -1), /^What is there for Northwind Studio is not a Stellar address\./], ["", /^Give an address first\./]]) {
    await page.fill("m-who-0", typed);
    await page.press("Remember it");
    assert.match(page.text("bar"), answer);
    assert.equal(page.document.getElementById("m-who-0").value, typed, "what was typed is still there");
  }
  await page.fill("m-who-0", ` ${G(ANN)} `);
  await page.press("Remember it");
  const [ann, bob] = [ANN, BOB].map((n) => short(G(n)));
  assert.equal(page.text("m-preview"), `No. TUSD Customer101 1,200 Northwind Studio ${ann}102 48.5 Northwind Studio ${ann}${left}2 invoices, 1,248.5 TUSD in all.Record all 2`);
  await page.press("Record all 2");
  const recorded = [`102INV-0102: Hosting | Northwind Studio${ann} | 48.5`, `101INV-0101: Website, second half | Northwind Studio${ann} | 1,200`];
  assert.deepEqual(listed(page), recorded);

  // From then on the name will do, there and in the form. A new one is given its address there, by writing both.
  const names = () => page.document.querySelectorAll("#n-names option").map((o) => o.value);
  assert.deepEqual(names(), ["Northwind Studio"]);
  for (const [number, customer] of [["103", "northwind  studio"], ["104", `Globex Corp. <${G(BOB)}>`]]) {
    for (const [field, value] of [["n-number", number], ["n-amount", "10"], ["n-customer", customer]]) await page.fill(field, value);
    await page.press("Record it");
  }
  assert.deepEqual(listed(page), [`104 | Globex Corp.${bob} | 10`, `103 | Northwind Studio${ann} | 10`, ...recorded]);
  assert.deepEqual(names(), ["Northwind Studio", "Globex Corp."]);

  // A file does as well as pasting: here one out of Excel on Windows, with two customers nobody knows yet, and what is not an invoice.
  const input = page.document.getElementById("m-file"), before = page.text("bar");
  input.files = [];
  await page.fill("m-file", "");
  await page.wait();
  assert.equal(page.text("bar"), before, "somebody who chooses none has not done anything wrong");
  const file = (text) => ({ arrayBuffer: async () => Uint8Array.from([...text].map((c) => c.charCodeAt(0))).buffer });
  input.files = [file("PK\u0003\u0004")];
  await page.fill("m-file", "C:\\fakepath\\list.xlsx");
  await page.wait();
  assert.match(page.text("bar"), /^This file is a workbook\. Save it as CSV first/);
  input.files = [file("Invoice no;Type;Client;Total\r\n2026-105;Invoice;Caf\xe9 Zo\xeb;1.250,00\r\n2026-106;Invoice;Initech;300,00\r\n2026-107;Credit note;Initech;300,00\r\n2026-108;Invoice;Initech;12,50\r\n")];
  await page.fill("m-file", "C:\\fakepath\\list.csv");
  await page.wait();
  assert.equal(input.value, "", "the same file can be chosen again");
  const asks = "2 customers have no address here yet. Give each theirs, this once: it is where any overpayment goes back to.Caf\xe9 Zo\xebInitechRemember them";
  assert.equal(page.text("m-preview"), `One row is left out because it is not an invoice: Credit note.${asks}`);
  assert.deepEqual([0, 1].map((i) => page.document.getElementById(`m-who-${i}`).value), ["", ""], "with more than one, nobody can say whose the test customer's address is");
  // What is typed outlives the page being drawn again, also while somebody is typing.
  await page.fill("m-who-1", G(EVE));
  const field = page.document.activeElement;
  send(ANN, address(101), 1);
  await page.until(() => page.text("tiles").includes("booked1"));
  assert.equal(field.id, "m-who-1");
  assert.ok(field.isConnected && page.document.activeElement === field, "nor is it another field with the same in it");
  await page.press("Remember them");
  assert.match(page.text("m-preview"), /One customer has no address here yet\..*Caf\xe9 Zo\xebRemember it2 invoices, 312\.5 TUSD in all\.$/, "one of them for now, and nothing can be recorded yet");
  await page.fill("m-who-0", G(BOB));
  await page.press("Remember it");
  assert.match(page.text("m-preview"), /3 invoices, 1,562\.5 TUSD in all\.Record all 3$/);
  await page.press("Record all 3");
  assert.deepEqual(listed(page).slice(0, 3), [`20261082026-108 | Initech${short(G(EVE))} | 12.5`, `20261062026-106 | Initech${short(G(EVE))} | 300`, `20261052026-105 | Caf\xe9 Zo\xeb${bob} | 1,250`]);

  // What comes for them is stated as a bank would, by name and by the seller's own numbers.
  send(ANN, address(101), 1199);
  send(ANN, address(102), 50);
  await page.pass(30_000);
  await page.press("Collect 1,250 TUSD");
  assert.match(page.text("credits"), new RegExp(`102 1\\.5 Northwind Studio${ann} Refund`));
  await page.press("Refund");
  assert.match(page.text("bar"), /^1\.5 TUSD went back to Northwind Studio\./);
  await page.press("Statement of period 1 (CSV)");
  const statement = (await page.files.at(-1).text()).trimEnd().split("\n");
  assert.deepEqual(statement.map((line) => line.replace(/^\d{4}-\d\d-\d\d,/, "")), ["Date,Amount,Payee,Description,Reference,Balance", "1200.00,Northwind Studio,Invoice INV-0101,INV-0101,1200.00",
    "48.50,Northwind Studio,Invoice INV-0102,INV-0102,1248.50", "1.50,Northwind Studio,More than was due on invoice INV-0102,INV-0102,1250.00", `-1.50,Northwind Studio,"Paid back, invoice INV-0102",INV-0102,1248.50`]);

  assert.match(page.text("books"), /Close period 1A statement has the columns accounting programs take from a bank\. That of a closed period no longer changes,/);

  // Each period has its own, which begins where the one before was closed. One in which nothing moved has none.
  const stated = async (press) => { await press(); return (await page.files.at(-1).text()).trimEnd().split("\n").slice(1).map((line) => line.split(",").slice(1).join()); };
  const periods = () => page.document.querySelectorAll("#books tbody tr").map((tr) => [0, 2, 3, 5].map((i) => tr.children[i].textContent));
  await page.press(/^Send .* to the treasury$/);
  await page.press("Close period 1");
  assert.match(page.text("bar"), /^Period 1 is closed: the contract has certified its books\./);
  assert.throws(() => page.find("Statement of period 2 (CSV)"), /there is no button/);
  await page.press("Close period 2");
  send(ANN, address(103), 10);
  await page.pass(30_000);
  await page.press("Collect 10 TUSD");
  assert.deepEqual(periods(), [["2", "2", "1,248.5", ""], ["1", "2", "1,248.5", "Statement"]]);
  assert.deepEqual(await stated(() => page.press("Statement of period 3 (CSV)")), ["10.00,Northwind Studio,Invoice 103,103,10.00"]);
  const first = await stated(() => page.press("Statement"));
  assert.deepEqual([first.length, first.at(-1)], [5, "-1248.50,Treasury,Moved to the treasury,,0.00"]);

  // Another browser knows none of this. The list this one gives brings all of it there.
  await page.press("Download the list with links (CSV)");
  const list = await page.files.at(-1).text(), elsewhere = await seller();
  assert.match(listed(elsewhere)[0], /^20261082026-108 \| Initech|^2026108 \| G/);
  assert.doesNotMatch(elsewhere.text("invoices"), /Initech|INV-/);
  await elsewhere.unfold("many");
  await elsewhere.fill("m-text", list);
  assert.equal(elsewhere.text("m-preview"), "7 of these rows are recorded already, with the same terms, and are left out.Keep what the list says of them in this browser");
  await elsewhere.press("Keep what the list says of them in this browser");
  assert.deepEqual([listed(elsewhere), elsewhere.text("m-preview")], [listed(page), "7 of these rows are recorded already, with the same terms, and are left out."]);
  // Recorded in another lockbox, only what is still to be paid would be asked for.
  assert.deepEqual(list.trimEnd().split("\n").slice(1, 4).map((line) => line.split(",").slice(0, 8).join()), ["101,INV-0101,1200,0,1200,0,TUSD,Paid", "102,INV-0102,48.5,0,48.5,0,TUSD,Paid", "103,,10,0,10,0,TUSD,Paid"]);
  assert.equal(box.books.receipts, 3n);
});

test("the desk asks about network fees when a call costs more than it should, and not before", async () => {
  const { net, box, address, send, seller } = await shop({ invoices: Array.from({ length: 10 }, (_, i) => [i + 1, 100, ANN]) });
  // The dearest that each call gets: the journal's page is nearly full, so every one brings the next page along.
  for (let i = 0; i < 38; i++) { send(EVE, box.address, 1); net.call(box.address, "park"); }
  for (let n = 1; n <= 10; n++) send(ANN, address(n), 100);
  const page = await seller();
  await page.press("Collect 1,000 TUSD");
  assert.equal(box.books.applied, units(1000));
  await page.unfold("many");
  const list = (from) => Array.from({ length: 20 }, (_, i) => `${from + i}\t1\t${G(ANN)}`).join("\n");
  await page.fill("m-text", list(101));
  await page.press("Record all 20");
  assert.match(page.text("bar"), /^20 invoices recorded/);
  assert.deepEqual(page.asked, []);

  // Nobody has paid for the contract's code for a while, or the server says so: that is for the seller to decide.
  const right = net.simulate.bind(net);
  net.simulate = (now, tx) => {
    const sim = right(now, tx), dearer = String(Number(sim.minResourceFee) + 120_000_000);
    if (sim.stateChanges.length) sim.transactionData.setResourceFee(dearer);
    return sim;
  };
  await page.fill("m-text", list(201));
  await page.press("Record all 20");
  assert.match(page.text("bar"), /^This could cost up to 1[3-5]\.\d+ XLM in network fees, far more than such a call usually does, so it was not prepared\./);
  assert.equal(box.get("Invoice", 201n), undefined);
  page.agrees = true;
  await page.press("Record all 20");
  assert.equal(box.get("Invoice", 220n).amount, units(1));
  await page.press("Send 1,000 TUSD to the treasury");
  const [once, twice, other] = page.asked;
  assert.equal(page.asked.length, 3);
  assert.equal(once, twice);
  assert.match(once, /could cost up to 1[3-5]\.\d+ XLM in network fees\. Such a call usually costs less than 5\./);
  assert.match(other, /could cost up to 12\.\d+ XLM in network fees\. Such a call usually costs a few hundredths of one\./);
});

test("a list that got half way is finished by pressing again, and no invoice is recorded twice", async () => {
  const { box, seller } = await shop({ invoices: [] });
  let signed = 0;
  const page = await seller({ shelf: new Map(), wallet: varialOf(SELLER, async () => ++signed !== 2) });
  await page.press("Connect Varial (Freighter)");
  await page.unfold("many");
  // None has a number of its own, and two are for the same customer and amount.
  await page.fill("m-text", Array.from({ length: 25 }, (_, i) => `\t${i === 24 ? 24 : i + 1}\t${G(BOB)}\tNote ${i + 1}`).join("\n"));
  await page.press("Record all 25 (2 signatures)");
  assert.equal(page.text("bar"), "The user declined.Close");
  assert.match(page.text("m-preview"), /^No\. TUSD Customer21 21 .*20 of these rows are recorded already, with the same terms, and are left out\.5 new invoices, 114 TUSD in all\.Record all 5$/);
  await page.press("Record all 5");
  const all = Array.from({ length: 27 }, (_, i) => box.get("Invoice", BigInt(i + 1))?.amount ?? null);
  assert.deepEqual(all, [...Array.from({ length: 24 }, (_, i) => units(i + 1)), units(24), null, null]);
  assert.match(page.text("invoices"), /25Note 25.*21Note 21.*1Note 1/);
  assert.equal(signed, 3);
});

test("a month at the desk: collect, cancel, refund, release what nobody explained, send it to the treasury, close", async () => {
  const { net, box, address, send, seller } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 300, BOB], [4, 70, ANN]] });
  const page = await seller();
  // What cannot be undone is asked twice, and the second half of a double click is no answer.
  assert.throws(() => page.find("Cancel"), /there is no button/, "what is not done every day is folded away");
  await page.unfold("more-4");
  await page.pass(1000);
  const cancel = page.find("Cancel");
  cancel.click();
  cancel.click();
  await page.settle();
  assert.deepEqual([cancel.textContent, box.invoiceAt(4n).status], ["Cancel 4 for good?", "Open"]);
  await page.press("Cancel 4 for good?");
  assert.equal(page.text("bar"), "Invoice 4 is cancelled. Anything that still arrives is owed back to its customer.Close");

  send(ANN, address(1), 520);
  await page.until(() => page.text("tiles").includes("booked520"));
  // The list has just been drawn again. A press that was already on its way does nothing.
  page.find("Collect").click();
  await page.settle();
  assert.equal(box.books.applied, 0n);
  assert.equal(page.find("This just changed").textContent, "This just changed");
  await page.press("Collect 520 TUSD");
  assert.match(page.text("log"), /^Collected 520 TUSD for invoice 1view/);
  assert.equal(page.text("bar"), "Collected and booked.Close");
  assert.match(page.text("tie-line"), /Added up one by one, what the invoices were paid and what the receipt still owes back come to the same as the books\.$/);
  assert.doesNotMatch(page.text("credits"), /smaller/);
  assert.match(page.text("books"), / 1 movement of money so far\. /);
  // One of the servers asked for the receipts afterwards has not heard of it yet. What it says is not shown.
  let late = 2;
  net.behind = (method, ...keys) => (method === "getLedgerEntries" && keys.some((key) => /"Receipt"/.test(JSON.stringify(plain(key)))) && late-- > 0 ? 1 : 0);
  await page.press("Refund");
  assert.ok(late <= 0);
  assert.equal(page.text("bar"), `20 TUSD went back to ${short(G(ANN))}.Close`);
  assert.throws(() => page.find("Refund"), /there is no button/);
  assert.match(page.text("tie-line"), /^ties out/);
  net.behind = () => 0;

  // Two of Bob's transfers with nothing said. The oldest invoice that fits is offered, and what the seller picks instead stays picked.
  const tx = send(BOB, box.address, 300);
  await page.pass(10_000);
  const picks = () => page.document.querySelectorAll("select");
  assert.equal(picks()[0].value, "", "two invoices fit, so neither is chosen for them");
  await page.fill(picks()[0], "3");
  send(EVE, box.address, 1);
  await page.pass(10_000);
  assert.equal(picks().length, 1, "nothing is drawn under somebody who is choosing");
  page.document.getElementById("n-note").focus();
  await page.pass(10_000);
  assert.deepEqual(picks().map((p) => p.value), ["3", ""]);
  assert.doesNotMatch(page.text("strays"), /smaller|no longer lists/);
  await page.press("Propose");
  assert.equal(box.proposal(Buffer.from(tx, "hex"), 0).invoice, 3n);
  await page.press("Copy a link for the second person");

  // The second person, in a browser of their own that has never seen this lockbox. What is proposed is there, whether or not it can be found out who sent the money.
  net.failing = (method) => method === "getEvents";
  const { search, hash } = new URL(page.copied.at(-1)), second = await open("desk.html", { net, query: search + hash, shelf: browserOf(CHECKER) });
  for (const wait of [0, 60_000]) {
    await second.pass(wait);
    assert.match(second.text("strays"), /300 TUSD for invoice 3 is proposed\.Looking for the transfer it cites\.Invoice 3 is for G\w{5}….{6}, and 300 TUSD is due on it\.Approve/);
    assert.match(second.text("books"), /^Period 1matches 3 movements of money so far\. The contract keeps every one, and together they give exactly the hash it keeps of them\./);
  }
  assert.deepEqual([second.document.scrolledTo, page.document.scrolledTo], ["strays", undefined], "and brings them to it");
  net.failing = () => false;
  await second.pass(10_000);
  assert.match(second.text("strays"), new RegExp(`300 TUSD for invoice 3 is proposed.The transfer it cites brought 300 TUSD from ${G(BOB).slice(0, 6)}`));
  assert.ok(second.find("Withdraw").disabled);
  await second.press("Approve 300 TUSD for invoice 3");
  assert.equal(box.invoiceAt(3n).status, "Paid");

  await page.pass(10_000);
  assert.equal(page.find("Send 800 TUSD to the treasury").className, "go");
  await page.press("Send 800 TUSD to the treasury");
  assert.equal(page.text("bar"), "800 TUSD is in the treasury.Close");
  await page.press("Close period 1");
  assert.match(page.text("books"), /^Period 2matches 5 movements of money so far/);
  const closed = box.get("Snapshot", 1), [line] = page.document.querySelectorAll("#books tbody tr");
  assert.deepEqual(line.children.map((td) => td.textContent), ["1", `${new Date(Number(closed.timestamp) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`, "2", "800", closed.journal, "Statement"]);
  assert.ok(page.find("Close period 2"));
  assert.match(page.text("tie-line"), /^ties out The lockbox holds 1 TUSD: 0 applied \+ 0 owed back \+ 1 unexplained\./);
  assert.deepEqual(page.warnings, []);
});

test("the desk lists what there is, however much and however old, and says what it leaves out", async () => {
  const { net, box, made, address, send, seller } = await shop({ invoices: [[1, 5, ANN], [2, 300, BOB], [3, 40, ANN], [20260077, 9, BOB]] }), call = (...args) => net.call(box.address, ...args);
  const page = await seller(), said = () => page.text("bar").replace(/Close$/, "");
  // Paid, and then overpaid 53 times, by every sum from 1 to 53 and in no order.
  for (let n = 0; n <= 53; n++) {
    send(ANN, address(1), (n * 23) % 54 || 5);
    call("collect", 1n);
  }
  net.close();
  await page.pass(10_000);
  assert.equal(page.document.querySelectorAll("#credits tbody tr").length, 50);
  assert.match(page.text("credits"), /and 3 smaller, 6 TUSD in all\. They are listed as the ones above are refunded, and each customer can take theirs back from the invoice's own page\.$/);
  assert.match(page.text("tie-line"), /^ties out The lockbox holds 1,436 TUSD: 5 applied \+ 1,431 owed back \+ 0 unexplained\. Added up one by one, what the invoices were paid and what the 54 receipts still owe back come to the same as the books\.$/);

  // A transfer of more than the invoice it turns out to be for.
  const large = send(BOB, box.address, 500);
  await page.pass(10_000);
  await page.fill(page.document.querySelector("select"), "2");
  await page.press("Propose");
  assert.equal(said(), "Proposed. The second person has to agree before it counts.");
  await page.press("Withdraw");
  await page.press("Propose");
  await page.press("Reject");
  await page.press("Propose");
  await page.press("Approve 500 TUSD for invoice 2");
  assert.equal(said(), "Released to invoice 2.");
  assert.match(page.text("strays"), /200 TUSD left of 500 TUSD from G\w{5}….{6}, 20\d\d-\d\d-\d\d \d\d:\d\d UTC\. It carries no reference\. The transfer\./);
  assert.deepEqual(page.document.querySelectorAll("#log li").map((li) => li.textContent.replace(/view$/, "")), ["Approved 500 TUSD for invoice 2, receipt 55", "Proposed that 500 TUSD pays invoice 2",
    "Rejected a proposal for invoice 2", "Proposed that 500 TUSD pays invoice 2", "Withdrew a proposal for invoice 2", "Proposed that 500 TUSD pays invoice 2"]);

  // Asked whether it is meant for good, a button goes back to what it was.
  await page.unfold("more-20260077");
  await page.press("Cancel");
  assert.ok(page.find("Cancel 20260077 for good?"));
  await page.pass(6000);
  assert.ok(page.find("Cancel"));
  // A note goes into a spreadsheet as text, whatever it looks like.
  for (const [n, note, cell] of [[4, "=HYPERLINK(1)", "'=HYPERLINK(1)"], [5, 'the "big" one, late', '"the ""big"" one, late"']]) {
    for (const [field, value] of [["n-number", n], ["n-amount", "1"], ["n-customer", G(ANN)], ["n-note", note]]) await page.fill(field, String(value));
    await page.press("Record it");
    assert.equal(said(), `Invoice ${n} is recorded. Copy its link from the list and send it to your customer.`);
    await page.press("Download the list with links (CSV)");
    assert.ok((await page.files.at(-1).text()).includes(`,${cell},http`));
  }

  // The network's list goes back a week, and the contract's own to the beginning. All that is lost with the first is who sent money nobody has explained, unless this browser has kept that.
  net.close(125_000);
  for (const [visit, strays] of [
    [{ shelf: page.shelf }, /200 TUSD left of 500 TUSD from G/],
    [{}, /200 TUSD of it came by transfers the network no longer lists: it keeps a week of them\. Such money can still be released, from a script, by citing the transaction it came in\./],
  ]) {
    const later = await seller(visit);
    await later.until(() => !/Looking for/.test(later.text("strays")));
    assert.match(later.text("books"), /^Period 1matches 56 movements of money so far\. The contract keeps every one/);
    assert.match(later.text("strays"), strays);
    assert.deepEqual(later.document.querySelectorAll("#invoices tr a").filter((a) => /^\d+$/.test(a.textContent)).map((a) => a.textContent), ["5", "4", "20260077", "3", "2", "1"], "newest first, in the order they were recorded");
    assert.equal(later.document.getElementById("n-number").value, "20260078", "a new one gets the number after the highest");
  }

  // What is proposed of money that old is there for the second person too. Until the week's list has been read, nothing is said to be missing from it.
  call("propose", Buffer.from(large, "hex"), 0, 3n, units(40));
  net.close();
  const waiting = [];
  net.holding = (method) => (["getEvents", "history"].includes(method) ? new Promise((resolve) => { waiting.push(resolve); }) : undefined);
  const asked = await seller({ shelf: browserOf(CHECKER) });
  assert.match(asked.text("strays"), /40 TUSD for invoice 3 is proposed\.Looking for the transfer it cites\./);
  assert.doesNotMatch(asked.text("books"), /What was checked/, "nothing has been yet");
  net.holding = () => {};
  for (const answer of waiting.splice(0)) answer();
  await asked.until(() => !/Looking/.test(asked.text("strays")) && /What was checked about this lockbox$/.test(asked.text("books")));
  assert.match(asked.text("strays"), /This page has not found the transfer it cites among those into this lockbox that the network still lists\. Look at it yourself before you approve\./);

  // Once some of it is released, whoever saw it proposed has the rest on the list. Only who sent it is not known.
  call("approve", Buffer.from(large, "hex"), 0, 3n, units(40));
  net.close();
  net.holding = (method) => (method === "getEvents" ? new Promise((resolve) => { waiting.push(resolve); }) : undefined);
  const rest = await seller({ shelf: asked.shelf });
  assert.match(rest.text("strays"), /160 TUSD\. Who sent it is being looked up\. The transfer\./);
  net.holding = () => {};
  for (const answer of waiting.splice(0)) answer();
  await rest.until(() => !/being looked up/.test(rest.text("strays")));
  assert.match(rest.text("strays"), /160 TUSD\. It is older than the week of transfers that the network lists, so who sent it is not known here\. The transfer\./);

  // The journal's first page is missing from what a server says. Nothing is made of the rest.
  const all = net.entry.bind(net);
  net.entry = (key, ledger) => (/"Journal"/.test(JSON.stringify(plain(key))) ? [] : all(key, ledger));
  const early = await seller();
  assert.equal(early.text("fatal"), "This lockbox could not be read: The testnet server left out something that this lockbox keeps, so nothing it says is shown. Try again in a moment.");
  net.entry = all;
  assert.match((await seller()).text("books"), /^Period 1matches 57 movements .*Statement of period 1 \(CSV\)Journal \(CSV\)/);

  // From the front of the desk: an address, a link, or neither.
  for (const [typed, to] of [[box.address, { lockbox: box.address }], [`https://tieout.example/desk.html?lockbox=${box.address}&made=${made}`, { lockbox: box.address, made }], [G(1), null]]) {
    const front = await open("desk.html", { net });
    await front.fill("g-lockbox", typed);
    await front.press("Go to its desk");
    assert.deepEqual(front.went.map((url) => Object.fromEntries(new URL(url).searchParams)), to ? [to] : []);
    assert.equal(front.text("bar"), to ? "" : "That is not a lockbox's address. One starts with C and has 56 characters.Close");
  }
});

test("the desk says who is at it, lets them do what is theirs, and tells what it is doing meanwhile", async () => {
  const { net, box, address, send, seller } = await shop();
  send(ANN, address(1), 500);
  const parts = (page) => page.document.querySelectorAll("#who .wallet small").map((part) => part.textContent);
  const page = await seller();
  assert.deepEqual([page.text("who").slice(0, 17), parts(page)], ["Your test wallets", ["the seller", "the second person", "a customer"]]);
  const customer = () => page.document.getElementById("n-customer").value;
  assert.equal(customer(), G(ANN));
  await page.press("Use Varial instead");
  assert.match(page.text("who"), /^Who are you\?/);
  assert.equal(customer(), "", "the test customer is offered with the test wallets only");
  await page.unfold("many");
  await page.fill("m-text", "");
  assert.equal(page.text("m-example"), "", "and so is the example, which is about that customer");
  assert.deepEqual([page.find("Collect 500 TUSD").disabled, page.find("Collect 500 TUSD").title], [true, "Only a connected wallet can do this"]);
  for (const [n, part] of [[SELLER, "the seller"], [CHECKER, "the second person"], [TREASURY, "the treasury"], [BOB, "a customer"], [EVE, "no part in this lockbox"]]) {
    const visitor = await seller({ shelf: new Map(), wallet: varialOf(n) });
    await visitor.press("Connect Varial (Freighter)");
    assert.equal(visitor.text("bar"), "");
    assert.deepEqual([visitor.text("who").slice(0, 11), parts(visitor), visitor.find("Collect 500 TUSD").disabled, visitor.find("Close period 1").disabled], ["Your wallet", [part], false, n !== SELLER], part);
  }

  // While a wallet is asked, the page says what it waits for, and nothing else can be begun.
  let answer;
  const asked = [], mine = await seller({ shelf: new Map(), wallet: varialOf(SELLER, (xdr) => new Promise((resolve) => { asked.push(xdr); answer = resolve; })) });
  await mine.press("Connect Varial (Freighter)");
  await mine.pass(1000);
  const bar = mine.document.getElementById("bar"), working = () => mine.document.body.classList.contains("working");
  mine.find("Collect 500 TUSD").click();
  await mine.until(() => asked.length === 1);
  assert.match(mine.text("bar"), /^Waiting for Varial to sign\. The network fee is at most 0\.\d+ XLM…$/);
  assert.deepEqual([bar.className, working()], ["bar", true]);
  mine.find("Close period 1").click();
  await mine.pass(20_000);
  assert.deepEqual([asked.length, mine.text("bar").slice(0, 26)], [1, "Waiting for Varial to sign"]);
  answer(false);
  await mine.wait();
  assert.deepEqual([mine.text("bar"), bar.className, working(), box.books.applied], ["The user declined.Close", "bar bad", false, 0n]);
  await mine.press("Close");
  assert.ok(bar.hidden);
  let sending = "";
  net.failing = (method) => { if (method === "sendTransaction") sending = mine.text("bar"); return false; };
  await mine.pass(1000);
  mine.find("Collect 500 TUSD").click();
  await mine.until(() => asked.length === 2);
  answer(true);
  await mine.wait();
  assert.deepEqual([sending, bar.className, box.books.applied], ["Waiting for testnet…", "bar", units(500)]);
  assert.match(mine.text("log"), /^Collected 500 TUSD for invoice 1view$/);
  assert.equal(mine.text("log-empty"), "");
  // Somebody else is quicker: that is said, and what is there now is shown at once.
  await mine.pass(1000);
  net.call(box.address, "sweep");
  net.close();
  mine.find("Send 500 TUSD to the treasury").click();
  await mine.wait();
  assert.deepEqual([bar.className, asked.length], ["bar bad", 2]);
  assert.throws(() => mine.find("Send 500 TUSD to the treasury"), /there is no button/);
  // A lockbox opened by other means can have a maker who is not its seller.
  box.parties.maker = G(EVE);
  net.close();
  const maker = await seller({ shelf: new Map(), wallet: varialOf(EVE) });
  await maker.press("Connect Varial (Freighter)");
  assert.deepEqual(parts(maker), ["the maker"]);
});

test("what could not be passed on is said, beside what was collected", async () => {
  const { net, box, address, send, seller } = await shop();
  const page = await seller(), stuck = [60, 61].map(G);
  for (const [i, count] of [[0, "one pay-in account"], [1, "2 pay-in accounts"]]) {
    net.payIn(stuck[i], address(1));
    send(ANN, stuck[i], 10);
    send(ANN, address(1), 100);
    await page.pass(20_000);
    // Frozen since the desk last looked.
    for (const who of stuck.slice(0, i + 1)) net.authorise(who, false);
    await page.press(/^Collect \d+ TUSD$/);
    assert.match(page.text("bar"), new RegExp(`^Collected and booked\\. What is in ${count} could not be passed on: .+Close$`));
    assert.equal(box.books.applied, units(100 * (i + 1)));
    for (const who of stuck.slice(0, i + 1)) net.authorise(who, true);
    await page.pass(20_000);
  }
});

test("a desk served from somebody's own computer says that its links open only there", async () => {
  const { seller } = await shop();
  for (const [site, local] of [["http://127.0.0.1:4173/", true], ["http://localhost:4173/", true], ["https://seller.example/tieout/", false]]) {
    const page = await seller({ site });
    assert.equal(/the links open only here/.test(page.text("invoices")), local, site);
    await page.press("Copy link");
    assert.ok(page.copied[0].startsWith(`${site}pay.html?lockbox=`));
  }
});

test("the links the seller copies open the invoice they name, with its note, and the desk", async () => {
  const { net, box, made, seller } = await shop({ invoices: [[1, 500, ANN]] }), page = await seller();
  net.call(box.address, "create_invoice", 2n, units(70), C(77));
  net.close();
  for (const [field, value] of [["n-number", "3"], ["n-amount", "80"], ["n-customer", G(BOB)], ["n-note", "October, 50% & more"]]) await page.fill(field, value);
  await page.press("Record it");
  await page.press("Copy link");
  await page.press("Copy a link to this desk");
  const [invoice, desk] = page.copied.map((link) => new URL(link)), asked = { lockbox: box.address, made };
  assert.deepEqual([invoice.pathname, Object.fromEntries(invoice.searchParams)], ["/pay.html", { ...asked, invoice: "3", for: "October, 50% & more" }]);
  assert.deepEqual([desk.pathname, Object.fromEntries(desk.searchParams)], ["/desk.html", asked]);
  const bought = await open("pay.html", { net, query: invoice.search });
  assert.deepEqual([bought.text("title"), bought.text("stamp"), bought.text("due")], ["No. 3", "Open", "80"]);
  assert.match(bought.text("note"), /^October, 50% & more/);
  const found = await open("desk.html", { net, query: desk.search });
  assert.match(found.text("invoices"), /500/);

  // What it links to: the invoice's page, and each account or contract at the explorer, as what it is.
  const links = (id) => page.document.querySelectorAll(`#${id} a`).map((a) => a.getAttribute("href"));
  assert.equal(links("invoices")[0], page.copied[0]);
  const explorer = "https://stellar.expert/explorer/testnet";
  assert.deepEqual(links("invoices").filter((to) => to.startsWith("https")), [`${explorer}/account/${G(BOB)}`, `${explorer}/contract/${C(77)}`, `${explorer}/account/${G(ANN)}`]);
  assert.deepEqual(links("d-line"), [`${explorer}/contract/${box.address}`, `${explorer}/account/${G(TREASURY)}`]);
});

test("the desk says of each invoice how it stands, and its totals add up", async () => {
  const { net, box, address, send, seller } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 80, BOB], [4, 90, BOB], [5, 60, ANN], [6, 70, ANN]] });
  const page = await seller(), collect = (n) => { net.call(box.address, "collect", n); net.close(); };
  for (const [field, value] of [["n-number", "1007"], ["n-amount", "1250.5"], ["n-customer", withNumber(S, C(77), 42n)], ["n-note", "October"]]) await page.fill(field, value);
  await page.press("Record it");
  net.call(box.address, "cancel_invoice", 5n);
  send(BOB, address(2), 100);
  collect(2n);
  send(BOB, address(4), 95);
  collect(4n);
  net.call(box.address, "sweep");
  send(BOB, address(2), 50);
  collect(2n);
  send(BOB, address(3), 80);
  const stray = send(EVE, box.address, 7);
  net.payIn(G(81), address(6), { life: 200_000 });
  send(ANN, G(81), 70);
  await page.pass(30_000);
  const rows = (id) => page.document.querySelectorAll(`#${id} tr`).map((tr) => tr.children.map((cell) => cell.textContent));
  const marks = page.document.querySelectorAll("#invoices .tag").map((tag) => `${tag.textContent}: ${tag.className}`);
  const tiles = page.document.querySelectorAll("#tiles .tile").map((tile) => tile.children.map((part) => part.textContent));
  const [more, note, account] = ["More", "Credit note", "Make a pay-in address, for an exchange"];
  // Two hundred thousand ledgers, at five seconds each.
  const day = new Date(Date.now() + 1_000_000_000).toISOString().slice(0, 10), [ann, bob, pool] = [G(ANN), G(BOB), C(77)].map(short);
  assert.deepEqual(rows("invoices"), [
    ["No.", "Customer", "Amount", "Booked", "Arrived", "State", ""],
    ["1007October", `${pool}customer number 42`, "1,250.5", "0", "", "Open", `Copy link${more}Cancel${note}${account}`],
    ["6", ann, "70", "0", `7070 is in a pay-in account. Collect it before ${day}, or it stays there for good.`, "Open", `Copy linkCollect${more}Cancel${note}${account}`],
    ["5", ann, "60", "0", "", "Cancelled", "Copy link"],
    ["4", bob, "90", "90", "", "Paid", `Copy link${more}${note}`],
    ["3", bob, "80", "0", "80", "Arrived", `Copy linkCollect${more}Cancel${note}`],
    ["2", bob, "300", "150", "", "Part paid", `Copy link${more}Cancel${note}${account}`],
    ["1", ann, "500", "0", "", "Open", `Copy link${more}Cancel${note}${account}`],
  ]);
  assert.equal(page.document.querySelectorAll("td td, th th").length, 0);
  assert.deepEqual(marks, ["Open: tag wait", "Open: tag wait", "Cancelled: tag no", "Paid: tag ok", "Arrived: tag ok", "Part paid: tag wait", "Open: tag wait"]);
  assert.deepEqual(tiles.map(([what, amount]) => `${what} ${amount}`), ["Arrived, not booked 150", "Applied to invoices 50", "Owed back 5", "Unexplained 7", "In the treasury 190"]);
  assert.deepEqual([page.text("d-title"), page.text("money-actions")], ["Lockbox in TUSD", "Collect 150 TUSDSend 50 TUSD to the treasury"]);
  assert.deepEqual(page.document.querySelectorAll("#money-actions button").map((b) => b.className), ["go", "quiet"], "what there is to collect comes first");
  assert.deepEqual(rows("credits"), [["Receipt", "Invoice", "Amount", "Goes back to", ""], ["2", "4", "5", bob, "Refund"]]);
  const added = "Added up one by one, what the invoices were paid and what the 3 receipts still owe back come to the same as the books.";
  assert.equal(page.text("tie-line"), `ties out The lockbox holds 62 TUSD: 50 applied + 5 owed back + 0 unexplained + 7 not booked yet. ${added}`);
  assert.equal(page.document.querySelector("#tie-line .tag").className, "tag ok");

  // Part of what nobody has explained is proposed, and the issuer takes something back.
  net.call(box.address, "propose", Buffer.from(stray, "hex"), 0, 1n, units(4));
  net.clawback(box.address, units(2));
  net.close();
  await page.pass(30_000);
  assert.equal(page.text("tie-line"), `ties out The lockbox holds 60 TUSD: 50 applied + 5 owed back + 7 unexplained − 2 taken by the issuer. ${added}`);
  assert.match(page.text("alerts"), /^The issuer of TUSD took 2 TUSD out of this lockbox\. Nothing can leave it until somebody puts that back\. Put back 2 TUSD$/);

  // What is owed to one customer of a pool says to which, here and in the list for a spreadsheet.
  send(ANN, address(1007), 1260);
  collect(1007n);
  await page.pass(30_000);
  assert.deepEqual(rows("credits").slice(1).map((r) => r.slice(1)), [["4", "5", bob, "Refund"], ["1007", "9.5", `${pool}customer number 42`, "Refund"]]);
  await page.press("Download the list with links (CSV)");
  const sheet = (await page.files.at(-1).text()).split("\n");
  assert.ok(sheet.some((line) => line.startsWith(`1007,,1250.5,0,1250.5,0,TUSD,Paid,,${withNumber(S, C(77), 42n)},${address(1007)},October,http`)));
  assert.ok(sheet.some((line) => line.startsWith(`6,,70,0,0,70,TUSD,Open,,${G(ANN)},${address(6)},,http`)));
});

test("money nobody has explained is shown with all that is known of it, and what it may be for is only a suggestion", async () => {
  const { net, box, send, seller } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 80, BOB]] });
  // Bob's hundred was released to invoice 3, which took eighty of it. The rest is proposed for another.
  const [bobs] = [[BOB, 100], [ANN, 450, { id: 1n }], [EVE, 300], [EVE, 7]].map(([who, amount, options]) => send(who, box.address, amount, options));
  for (const [fn, invoice, amount] of [["propose", 3n, 100], ["approve", 3n, 100], ["propose", 2n, 20]]) net.call(box.address, fn, Buffer.from(bobs, "hex"), 0, invoice, units(amount));
  net.close();
  const page = await seller(), [ann, bob, eve] = [ANN, BOB, EVE].map((n) => short(G(n)));
  for (const [field, value] of [["n-amount", "60"], ["n-customer", `Globex <${G(BOB)}>`], ["n-note", "October"]]) await page.fill(field, value);
  await page.press("Record it");
  const cases = () => page.document.querySelectorAll("#strays .case");
  const says = () => cases().map((c) => c.children.map((part) => part.textContent.trim().replace(/20\d\d-\d\d-\d\d \d\d:\d\d UTC/, "WHEN")));
  const choice = "which invoice?1: 500 due2: 300 due, Globex4: 60 due, Globex, OctoberPropose";
  const hints = ["The sender gave its number.", "The amount is what is due on it. Its customer is not who sent this, so ask first."];
  assert.deepEqual(says(), [
    ["20 TUSD for invoice 2 is proposed.", `The transfer it cites brought 100 TUSD, of which 20 TUSD is not released yet from ${bob}, WHEN. It carries no reference.`,
      `Invoice 2 is for Globex, ${bob}, and 300 TUSD is due on it.`, "Approve 20 TUSD for invoice 2RejectWithdrawCopy a link for the second person"],
    [`450 TUSD from ${ann}, WHEN. The sender's reference: 1. The transfer.`, choice + hints[0]],
    [`300 TUSD from ${eve}, WHEN. It carries no reference. The transfer.`, choice + hints[1]],
    [`7 TUSD from ${eve}, WHEN. It carries no reference. The transfer.`, choice],
  ]);

  // What somebody chooses stays chosen, also when it is none, and a reason is given only for the suggestion.
  const picks = () => cases().slice(1).map((c) => [c.querySelector("select").value, c.querySelector("p.small-print").textContent]);
  assert.deepEqual(picks(), [["1", hints[0]], ["2", hints[1]], ["", ""]]);
  await page.fill(cases()[2].querySelector("select"), "4");
  assert.deepEqual(picks()[1], ["4", ""]);
  await page.fill(cases()[2].querySelector("select"), "2");
  assert.deepEqual(picks()[1], ["2", hints[1]]);
  await page.fill(cases()[2].querySelector("select"), "4");
  await page.fill(cases()[1].querySelector("select"), "");
  page.document.getElementById("n-amount").focus();
  send(EVE, box.address, 500);
  await page.pass(30_000);
  await page.until(() => cases().length === 5 && !/looked up/.test(page.text("strays")));
  assert.deepEqual(picks(), [["1", hints[1]], ["", ""], ["4", ""], ["", ""]]);

  // Nothing is proposed without an invoice. And who may agree is said to everybody else.
  await page.pass(1000);
  cases()[2].querySelector("button").click();
  await page.wait();
  assert.equal(page.text("bar"), "Choose the invoice this money was meant for.Close");
  const only = `Only the second person can approve or reject it, with the wallet ${short(G(CHECKER))}.`;
  assert.ok(!page.text("strays").includes(only));
  const visitor = await seller({ shelf: new Map() });
  assert.ok(visitor.text("strays").includes(only));
});

test("a flood of small transfers does not bury the desk, and what somebody has typed is not drawn over", async () => {
  const { net, box, send, seller } = await shop(), old = send(BOB, box.address, 1000);
  net.close(125_000);
  for (let i = 1; i <= 53; i++) net.send(G(EVE), box.address, units(i));
  net.close();
  const page = await seller();
  await page.until(() => !/looked up|Looking/.test(page.text("strays")));
  assert.equal(page.document.querySelectorAll("#strays .case").length, 50);
  assert.match(page.text("strays"), /6 TUSD of it came in transfers smaller than the 50 listed here\.1,000 TUSD of it came by transfers the network no longer lists: it keeps a week of them\./);

  const field = (id) => page.document.getElementById(id).value;
  assert.deepEqual([field("n-number"), field("n-customer"), page.text("n-symbol")], ["3", G(ANN), "in TUSD"]);
  // The number offered is the next one, also after somebody else has taken it.
  net.call(box.address, "create_invoice", 3n, units(1), G(ANN));
  net.close();
  await page.pass(30_000);
  assert.equal(field("n-number"), "4");
  const typed = { "n-number": "2026-7", "n-customer": G(BOB), "n-amount": "12.5" };
  for (const [id, value] of Object.entries(typed)) await page.fill(id, value);
  net.call(box.address, "create_invoice", 4n, units(1), G(ANN));
  net.close();
  await page.pass(30_000);
  assert.match(page.text("invoices"), /^No\. Customer Amount Booked Arrived State 4 /);
  assert.deepEqual(Object.fromEntries(Object.keys(typed).map((id) => [id, field(id)])), typed);

  // One more comes while nobody can be asked who sent it. What is being looked for, what is too small to list and what is too old are told apart.
  net.failing = (method) => method === "getEvents";
  send(EVE, box.address, 7);
  await page.until(() => page.text("strays").includes("2,438 TUSD was sent"));
  assert.match(page.text("strays"), /Looking for the transfer behind 7 TUSD of it, newest first\.6 TUSD of it came in transfers smaller than the 50 listed here\.1,000 TUSD of it came by transfers the network no longer lists:/);

  // It can be asked again, and somebody has released the oldest with a script that cites it. Then there is nothing the network no longer lists.
  net.failing = () => false;
  net.call(box.address, "create_invoice", 5n, units(1000), G(BOB));
  for (const step of ["propose", "approve"]) net.call(box.address, step, Buffer.from(old, "hex"), 0, 5n, units(1000));
  net.close();
  await page.until(() => page.text("strays").includes("10 TUSD of it came in transfers smaller than the 50 listed here."));
  assert.doesNotMatch(page.text("strays"), /no longer lists|Looking/);
});

test("the desk asks again every ten seconds, but not twice at a time, while something is being done, or while nobody looks", async () => {
  const { net, address, send, seller } = await shop();
  send(ANN, address(1), 500);
  let answer;
  const page = await seller({ shelf: new Map(), wallet: varialOf(SELLER, () => new Promise((resolve) => { answer = resolve; })) });
  await page.press("Connect Varial (Freighter)");
  const asksIn = async (ms) => { const before = net.asked; await page.pass(ms); return net.asked - before; };
  const usual = await asksIn(10_000);
  assert.ok(usual > 0);
  assert.equal(await asksIn(30_000), 3 * usual);
  page.document.hidden = true;
  assert.equal(await asksIn(60_000), 0);
  page.document.hidden = false;
  page.document.dispatch("visibilitychange");
  const before = net.asked;
  await page.settle();
  assert.equal(net.asked - before > 0, true, "at once when somebody looks again");
  // One question has no answer yet.
  const held = [];
  net.holding = (method) => (method === "getEvents" ? new Promise((resolve) => { held.push(resolve); }) : undefined);
  await page.pass(10_000);
  const waiting = held.length;
  assert.ok(waiting > 0);
  assert.equal(await asksIn(60_000), 0);
  assert.equal(held.length, waiting, "nor is anything asked beside it");
  // It fails, so that no more than the lockbox's own state is read, and that takes its time as well.
  const parts = [];
  net.holding = (method) => (method === "getLedgerEntries" ? new Promise((resolve, reject) => { parts.push({ resolve, reject }); }) : undefined);
  for (const go of held) go();
  await page.settle();
  assert.equal(parts.length, 1);
  parts[0].reject(new Error("broken"));
  await page.settle();
  assert.equal(parts.length, 2);
  assert.equal(await asksIn(60_000), 0, "nor beside that");
  net.holding = () => {};
  parts[1].resolve();
  await page.settle();
  // A wallet is asked.
  await page.pass(1000);
  page.find("Collect 500 TUSD").click();
  await page.until(() => answer);
  assert.equal(await asksIn(60_000), 0);
  let events = 0;
  net.failing = (method) => { events += method === "getEvents"; return false; };
  answer(false);
  await page.settle();
  assert.ok(events > 0, "and once that is over, at once");
});

test("a server that is behind does not take back what the desk has shown", async () => {
  const { net, address, send, seller } = await shop(), page = await seller();
  net.close(10);
  send(ANN, address(1), 500);
  await page.until(() => page.text("tiles").includes("booked500"));
  net.behind = () => 3;
  await page.pass(30_000);
  assert.ok(page.text("tiles").includes("booked500"));
  assert.equal(page.text("alerts"), "");
});

test("a press counts if what it was on stood there before, however far the page was scrolled", async () => {
  const { address, send, seller } = await shop();
  send(ANN, address(1), 100);
  const page = await seller(), pressed = async (n) => {
    const [b] = page.document.querySelectorAll("#invoices tr").find((r) => r.children[0].textContent === String(n)).querySelectorAll("button").filter((x) => x.textContent === "Cancel" && x.seen);
    b.click();
    await page.settle();
    return b.textContent;
  };
  for (const n of [1, 2]) await page.unfold(`more-${n}`);
  await page.pass(1000);
  page.document.scrolled = 300;
  send(ANN, address(1), 5);
  await page.until(() => page.text("tiles").includes("booked105"));
  assert.deepEqual([await pressed(1), await pressed(2)], ["This just changed", "Cancel 2 for good?"]);
  // The same goes for a button that only copies.
  const [copies] = page.document.querySelectorAll("#invoices tr").find((r) => r.children[0].textContent === "1").querySelectorAll("button");
  copies.click();
  await page.settle();
  assert.deepEqual([copies.textContent, page.copied], ["This just changed", []]);
  await page.pass(2000);
  copies.click();
  await page.settle();
  assert.deepEqual([copies.textContent, page.copied.length], ["Copied", 1]);
  // Pressed again, it says so for as long again.
  await page.pass(1000);
  copies.click();
  await page.settle();
  await page.pass(1000);
  assert.equal(copies.textContent, "Copied");
  await page.pass(1000);
  assert.equal(copies.textContent, "Copy link");
});

test("drawing the desk again leaves whoever is on it where they were", async () => {
  const { net, box, address, send, seller } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 80, ANN]] });
  send(ANN, address(1), 500);
  const page = await seller(), { document } = page;
  const inRow = (n, label) => document.querySelectorAll("#invoices tr").find((r) => r.children[0].textContent === String(n)).querySelectorAll("button").find((b) => b.textContent === label);
  const at = () => [document.activeElement?.closest("tr")?.children[0].textContent, document.activeElement?.textContent];
  const checks = () => document.querySelector("#books details");
  checks().querySelector("summary").click();
  // Money arrives for another invoice.
  const before = inRow(2, "Copy link");
  before.focus();
  send(ANN, address(3), 80);
  await page.pass(10_000);
  assert.ok(!before.isConnected && checks().open);
  assert.deepEqual(at(), ["2", "Copy link"]);
  // Somebody else is quicker to do what the keyboard is on. It goes to the link the row begins with, and never to "Cancel".
  inRow(3, "Collect").focus();
  net.call(box.address, "collect", 3n);
  net.close();
  await page.pass(10_000);
  assert.deepEqual(at(), ["3", "3"]);
  // What was pressed is done, and there is no such button any more.
  await page.press("Collect 500 TUSD");
  assert.deepEqual([document.activeElement?.id, box.books.applied], ["d-title", units(580)]);
  // The last overpayment goes back, and the whole panel with it.
  send(ANN, address(1), 20);
  await page.pass(10_000);
  await page.press("Collect 20 TUSD");
  await page.press("Refund");
  assert.deepEqual([page.text("credits"), document.activeElement?.id, box.books.credits], ["", "d-title", 0n]);
  // While somebody chooses an invoice nothing is drawn over the list. Once they are on the button beside it, it is drawn, and they stay on it.
  send(BOB, box.address, 7);
  await page.pass(10_000);
  const choice = document.querySelector("#strays select");
  choice.focus();
  send(EVE, box.address, 9);
  await page.pass(10_000);
  assert.ok(choice.isConnected && document.activeElement === choice);
  const propose = choice.parentNode.querySelector("button");
  propose.focus();
  await page.until(() => document.querySelectorAll("#strays .case").length === 2);
  assert.ok(!propose.isConnected);
  assert.deepEqual([document.activeElement?.textContent, document.activeElement?.closest(".case").textContent.slice(0, 11)], ["Propose", "7 TUSD from"]);
  const above = document.querySelector("#strays button");
  above.click();
  await page.settle();
  assert.equal(above.textContent, "This just changed", "nor does a press land on what has only just been put there");
  // As long as nothing changes, nothing is drawn.
  document.querySelector("#who button").focus();
  await page.pass(10_000);
  const still = ["#invoices button", "#strays button"].map((which) => document.querySelector(which));
  await page.pass(60_000);
  assert.ok(still.every((b) => b.isConnected));
  await page.press("Use Varial instead");
  assert.equal(document.activeElement?.textContent, "Who are you?");
});

test("what was just done is in the figures before anything else can be pressed, though the servers take seconds to hear of it", async () => {
  const { net, box, address, send, seller } = await shop(), held = [];
  send(ANN, address(1), 500);
  let sign;
  const page = await seller({ shelf: new Map(), wallet: varialOf(SELLER, () => sign ?? true) }), bar = page.document.getElementById("bar");
  await page.press("Connect Varial (Freighter)");
  // The lockbox's record can be read, and what it has published cannot.
  net.holding = (method) => (method === "getEvents" ? new Promise((resolve) => { held.push(resolve); }) : undefined);
  const before = net.ledger;
  let slow = true;
  net.behind = (method) => (slow && method === "getLedgerEntries" ? net.ledger - before : 0);
  await page.pass(1000);
  page.find("Collect 500 TUSD").click();
  await page.settle();
  await page.pass(3500);
  assert.deepEqual([page.text("bar"), box.books.applied], ["Waiting for testnet…", units(500)]);
  slow = false;
  await page.wait();
  assert.deepEqual([page.text("alerts"), page.text("money-actions"), page.text("bar")], ["", "Send 500 TUSD to the treasury", "Collected and booked.Close"]);
  // So is what somebody else did, if a press came to nothing because of it.
  net.call(box.address, "sweep");
  net.close();
  await page.press("Send 500 TUSD to the treasury");
  assert.deepEqual([bar.className, page.text("money-actions")], ["bar bad", ""]);

  // While somebody is asked to sign, what they see is what it was when they pressed.
  net.holding = () => {};
  for (const answer of held.splice(0)) answer();
  send(ANN, address(2), 300);
  await page.until(() => page.text("money-actions") === "Collect 300 TUSD");
  net.holding = (method) => (method === "getEvents" ? new Promise((resolve) => { held.push(resolve); }) : undefined);
  await page.until(() => held.length > 0);
  sign = new Promise((resolve) => { held.push(() => resolve(false)); });
  page.find("Collect 300 TUSD").click();
  await page.until(() => /to sign/.test(page.text("bar")));
  send(ANN, address(1), 7);
  net.holding = () => {};
  const answers = held.splice(0), declined = answers.pop();
  for (const answer of answers) answer();
  await page.settle();
  assert.equal(page.text("money-actions"), "Collect 300 TUSD");
  declined();
  await page.wait();
  assert.equal(page.text("money-actions"), "Collect 307 TUSD");
});

test("an answer that was long on its way does not take back what the page has shown since", async () => {
  const { net, address, send, seller } = await shop(), page = await seller(), held = [], since = new Map();
  send(ANN, address(1), 500);
  await page.until(() => page.text("money-actions") === "Collect 500 TUSD");
  net.holding = (method, keys) => (method === "getLedgerEntries" ? new Promise((resolve) => { since.set(keys, net.ledger); held.push(resolve); }) : undefined);
  net.behind = (_method, keys) => (since.has(keys) ? net.ledger - since.get(keys) : 0);
  await page.until(() => held.length > 0);
  net.holding = () => {};
  await page.press("Collect 500 TUSD");
  assert.equal(page.text("money-actions"), "Send 500 TUSD to the treasury");
  for (const answer of held) answer();
  await page.settle();
  assert.equal(page.text("money-actions"), "Send 500 TUSD to the treasury");
});

test("a lockbox that has just been opened is waited for, and if it cannot be read no other one is opened", async () => {
  const net = new Network(), shelf = browserOf(SELLER, CHECKER, ANN);
  for (const n of [SELLER, CHECKER, ANN]) net.fund(G(n));
  net.close();
  const page = await open("desk.html", { net, shelf });
  net.behind = (method) => (method === "getLedgerEntries" && net.lockboxes.size > 0 ? 9 : 0);
  await page.pass(60_000);
  assert.deepEqual(page.warnings, [], "there is nothing to keep up with yet");
  page.find("Open the lockbox").click();
  await page.until(() => net.lockboxes.size > 0);
  await page.pass(2000);
  assert.deepEqual([page.text("loading"), page.text("opening")], ["Reading the lockbox from testnet…", ""]);
  await page.pass(60_000);
  assert.deepEqual([page.text("loading"), page.text("opening")], ["The testnet server is behind just now. This page keeps trying…", ""]);
  net.behind = () => 0;
  await page.wait();
  const [first] = net.lockboxes.values();
  assert.match(page.text("d-line"), new RegExp(`^${first.address}`));

  // With a server that will not have it that there is one, it is not as if none had been opened.
  const other = await open("desk.html", { net, shelf }), right = net.entry.bind(net), known = net.lockboxes.size;
  net.entry = (key, ledger) => { const [, box] = net.lockboxes.values(); return box && key.toXDR("base64") === ledgerKeys(S).instance(box.address).toXDR("base64") ? [] : right(key, ledger); };
  await other.press("Open the lockbox");
  const box = [...net.lockboxes.values()].at(-1);
  assert.equal(net.lockboxes.size, known + 1);
  assert.equal(other.text("bar"), "The lockbox is open, and could not be read yet: There is no contract at that address on testnet. Do not open another. Load this page again in a moment.Close");
  assert.deepEqual([other.document.getElementById("opening").hidden, other.text("desk"), other.text("known").slice(0, 13)], [false, "", short(box.address)]);
  net.entry = right;
  assert.match((await open("desk.html", { net, shelf, query: new URL(other.url).search })).text("d-line"), new RegExp(`^${box.address}`));
});

test("the desk does not pass off as right what is wrong, unknown or out of reach", async () => {
  // A lockbox that was created with other code, and one of which that cannot be found out just now.
  const rigged = await (await shop({ code: { of: LOCKBOX_CODE, is: "ab".repeat(32) } })).seller();
  assert.match(rigged.text("alerts"), /^It was created with that code, so it has never run any other: no\. It was created with other code \(abab/);
  assert.equal(rigged.document.querySelector("#alerts .oops").getAttribute("role"), "alert");
  const { net, box, made, address, send, seller } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 80, BOB], [4, 90, BOB]] });
  net.failing = (method) => method === "history";
  const unsure = await seller();
  await unsure.until(() => unsure.text("alerts"));
  assert.match(unsure.text("alerts"), /^It was created with that code, so it has never run any other: Not checked: .* Until this can be shown, your invoices' pages do not say where to pay\.$/);
  for (const label of ["Copy a link to this desk", "Copy link"]) await unsure.press(label);
  assert.deepEqual(unsure.copied.map((to) => Object.fromEntries(new URL(to).searchParams)), [{ lockbox: box.address, made }, { lockbox: box.address, invoice: "4", made }], "where to look is passed on: whoever follows the link looks for themself");
  net.failing = () => false;

  // Money that has come and that nobody can move is not counted as there to be booked, and why is said beside the invoice.
  for (const [n, who, to, options] of [[81, 1, 1, { life: 200_000 }], [82, 1, 1, { life: 20 }], [83, 2, 2, { approved: false }]]) {
    net.payIn(G(n), address(to), options);
    send(ANN, G(n), 10 * who + n - 80);
  }
  send(BOB, address(3), 80);
  net.authorise(address(3), false);
  net.payIn(G(84), address(4));
  send(ANN, G(84), 14);
  net.authorise(G(84), false);
  net.close();
  // The network forgets a route when it ends. A desk that has seen it does not.
  const page = await seller(), row = (n) => page.document.querySelectorAll("#invoices tr").find((tr) => tr.children[0].textContent === String(n));
  const says = (n) => row(n).querySelectorAll("td.num").at(-1).children.map((small) => small.textContent).sort();
  net.close(30);
  await page.pass(10_000);
  assert.match(says(1)[0], /^11 is in a pay-in account\. Collect it before 20\d\d-\d\d-\d\d, or it stays there for good\.$/);
  assert.deepEqual([says(1)[1], says(2), says(3), says(4)], ["12 is in a pay-in account whose time has run out: nobody can move it.", ["23 is in a pay-in account that does not let the gateway move it: nobody can move it."],
    ["Frozen by the issuer: nobody can move it."], ["14 is in a pay-in account that the issuer has frozen: nobody can move it."]]);
  assert.deepEqual([1, 2, 3, 4].map((n) => row(n).querySelectorAll("button").some((b) => b.textContent === "Collect")), [true, false, false, false]);
  assert.ok(page.find("Collect 11 TUSD"));

  // Figures that do not agree with each other, because a server has some of them wrong.
  send(BOB, address(4), 100);
  await page.pass(10_000);
  await page.press("Collect 111 TUSD");
  assert.match(page.text("tie-line"), /^ties out .* what the 2 receipts still owe back come to the same as the books\.$/);
  // Its own address is frozen as well now, with nothing on it: nothing is said to be stuck there.
  net.authorise(address(4), false);
  net.close();
  await page.pass(10_000);
  assert.deepEqual(says(4), ["14 is in a pay-in account that the issuer has frozen: nobody can move it."]);
  await page.press("Send 101 TUSD to the treasury");
  net.call(box.address, "credit_note", 4n, units(20), units(20));
  net.close();
  const right = net.entry.bind(net);
  net.entry = (key, ledger) => right(key, /"Invoice"/.test(JSON.stringify(plain(key))) ? ledger - 1 : ledger);
  const torn = await seller();
  assert.equal(torn.document.querySelector("#tie-line .tag").className, "tag no");
  assert.match(torn.text("tie-line"), /^does not tie out .*Added up one by one, the invoices were paid 101, where the books say 81; and 30 is owed back, where they say 30\. Do not go by these figures\. If this stays when you load the page again, something is wrong with it or with the server it asks\.$/);
  net.entry = right;
  // And a journal that is not the one the contract kept the hash of is not offered for download.
  await page.press("Journal (CSV)");
  meddled(net, box, "Page", (part) => [{ ...part, val: S.nativeToScVal(Buffer.from(`0${Number(box.page[1]) - 1}${box.page.slice(2)}`, "hex")) }]);
  const spoilt = await seller();
  assert.match(spoilt.text("books"), /^Period 1differs 4 movements of money so far\. What was read does not give the hash the contract keeps of them, so the server this page asks has got something wrong\. Do not use this copy\./);
  for (const file of [/^Journal/, /^Statement/]) assert.throws(() => spoilt.find(file), /there is no button/);
  net.entry = right;
});

test("an address that is no lockbox, or one this desk cannot vouch for, is not shown as a desk", async () => {
  const { net, box } = await shop(), at = (lockbox) => open("desk.html", { net, query: `?lockbox=${lockbox}` });
  net.runs(C(6), { wasm: "cd".repeat(32) });
  net.close();
  const turnedDown = async (lockbox, why) => {
    const page = await at(lockbox);
    assert.deepEqual([page.text("fatal"), page.text("desk"), page.document.getElementById("opening").hidden], [`This lockbox could not be read: ${why}`, "", false]);
  };
  await turnedDown(C(5), "There is no contract at that address on testnet.");
  const another = "The contract at that address is not a TieOut lockbox, or it is an older kind of one, which this desk cannot run.";
  await turnedDown(C(6), another);
  // An older one has the same settings, and keeps its journal somewhere else.
  const right = net.entry;
  meddled(net, box, "Page", () => []);
  await turnedDown(box.address, another);
  net.entry = right;
  // From there one can be opened all the same.
  const page = await at(C(5));
  await page.press("Use test wallets");
  assert.match(page.text("who-opens"), /^Your test wallets/);
  net.runs(net.token, { wasm: "cd".repeat(32) });
  net.close();
  await turnedDown(box.address, "This lockbox takes a token that is not a Stellar asset, which this desk cannot vouch for.");
});

test("the second person is told when the transfer that a proposal cites brought less, or is nowhere to be found", async () => {
  const { net, box, send, seller } = await shop({ invoices: [[1, 100, ANN], [2, 1000, EVE]] });
  const small = send(EVE, box.address, 5);
  send(ANN, box.address, 100);
  for (const [tx, amount] of [[small, 90], ["09".repeat(32), 10]]) net.call(box.address, "propose", Buffer.from(tx, "hex"), 0, 2n, units(amount));
  net.close();
  const page = await seller();
  assert.match(page.text("strays"), /brought 5 TUSD from G\w{5}….{6}, .*?That is less than the 90 TUSD proposed. Ask why before you approve./);
  assert.match(page.text("strays"), /This page has not found the transfer it cites among those into this lockbox that the network still lists./);
  // Turned down, a proposal goes. What it cited is listed if it is money, and not if nothing is known of it.
  const cases = () => page.document.querySelectorAll("#strays .case b").map((b) => b.textContent);
  assert.deepEqual(cases().sort(), ["10 TUSD for invoice 2", "100 TUSD", "90 TUSD for invoice 2"]);
  for (let n = 0; n < 2; n++) await page.press("Reject");
  assert.deepEqual(cases(), ["100 TUSD", "5 TUSD"]);
  assert.match(page.text("strays"), /^Money nobody has explained105 TUSD was sent to the lockbox itself/);
});

/** What the desk says in the bar at the bottom, and the last thing on its list of what was done. */
const barOf = (page) => page.text("bar").replace(/Close$/, "");
const doneOf = (page) => page.document.querySelector("#log li span")?.textContent;

test("a credit note says what it does before it is signed, and what had been paid comes out of the seller's own wallet", async () => {
  const { net, box, address, send, seller } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 20, BOB], [5, 200, BOB]] }), ann = short(G(ANN));
  send(ANN, address(1), 400);
  net.call(box.address, "collect", 1n);
  net.call(box.address, "sweep");
  net.call(box.address, "credit_note", 5n, units(160), 0n);
  net.close();
  const page = await seller(), at = (id) => page.document.getElementById(id), row = (n) => page.document.querySelectorAll("#invoices tr").find((r) => r.children[0].textContent === String(n));
  const note = async (number, amount) => { await page.fill("c-number", String(number)); await page.fill("c-amount", String(amount)); return page.text("c-preview").replace(/Make the credit note$/, ""); };
  // The invoice's row leads to the form, with its number filled in.
  await page.unfold("more-1");
  await page.press("Credit note");
  assert.deepEqual([at("less").open, at("c-number").value, page.document.activeElement.id, page.text("c-symbol"), page.text("c-preview")], [true, "1", "c-amount", "in TUSD", ""]);

  // What is still owed goes first. That costs the seller nothing.
  const held = net.held(G(SELLER));
  assert.equal(await note("", 60), "", "nothing is said of no invoice");
  const less = "Invoice 1 comes to 440 TUSD instead of 500 TUSD. 60 TUSD less is left to pay.";
  assert.equal(await note(1, 60), less);
  // One that never went out was not made.
  net.failing = (method) => method === "sendTransaction";
  await page.press("Make the credit note");
  assert.match(barOf(page), /nothing was sent/);
  assert.equal(page.text("c-preview"), `${less}Make the credit note`);
  net.failing = () => false;
  await page.press("Make the credit note");
  assert.deepEqual([barOf(page), doneOf(page), at("c-amount").value], ["60 TUSD is taken off invoice 1.", "Credit note of 60 TUSD on invoice 1", ""]);
  assert.deepEqual([net.held(G(SELLER)), row(1).children[2].textContent], [held, "50060 taken off"]);

  // Then what was paid, wherever that has gone since. If the answer is lost, pressing again does not take it off twice.
  assert.equal(await note(1, 100), `Invoice 1 comes to 340 TUSD instead of 440 TUSD. 40 TUSD less is left to pay. 60 TUSD of it had been paid. Your wallet pays that into the lockbox, which owes it to ${ann} from then on.`);
  net.failing = (method) => method === "getTransaction" && box.invoiceAt(1n).credited === units(160);
  await page.press("Make the credit note");
  assert.match(barOf(page), /^Testnet could not be asked what became of the transaction\. Look at how things stand before doing it again\./);
  net.failing = () => false;
  await page.until(() => /taken off/.test(page.text("c-preview")) || /made after all/.test(page.text("c-preview")));
  assert.equal(page.text("c-preview"), "This credit note was made after all: the answer was lost on its way.");
  assert.deepEqual([held - net.held(G(SELLER)), box.books.credits, row(1).children[2].textContent, page.document.querySelector("#tie-line .tag").textContent], [units(60), units(60), "500160 taken off", "ties out"]);
  // From another invoice's row it is about that one, even if as much has been taken off it before.
  await page.unfold("more-5");
  await page.pass(1000);
  row(5).querySelectorAll("button").find((b) => b.textContent === "Credit note").click();
  await page.settle();
  assert.deepEqual([at("c-number").value, at("c-amount").value, page.text("c-preview")], ["5", "100", "That is more than the 40 there is left on invoice 5 to take off."]);
  // Asked for again it is another one.
  assert.equal(await note(1, 100), `Invoice 1 comes to 240 TUSD instead of 340 TUSD. 100 TUSD of it had been paid. Your wallet pays that into the lockbox, which owes it to ${ann} from then on.`);
  await page.press("Make the credit note");
  assert.equal(barOf(page), `100 TUSD is owed back to ${ann}. Send it from the list of what is owed back, or leave it to them to take.`);
  await page.press("Refund");
  assert.match(barOf(page), new RegExp(`^(60|100) TUSD went back to ${ann}\.$`));

  // All of an invoice: that cancels it. And nothing that cannot be.
  assert.equal(await note(2, 300), "Nothing is left of invoice 2, so it is cancelled. 300 TUSD less is left to pay.");
  await page.press("Make the credit note");
  assert.equal(row(2).children[5].textContent, "Cancelled");
  for (const [number, amount, why] of [[2, 1, "There is nothing left on invoice 2 to take off."], [1, 241, "That is more than the 240 there is left on invoice 1 to take off."], [9, 1, "There is no invoice 9 on the list."],
    [1, "1,5", /comma before its decimals/], [1, 0, /more than zero/]]) {
    const said = await note(number, amount);
    if (why instanceof RegExp) assert.match(said, why);
    else assert.equal(said, why);
    assert.throws(() => page.find("Make the credit note"), /there is no button/);
  }

  // What has come and is not booked is no part of the sum yet, and that is said.
  send(BOB, address(3), 25);
  await page.pass(10_000);
  assert.equal(await note(3, 5), "Invoice 3 comes to 15 TUSD instead of 20 TUSD. 5 TUSD less is left to pay. 25 TUSD has come for it and is not booked yet. What is then more than is due goes back as well.");
  await page.press("Collect");
  assert.match(page.text("c-preview"), /^Invoice 3 comes to 15 TUSD instead of 20 TUSD\. 5 TUSD of it had been paid\./, "what is asked for is looked at again when things change");
  // A wallet that has not got it is told so by its token, and nothing happens.
  net.put(net.place(G(SELLER)), { ...net.get(net.place(G(SELLER))), amount: units(4) }, (v) => ({ trustline: { balance: String(v.amount), limit: String(v.limit), flags: 1 } }));
  net.close();
  await page.press("Make the credit note");
  assert.match(barOf(page), /the one paying has too little of this token/);
  assert.equal(box.invoiceAt(3n).credited, 0n);
  // On a cancelled invoice there is only what it was paid.
  net.call(box.address, "create_invoice", 4n, units(50), G(BOB));
  net.call(box.address, "pay", G(BOB), 4n, units(10));
  net.call(box.address, "cancel_invoice", 4n);
  net.close();
  await page.pass(10_000);
  assert.match(await note(4, 10), /^10 TUSD of it had been paid\. Your wallet pays that/);
  // A customer who has a name here is called by it.
  net.fund(G(SELLER), units(1000));
  for (const [field, value] of [["n-number", "6"], ["n-amount", "30"], ["n-customer", `Initech ${G(EVE)}`]]) await page.fill(field, value);
  await page.press("Record it");
  send(EVE, address(6), 30);
  net.call(box.address, "collect", 6n);
  net.close();
  await page.pass(10_000);
  assert.match(await note(6, 10), /which owes it to Initech from then on\.$/);
  await page.press("Make the credit note");
  assert.match(barOf(page), /^10 TUSD is owed back to Initech\./);
});

test("making a pay-in address costs nothing before both of its transactions are signed, and is not lost with an answer", async () => {
  const { net, seller } = await shop(), signs = [], sent = () => net.results.size;
  let agrees = () => true;
  const page = await seller({ shelf: new Map(), wallet: varialOf(SELLER, async (xdr) => agrees(signs.push(S.TransactionBuilder.fromXDR(xdr, S.Networks.TESTNET)))) });
  const make = async (n) => {
    signs.length = 0;
    await page.unfold(`more-${n}`);
    await page.press("Make a pay-in address, for an exchange");
    await page.press("It costs about 2 XLM. Make it?");
  };
  const said = () => page.document.querySelectorAll("#log li span").map((one) => one.textContent);
  await page.press("Connect Varial (Freighter)");

  // Signed once and not twice: an account that nobody could ever open is not made, nor paid for.
  const xlm = () => net.get(ledgerKeys(S).account(G(SELLER))).amount, before = sent(), held = xlm();
  agrees = (nth) => nth < 2;
  await make(1);
  assert.deepEqual([signs.length, sent(), xlm(), barOf(page)], [2, before, held, "The user declined."]);
  assert.deepEqual([page.asked, said()], [[], []], "what it may cost is what such a thing usually costs");

  // It is made, and for six minutes nobody can say so. That is no reason to have another one made.
  agrees = () => true;
  const answers = net.include.bind(net);
  let made = false;
  net.include = (tx) => { made ||= tx.operations?.[0].type === "createAccount"; return answers(tx); };
  net.failing = (method) => made && method === "getTransaction";
  await make(1);
  assert.equal(signs.length, 2);
  assert.match(barOf(page), /^Invoice 1 can now be paid from an exchange/);
  assert.deepEqual(said(), ["Opened its route to invoice 1", "Made a pay-in account for invoice 1"]);

  // The network has no room for it until it is too late. Then there is no account, and nothing was spent.
  net.failing = () => false;
  const [count, funds] = [sent(), xlm()];
  net.include = () => ({ status: "TRY_AGAIN_LATER" });
  await make(2);
  assert.match(barOf(page), /It can no longer go through, and nothing was sent\.$/);
  assert.deepEqual([sent(), xlm()], [count, funds]);
});

test("a pay-in address made at the desk goes into the invoice's link, and what came to it is booked before the invoice is cancelled", async () => {
  const { net, box, send, seller, buyer } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 80, BOB]] }), asks = [], shelf = new Map();
  const page = await seller({ shelf, wallet: varialOf(SELLER, async () => { asks.push(page.text("bar")); return true; }) }), row = (n) => page.document.querySelectorAll("#invoices tr").find((r) => r.children[0].textContent === String(n));
  await page.press("Connect Varial (Freighter)");
  await page.unfold("more-1");
  await page.press("Make a pay-in address, for an exchange");
  const steps = overheard(net, page);
  await page.press("It costs about 2 XLM. Make it?");
  assert.match(asks.join(" "), /^Waiting for Varial to sign the first of two transactions, which makes the account\. The network fee is at most 0\.0003 XLM… Waiting for Varial to sign the second, which opens its route\. The network fee is at most 2\.\d+ XLM…$/);
  assert.deepEqual(steps, ["Make a pay-in address, for an exchange…", "Making the account and opening its route…"]);
  assert.equal(barOf(page), "Invoice 1 can now be paid from an exchange: its page shows an ordinary address as well. Copy its link again, because one copied before does not carry it.");
  assert.deepEqual(page.document.querySelectorAll("#log li span").map((said) => said.textContent), ["Opened its route to invoice 1", "Made a pay-in account for invoice 1"]);
  await page.pass(1000);
  row(1).querySelectorAll("button").find((b) => b.textContent === "Copy link").click();
  const { payin: account } = Object.fromEntries(new URL(page.copied[0]).searchParams);
  assert.ok(S.StrKey.isValidEd25519PublicKey(account));
  assert.ok(!row(1).textContent.includes("Make a pay-in address"), "it has one");
  assert.ok(row(2).textContent.includes("Make a pay-in address"));
  // Its customer finds the address on the page that the link leads to.
  assert.ok((await buyer(1, { link: `&payin=${account}` })).text().includes(account));

  send(EVE, account, 120);
  await page.pass(10_000);
  assert.match(row(1).textContent, /120120 is in a pay-in account\. Collect it before /);
  await page.press("Cancel");
  const told = overheard(net, page);
  await page.press("Cancel 1 for good?");
  assert.equal(told[0], "Looking for money that has come for invoice 1…");
  assert.equal(barOf(page), "Invoice 1 is cancelled. The 120 TUSD it was paid stays booked. To give that back, make a credit note. Anything that still arrives is owed back to its customer.");
  assert.deepEqual(page.document.querySelectorAll("#log li span").slice(0, 2).map((said) => said.textContent), ["Cancelled invoice 1", "Passed on 120 TUSD from invoice 1's pay-in account"]);
  assert.deepEqual([box.invoiceAt(1n).status, box.invoiceAt(1n).paid], ["Cancelled", units(120)]);
  assert.ok(row(1).querySelectorAll("button").some((b) => b.textContent === "Credit note"), "which can be made for what it was paid");

  // The answer to the opening of another one is lost, and it has worked. The desk goes on as before.
  const id = ledgerKeys(S).instance(box.address).toXDR("base64"), accounts = () => net.events.filter((e) => e.contract === net.gateway).length, had = accounts();
  net.failing = (method) => method === "getTransaction" && accounts() > had;
  await page.unfold("more-2");
  await page.press("Make a pay-in address, for an exchange");
  await page.press("It costs about 2 XLM. Make it?");
  assert.match(barOf(page), /^Invoice 2 can now be paid from an exchange/);
  net.failing = () => false;
  const [, second] = JSON.parse(shelf.get(`tieout:desk:${box.address}`)).lanes.map(([to]) => to);
  send(EVE, second, 30);
  await page.pass(10_000);
  assert.match(row(2).textContent, /3030 is in a pay-in account/);
  // What the issuer has frozen there nobody can bring to the invoice, and that is no reason to keep it open.
  net.authorise(second, false);
  net.close();
  await page.pass(10_000);
  row(2).querySelectorAll("button").find((b) => b.textContent === "Cancel").click();
  await page.press("Cancel 2 for good?");
  assert.equal(barOf(page), "Invoice 2 is cancelled. Anything that still arrives is owed back to its customer. 30 TUSD stays in a pay-in account that nobody can move it out of.");
  // And one after which the lockbox is read from a server that is behind: that is said.
  const before = net.ledger;
  net.behind = (method, ...keys) => (method === "getLedgerEntries" && keys.some((key) => key.toXDR("base64") === id) && net.ledger > before ? net.ledger - before : 0);
  await page.unfold("more-3");
  await page.press("Make a pay-in address, for an exchange");
  await page.press("It costs about 2 XLM. Make it?");
  assert.match(page.text("alerts"), /What was just done from here is not in these figures yet/);

  // A desk that was put on the web without a gateway offers none.
  net.behind = () => 0;
  net.call(box.address, "create_invoice", 4n, units(5), G(BOB));
  net.close();
  net.gateway = null;
  const without = await seller(), offers = without.document.querySelectorAll("#invoices button").map((b) => b.textContent);
  assert.ok(offers.includes("Credit note") && !offers.some((label) => /pay-in/.test(label)), offers.join());
});

test("a customer that a refund would be lost at is refused, before the invoice is recorded", async () => {
  const { net, box, seller } = await shop();
  net.wantsMemo(G(EVE));
  net.close();
  const page = await seller();
  for (const [field, value] of [["n-number", "7"], ["n-amount", "5"], ["n-customer", G(EVE)]]) await page.fill(field, value);
  await page.press("Record it");
  assert.match(barOf(page), new RegExp(`^The customer of invoice 7, ${G(EVE)}, asks for a memo with every payment, as an exchange does for an address its customers share\. A refund cannot carry one, so nobody there could tell whose it is\.`));
  assert.equal(box.books.invoices, 2n);
  // With the customer's number in it, it says itself whose the money is.
  await page.fill("n-customer", withNumber(S, G(EVE), 77n));
  await page.press("Record it");
  assert.equal(barOf(page), "Invoice 7 is recorded. Copy its link from the list and send it to your customer.");
  assert.deepEqual([box.invoiceAt(7n).customer, box.invoiceAt(7n).customer_id], [G(EVE), 77n]);
});

test("the wrong currency is found where it was sent, and goes to the one place it can", async () => {
  const { net, box, address, seller } = await shop(), asset = new S.Asset("EURO", G(ISSUER)), euro = net.another(asset);
  const holds = (who, amount) => net.put(net.place(G(who), euro), { amount, limit: units(1000), authorized: true }, (v) => ({ trustline: { balance: String(v.amount), limit: String(v.limit), flags: 1 } }));
  for (const to of [address(1), box.address]) net.send(G(ISSUER), to, units(40), { token: euro });
  holds(TREASURY, 0n);
  net.close();
  const page = await seller(), look = async (number, currency) => { for (const [id, value] of [["w-number", number], ["w-asset", currency]]) await page.fill(id, value); await page.press("Look for it"); return page.text("w-found"); };
  await page.unfold("wrong");
  assert.equal(await look("1", `EURO:${G(ISSUER)}`), `40 EURO is at invoice 1's address. It can only go to its customer, ${short(G(ANN))}.That address has no trustline for EURO. Look again once it can take it.`);
  holds(ANN, 0n);
  net.close();
  assert.equal(await look("1", `EURO:${G(ISSUER)}`), `40 EURO is at invoice 1's address. It can only go to its customer, ${short(G(ANN))}.Send it back`);
  await page.press("Send it back");
  assert.deepEqual([barOf(page), doneOf(page), page.text("w-found")], [`40 EURO went to its customer, ${short(G(ANN))}.`, "Sent 40 EURO on from invoice 1's address", "Look for it"]);
  assert.deepEqual(["w-number", "w-asset"].map((id) => page.document.getElementById(id).value), ["", ""]);
  assert.equal(await look("", `EURO:${G(ISSUER)}`), `40 EURO is at the lockbox itself. It can only go to the treasury, ${short(G(TREASURY))}.Send it to the treasury`);
  await page.press("Send it to the treasury");
  assert.deepEqual([ANN, TREASURY].map((n) => net.held(G(n), euro)), [units(40), units(40)]);
  assert.deepEqual([barOf(page), doneOf(page)], [`40 EURO went to the treasury, ${short(G(TREASURY))}.`, "Sent 40 EURO on from the lockbox itself"]);
  // What is typed afterwards is another question.
  assert.equal(await look("2", `EURO:${G(ISSUER)}`), "There is no EURO at invoice 2's address.");
  await page.fill("w-number", "");
  assert.equal(page.text("w-found"), "Look for it");
  for (const [number, currency, why] of [["9", `EURO:${G(ISSUER)}`, "There is no invoice 9 on the list."], ["1", `TUSD:${G(ISSUER)}`, "TUSD is what this lockbox takes: what has come of it is on this page already."], ["1", "euro", /Write the currency as CODE:ISSUER/]]) {
    await look(number, currency);
    if (why instanceof RegExp) assert.match(barOf(page), why);
    else assert.equal(barOf(page), why);
  }
  assert.deepEqual([box.books.entries, page.document.querySelector("#tie-line .tag").textContent], [0n, "ties out"]);
});

test("the desk says until when the network keeps the lockbox, and what makes that later", async () => {
  const page = await (await shop()).seller(), days = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  assert.doesNotMatch(page.text("books"), /has been paid/);
  await page.unfold("books");
  // Some ledgers have closed since its code was put there, so the day may be the one before.
  const [, until] = /The network has been paid to keep it and its code until about (\S+)\. Whenever you record an invoice or close a period, that becomes 120 days again\.$/.exec(page.text("books"));
  assert.ok([days(120), days(119.9)].includes(until), until);
});

test("money the issuer took out is put back from the desk, and nothing leaves before", async () => {
  const { net, box, address, send, seller } = await shop();
  send(ANN, address(1), 500);
  net.call(box.address, "collect", 1n);
  net.clawback(box.address, units(120));
  net.close();
  const page = await seller();
  assert.match(page.text("alerts"), /took 120 TUSD out of this lockbox/);
  await page.press("Send 500 TUSD to the treasury");
  assert.match(page.text("bar"), /Nothing can leave it until the shortfall is covered/);
  await page.press("Put back 120 TUSD");
  assert.equal(page.text("bar"), "120 TUSD is back.Close");
  assert.equal(page.text("alerts"), "");
  await page.press("Send 500 TUSD to the treasury");
  assert.equal(net.held(G(TREASURY)) >= units(500), true);
});

test("the desk says what stands in the way: a frozen lockbox, a treasury that cannot be paid, a server that is behind, a browser that keeps nothing", async () => {
  const { net, box, address, send, seller } = await shop();
  send(ANN, address(1), 500);
  const page = await seller({ shelf: { get: (key) => browserOf(SELLER).get(key), set() { throw new Error("the quota has been exceeded"); }, delete() {} } });
  assert.match(page.text("alerts"), /^This browser does not let the page keep anything/);

  const before = net.ledger, stale = (method) => (method === "getLedgerEntries" && net.ledger > before ? net.ledger - before : 0);
  net.behind = stale;
  await page.press("Collect 500 TUSD");
  assert.match(page.text("alerts"), /What was just done from here is not in these figures yet/);
  net.behind = () => 0;
  await page.pass(10_000);
  assert.doesNotMatch(page.text("alerts"), /figures/);
  net.behind = stale;
  await page.pass(20_000);
  assert.match(page.text("tiles"), /^Arrived, not booked0/, "an older answer does not take the place of a newer one");
  net.behind = () => 0;

  net.authorise(G(TREASURY), false);
  net.authorise(box.address, false);
  net.close();
  await page.pass(10_000);
  assert.match(page.text("alerts"), /The issuer of TUSD has frozen this lockbox/);
  assert.match(page.text("alerts"), /The treasury is not allowed by the issuer to hold TUSD\. So what is applied stays in the lockbox, where it is safe, until the treasury can take it\./);
  assert.throws(() => page.find(/to the treasury/), /there is no button/);
});
