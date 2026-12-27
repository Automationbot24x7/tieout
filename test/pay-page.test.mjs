// The invoice's page as its buyer uses it: its own script, in a small browser
// (browser.mjs), on a network in memory (model.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { withNumber } from "../docs/invoice.js";
import { ledgerKeys, plain } from "../docs/ledger.js";
import { open } from "./browser.mjs";
import { C, G, LOCKBOX_CODE, Network } from "./model.mjs";
import { ANN, BOB, EVE, ISSUER, SELLER, TUSD, browserOf, overheard, shop, short, units, varialOf } from "./shop.mjs";

test("a buyer pays an invoice on its page, sees it collected, and takes back what was too much", async () => {
  const { net, box, address, send, buyer } = await shop();
  const page = await buyer(1, { link: "&for=October%20retainer" });
  assert.ok(page.text("address").includes(address(1)));
  assert.match(page.text("note"), /^October retainer/);
  assert.equal(page.document.getElementById("due").textContent, "500");
  const said = overheard(net, page), heard = () => said.splice(0);
  await page.press("Use a test wallet");
  assert.deepEqual(heard(), ["Making a test wallet and asking the testnet faucet to fund it"]);
  await page.fill("amount", "200");
  await page.press("Pay with Test wallet 3");
  assert.deepEqual(heard(), ["Looking for what has been paid already", "Preparing the transfer", "Sending the transfer to testnet"]);
  assert.equal(net.held(address(1)), units(200));
  assert.match(page.text("due-line"), /Part of this invoice has been paid/);
  assert.equal(page.document.getElementById("amount").value, "300", "what is left, now that what was typed is paid");
  await page.press("Pay with Test wallet 3");
  assert.equal(page.document.getElementById("due").textContent, "0");
  send(ANN, address(1), 25);
  await page.pass(10_000);
  heard();
  await page.press("Collect");
  assert.deepEqual(heard(), ["Preparing the collection", "Collecting on testnet"]);
  assert.equal(box.books.applied, units(500));
  assert.match(page.text("pay"), /^25 TUSD to go back/);
  const before = net.held(G(ANN));
  // The server that is asked afterwards what is owed has not heard of it yet, twice. It is not offered a second time.
  let late = 4;
  const books = ledgerKeys(S).instance(box.address).toXDR("base64"), asksWhatIsOwed = (key) => key.toXDR("base64") === books || /"Receipt"/.test(JSON.stringify(plain(key)));
  net.behind = (method, ...keys) => (method === "getLedgerEntries" && keys.length === 1 && asksWhatIsOwed(keys[0]) && late-- > 0 ? 1 : 0);
  await page.press("Take it back");
  assert.ok(late <= 0);
  assert.deepEqual(heard(), ["Preparing the refund", "Sending it back on testnet"]);
  net.behind = () => 0;
  assert.equal(net.held(G(ANN)) - before, units(25));
  assert.match(page.text("pay"), /^Paid in full/);
  // Each step is on the page afterwards, with a transaction of its own to look up.
  const steps = page.document.querySelectorAll(".log li"), links = steps.map((li) => li.querySelector("a").href);
  assert.deepEqual(steps.map((li) => li.querySelector("span").textContent), [`25 TUSD went back to ${short(G(ANN))}`, "Collected and booked by the lockbox", "Sent 300 TUSD to the invoice's address", "Sent 200 TUSD to the invoice's address"]);
  assert.ok(links.every((href) => /\/tx\/[0-9a-f]{64}$/.test(href)) && new Set(links).size === 4, links.join(" "));
  assert.deepEqual(page.warnings, []);
});

test("an address that did not pass every check is nowhere on the page", async () => {
  // A lockbox that was created with other code and runs the published code now. It looks right in every other way.
  const rigged = await shop({ code: { of: LOCKBOX_CODE, is: "ab".repeat(32) } });
  const everything = (page) => [...page.document.inside()].flatMap((n) => [...n.attributes.values(), n.childNodes.length ? "" : n.textContent]).join(" ") + page.document.textContent;
  rigged.net.payIn(G(77), rigged.address(1));
  rigged.net.close();
  let lookedFor = 0;
  rigged.net.failing = (method, tx) => { lookedFor += method === "simulateTransaction" && JSON.stringify(plain(tx.operations[0].func)).includes(rigged.net.gateway); return false; };
  for (const link of ["", "&payin=" + G(77)]) {
    const page = await rigged.buyer(1, { link });
    assert.deepEqual([page.text("payin"), page.text("payin-line"), lookedFor], ["", "", 0], "nor is there another way to pay it, or anything asked about one");
    assert.ok(!everything(page).includes(G(77)));
    assert.deepEqual([page.text("stamp"), page.document.getElementById("stamp").className, page.text("due-line")], ["Do not pay", "stamp off", "A check on this invoice failed. Do not send any money for it."]);
    assert.match(page.text(), /Do not pay this invoice/);
    assert.deepEqual([page.text("payto-label"), page.text("address"), ...["qr", "address-tools"].map((id) => page.document.getElementById(id).hidden)],
      ["This invoice's own address", "Not shown, because not every check has passed.", true, true]);
    assert.match(page.text("checks"), /It was created with other code \(abab/);
    const marks = page.document.querySelectorAll("#checks .tag").map((tag) => `${tag.className}: ${tag.textContent}`);
    assert.deepEqual([...new Set(marks)].sort(), ["tag no: differs", "tag ok: same", "tag wait: read", "tag wait: you"]);
    assert.ok(!everything(page).includes(rigged.address(1)));
    assert.throws(() => page.find(/^Pay|^Use a test wallet/));
  }
  // What else a payer must not be sent to.
  const other = { wasm: "cd".repeat(32) };
  for (const [what, rig, said] of [
    ["a token somebody wrote, which could ask the wallet for anything", ({ net }) => net.runs(net.token, other), /C\w{55} runs code of its own, which could do anything when asked to transfer/],
    ["a contract at the invoice's address already", ({ net, address }) => net.runs(address(1), other), /Something else already runs at this address: cdcd/],
    ["a lockbox that runs other code", ({ net, box }) => net.runs(box.address, other), /on chain cdcd/],
    ["one that runs what another contract points it to", ({ net, box }) => net.runs(box.address, { external_ref: "somewhere else" }), /on chain code another contract can replace/],
  ]) {
    const shop1 = await shop();
    rig(shop1);
    shop1.net.close();
    const page = await shop1.buyer(1);
    assert.match(page.text(), /Do not pay this invoice/, what);
    assert.match(page.text("checks"), said);
    assert.ok(!everything(page).includes(shop1.address(1)), what);
    assert.throws(() => page.find(/^Pay|^Use a test wallet/));
  }
  // One that somebody else's account created, and nothing says in which transaction: as far as whoever hides that can get.
  const hidden = await shop();
  hidden.net.results.clear();
  const unknown = await open("pay.html", { net: hidden.net, query: `?lockbox=${hidden.box.address}&invoice=1` });
  assert.match(unknown.text("checks"), /Not shown: the transaction that created this lockbox was not found\./);
  assert.deepEqual([unknown.text("stamp"), unknown.document.getElementById("stamp").className, unknown.text("due-line")], ["Do not pay yet", "stamp off", "Not every check could be made, so this page does not say where to pay it."]);
  assert.match(unknown.text("pay"), /^Not ready to be paid.*ask the seller for the link their desk gives, which this one is not\./);
  assert.ok(!everything(unknown).includes(hidden.address(1)));
  // One whose creation cannot be looked up just now. Asked again when it can, it passes.
  const { net, address, buyer } = await shop();
  net.failing = (method) => method === "history";
  const page = await buyer(1);
  assert.equal(page.text("stamp"), "Checking");
  await page.until(() => page.text("stamp") === "Do not pay yet");
  assert.match(page.text("pay"), /ask the seller for a new link\./);
  assert.ok(!everything(page).includes(address(1)));
  for (const [failing, why] of [[(method) => method === "file", /could not load the published \w+ contract$/], [(method) => method !== "file", /The testnet server is not answering just now\. Try again in a moment\.$/]]) {
    net.failing = failing;
    await page.pass(1000);
    page.find("Check again").click();
    assert.deepEqual([page.text("stamp"), page.document.getElementById("stamp").className, page.text("address")], ["Checking", "stamp open", "Shown here once every check has passed."]);
    assert.match(page.text("pay"), /^Checking before you pay/);
    await page.until(() => page.text("stamp") === "Do not pay yet");
    await page.wait();
    assert.match(page.text("checks"), /^not runThe checks could not be made: /);
    assert.match(page.text("checks"), why);
    assert.equal(page.text("address"), "Not shown, because not every check has passed.");
  }
  net.failing = () => false;
  await page.press("Check again");
  assert.ok(page.text("address").includes(address(1)));
});

test("the invoice's page says how the invoice stands, in every state there is", async () => {
  const { net, box, address, send, buyer } = await shop();
  const lockbox = (...call) => { net.call(box.address, ...call); net.close(); };
  lockbox("create_invoice", 3n, units(100), withNumber(S, G(BOB), 77n));
  /** After something has happened: the stamp and its colour, what is left to pay and the sentence under it, the panel's title, and the two terms that are not always there. */
  const follow = (page) => async (happens, [stamp, colour, due, line, title, ...more]) => {
    happens?.();
    await page.pass(11_000);
    const $ = (id) => page.document.getElementById(id), terms = $("terms").children;
    assert.equal(page.text("payto-label"), due === "0" ? "This invoice's own address" : "Pay to this address, with a plain transfer");
    assert.deepEqual([$("address").className, $("address-tools").hidden], ["addr", false]);
    const extra = terms.flatMap((dt, i) => (/^(At the address|More than is owed|Taken off)/.test(dt.textContent) ? [`${dt.textContent}: ${terms[i + 1].textContent}`] : []));
    assert.deepEqual([page.text("stamp"), $("stamp").className, page.text("due"), page.text("due-line"), page.document.querySelector("#pay h2").textContent, ...extra], [stamp, `stamp ${colour}`, due, line, title, ...more]);
  };
  const [waits, owes, less] = [(n) => `At the address, not yet collected: ${n} TUSD`, (n) => `More than is owed, to go back: ${n} TUSD`, (n) => `Taken off since by the seller: ${n} TUSD`];
  const collect = (n) => () => lockbox("collect", BigInt(n));
  const refund = (receipt, amount, to) => lockbox("refund", G(SELLER), BigInt(receipt), BigInt(receipt), units(amount), to);

  const first = await buyer(1), one = follow(first);
  assert.equal(first.document.title, "Invoice 1 · 500 TUSD · TieOut");
  assert.ok(first.document.getElementById("note").hidden);
  assert.doesNotMatch(first.text("terms") + first.text("refund-line"), /customer number/);
  assert.match(first.text("terms"), new RegExp(`Token TUSD · C\\w{5}….{6} Issued by ${short(G(ISSUER))}`));
  lockbox("create_invoice", 4n, units(1), C(9));
  const goesTo = (page, address) => page.document.querySelectorAll("#terms a").find((a) => a.textContent === short(address)).href;
  assert.deepEqual([goesTo(first, G(ANN)), goesTo(await buyer(4), C(9))], [`https://stellar.expert/explorer/testnet/account/${G(ANN)}`, `https://stellar.expert/explorer/testnet/contract/${C(9)}`]);
  await one(null, ["Open", "open", "500", "Nothing has been paid yet.", "Pay from your wallet"]);
  await one(() => send(ANN, address(1), 200), ["Part paid", "open", "300", "Part of this invoice has been paid. The same address takes the rest.", "Pay from your wallet", waits(200)]);
  await one(collect(1), ["Part paid", "open", "300", "Part of this invoice has been paid. The same address takes the rest.", "Pay from your wallet"]);
  const arrived = "The money has arrived at the address. It is booked when anyone collects it.";
  await one(() => send(ANN, address(1), 300), ["Paid, waiting to be collected", "paid", "0", arrived, "Paid, waiting to be collected", waits(300)]);
  await one(() => send(ANN, address(1), 25), ["Paid, waiting to be collected", "paid", "0", `${arrived} 25 TUSD of it is more than was owed and becomes a credit for the refund recipient.`, "Paid, waiting to be collected", waits(325)]);
  await one(collect(1), ["Paid", "paid", "0", `Paid in full and booked by the lockbox. 25 TUSD more than is owed is waiting to go back to ${short(G(ANN))}.`, "25 TUSD to go back", owes(25)]);
  await one(() => send(ANN, address(1), 10), ["Paid", "paid", "0", "Paid in full and booked. A further 10 TUSD has arrived since; once collected it is a credit for the refund recipient.", "Money arrived that pays for nothing", waits(10), owes(25)]);
  await one(() => { collect(1)(); refund(2, 25, G(ANN)); refund(3, 10, G(ANN)); }, ["Paid", "paid", "0", "Paid in full and booked by the lockbox.", "Paid in full"]);
  // The seller takes something off it, all of which had been paid. That is Ann's to take back like anything else that is too much.
  await one(() => lockbox("credit_note", 1n, units(60), units(60)), ["Paid", "paid", "0", `Paid in full and booked by the lockbox. 60 TUSD more than is owed is waiting to go back to ${short(G(ANN))}.`, "60 TUSD to go back", less(60), owes(60)]);
  assert.match(first.text("terms"), /^Invoiced 500 TUSD Taken off since by the seller 60 TUSD Booked by the lockbox 440 TUSD/);

  // What is taken off before it was paid is not asked for.
  const two = follow(await buyer(2)), cancelled = "The seller cancelled this invoice. Do not pay it.";
  await two(() => lockbox("credit_note", 2n, units(50), 0n), ["Open", "open", "250", "Nothing has been paid yet.", "Pay from your wallet", less(50)]);
  await two(() => lockbox("cancel_invoice", 2n), ["Cancelled", "off", "0", cancelled, "Do not pay this invoice", less(50)]);
  await two(() => send(BOB, address(2), 40), ["Cancelled", "off", "0", "The seller cancelled this invoice, and 40 TUSD arrived afterwards. It pays for nothing; once collected it is a credit that goes back to the refund recipient.",
    "Money arrived that pays for nothing", less(50), waits(40)]);
  await two(collect(2), ["Cancelled", "off", "0", `${cancelled} 40 TUSD of what arrived is waiting to go back to ${short(G(BOB))}.`, "40 TUSD to go back", less(50), owes(40)]);

  // For a customer of somebody else's, known there by a number. Whoever pays by calling the lockbox gets their own excess back.
  const last = await buyer(3), three = follow(last), bob = `${short(G(BOB))} (customer number 77)`, eve = `${short(G(EVE))} (customer number 5)`;
  assert.match(last.text("refund-line"), new RegExp(`only ${short(G(BOB))} can be refunded \\(customer number 77\\)`));
  assert.match(last.text("terms"), new RegExp(`Refunds go only to ${short(G(BOB))} · customer number 77`));
  await three(() => lockbox("pay", G(EVE), 3n, units(101), 5n), ["Paid", "paid", "0", `Paid in full and booked by the lockbox. 1 TUSD more than is owed is waiting to go back to ${eve}.`, "1 TUSD to go back", owes(1)]);
  await three(() => { send(BOB, address(3), 2); collect(3)(); }, ["Paid", "paid", "0", `Paid in full and booked by the lockbox. 3 TUSD more than is owed is waiting to go back to ${bob} and ${eve}.`, "3 TUSD to go back", owes(3)]);
});

test("whoever comes is offered what they can do about an invoice, and nothing else", async () => {
  const { net, box, address, send, buyer } = await shop({ invoices: [1, 2, 3, 4, 5, 6, 7].map((n) => [n, 100, ANN]) });
  const lockbox = (...call) => { net.call(box.address, ...call); net.close(); };
  send(ANN, address(2), 40);
  net.payIn(G(71), address(2));
  send(ANN, G(71), 10);
  send(ANN, address(3), 100);
  send(ANN, address(4), 100);
  lockbox("collect", 4n);
  send(ANN, address(4), 7);
  lockbox("cancel_invoice", 5n);
  send(ANN, address(5), 8);
  send(ANN, address(6), 109);
  lockbox("collect", 6n);
  lockbox("cancel_invoice", 7n);

  /** What the panel says to somebody without a wallet or, after its title and the wallet, to somebody with this one. */
  const told = async (invoice, who = null) => {
    const page = await buyer(invoice, { shelf: browserOf(EVE, EVE, who ?? EVE) });
    if (!who) return page.text("pay").replace(/Use a test walletConnect Varial \(Freighter\)The test wallet is made here.*$/, " [connect]");
    await page.press("Use a test wallet");
    const holds = `Connected: Test wallet 3${G(who)} · holds ${(Number(net.held(G(who))) / 1e7).toLocaleString("en-US")} TUSD`;
    assert.ok(page.text("pay").includes(holds), page.text("pay"));
    return page.text("pay").replace(holds, " [wallet] ").replace(/Use another wallet/, " [another] ").trim();
  };
  const ann = "GBB2OL…6TZAU6", pay = "TUSDPay with Test wallet 3 [another]";
  const stranger = ` This wallet is not the refund recipient. If you send more than is owed, the excess goes back to ${ann}, not to this wallet. So does anything the seller gives back later.`;
  const underway = "10 TUSD more is already at this invoice's pay-in address, and is not asked for again. Anyone can pass it on, below.40 TUSD already at the address has not been collected yet. Collect it now";
  const free = "It needs no permission: this wallet only pays the network fee.Collect [another]";
  const nothing = (n, state) => `Money arrived that pays for nothing${n} TUSD is at the address of an invoice that is ${state}. Anyone can have the lockbox collect it, which records it as a credit that only the refund recipient can get back. Connect any testnet wallet to do it. [connect]`;
  const credit = (n) => `Collect it [wallet] ${n} TUSD is waiting at the address. Collecting records it as a credit for the refund recipient. ${free}`;
  const kept = `More was paid than is owed. The lockbox keeps 9 TUSD apart for ${ann} and sends it nowhere else.`;
  for (const [invoice, who, said] of [
    [1, null, "Pay from your walletConnect a wallet on Stellar testnet. This page asks it to sign one transfer of this token to the invoice's address, and refuses to prepare anything that would ask for more. [connect]"],
    [1, ANN, `Pay this invoice [wallet] ${pay}`],
    [1, BOB, `Pay this invoice [wallet] ${pay}${stranger}`],
    [2, ANN, `Pay this invoice [wallet] ${pay} ${underway}`],
    [2, BOB, `Pay this invoice [wallet] ${pay}${stranger}${underway}`],
    [3, null, "Paid, waiting to be collectedThe money is at the address. Anyone at all can tell the lockbox to collect it. Connect any testnet wallet to do it. [connect]"],
    [3, BOB, "Collect it [wallet] 100 TUSD is waiting at the address. Collecting needs no permission: this wallet only pays the network fee.Collect [another]"],
    [4, null, nothing(7, "paid")],
    [4, BOB, credit(7)],
    [5, null, nothing(8, "cancelled")],
    [5, ANN, credit(8)],
    [6, null, `9 TUSD to go back${kept} Connect that wallet and it can take it back, without asking the seller. [connect]`],
    [6, ANN, `9 TUSD to go back [wallet] ${kept}Take it back [another]`],
    [6, SELLER, `9 TUSD to go back [wallet] ${kept}Send it back [another]`],
    [6, BOB, `9 TUSD to go back [wallet] ${kept}Only that wallet, or the seller's, can ask for it. This is neither. [another]`],
    [7, null, "Do not pay this invoiceThe seller cancelled it. Anything sent here now does not pay for anything."],
  ]) assert.equal(await told(invoice, who), said, `invoice ${invoice}, ${who}`);
});

test("while a wallet is asked to sign, the page says what for and does nothing else", async () => {
  const { net, address, send, buyer } = await shop({ issuer: null });
  const asked = [];
  let answer;
  const wallet = varialOf(77, (xdr) => new Promise((resolve) => { asked.push(xdr); answer = resolve; }));
  const page = await buyer(1, { wallet }), $ = (id) => page.document.getElementById(id), buttons = () => $("pay").querySelectorAll("button");
  const held = async (label) => {
    await page.pass(1000);
    page.find(label).click();
    await page.until(() => answer);
  };
  // It is not on testnet yet.
  await page.press("Connect Varial (Freighter)");
  assert.match(page.text("pay"), new RegExp(`^Fund this wallet firstConnected: Varial${G(77)} · no account on testnet yet`));
  await page.press("Fund it from the faucet");
  assert.match(page.text("pay"), /^Pay this invoice.* · holds 10,000 XLM/);

  await held("Pay with Varial");
  assert.match(page.text("pay"), /Waiting for Varial to sign. The network fee is at most 0\.\d+ XLM/);
  assert.deepEqual([...new Set(buttons().map((b) => b.disabled))], [true]);
  page.find("Pay with Varial").click();
  page.find("Use another wallet").click();
  await page.settle();
  assert.deepEqual([asked.length, $("pay").querySelectorAll(".busy").length], [1, 1]);
  // Nor can anything else be begun with a button that is drawn meanwhile, as typing in the field above it does.
  await page.unfold("wrong");
  await page.fill("w-asset", "XLM");
  $("w-found").querySelector("button").click();
  // However long that takes, and whatever happens meanwhile, it goes on saying so, and asks for nothing. Then it shows how things stand.
  const before = net.asked;
  send(BOB, address(1), 40);
  send(BOB, G(77), 5);
  await page.pass(30_000);
  assert.deepEqual([net.asked - before, page.document.querySelectorAll(".pay-side .busy").length], [0, 1]);
  assert.match(page.text("pay"), /Waiting for Varial to sign/);
  assert.equal(page.text("due"), "500");
  answer = void answer(false);
  await page.wait();
  assert.match(page.text("pay"), /^Pay this invoice.* · holds 10,005 XLM.*The user declined\.$/);
  assert.equal(page.text("due"), "460");
  assert.equal(net.held(address(1)), units(40));
  assert.ok(page.document.activeElement === page.find("Pay with Varial"), "the keyboard is on the button that takes the place of the one pressed");

  // Tried again, the message is gone, and what was done is listed.
  await page.fill("amount", "150");
  await held("Pay with Varial");
  assert.doesNotMatch(page.text("pay"), /declined/);
  let sending = "";
  net.failing = (method) => { if (method === "sendTransaction") sending = page.text("pay"); return false; };
  answer = void answer(true);
  await page.wait();
  assert.match(sending, /Sending the transfer to testnet$/);
  const log = () => page.document.querySelectorAll(".log li").map((li) => li.textContent);
  assert.deepEqual([net.held(address(1)), log()], [units(190), ["Sent 150 XLM to the invoice's addressview transaction"]]);
  assert.match(page.text("pay"), / · holds 9,855 XLM.*190 XLM already at the address has not been collected yet/);
  assert.equal($("amount").getAttribute("aria-label"), "Amount in XLM");
  await held("Collect it now");
  answer = void answer(true);
  await page.wait();
  assert.deepEqual(log(), ["Collected and booked by the lockboxview transaction", "Sent 150 XLM to the invoice's addressview transaction"]);
  // What the wallet holds is counted again when something has happened, and when somebody comes back to the page.
  send(BOB, G(77), 2);
  send(BOB, address(1), 1);
  await page.pass(10_000);
  assert.match(page.text("pay"), / · holds 9,857 XLM.*1 XLM already at the address/);
  assert.ok(page.document.activeElement !== $("amount"), "and nobody's keyboard is put in the field");
  send(BOB, G(77), 3);
  await page.pass(10_000);
  assert.match(page.text("pay"), / · holds 9,857 XLM/);
  page.document.dispatch("visibilitychange");
  await page.settle();
  assert.match(page.text("pay"), / · holds 9,860 XLM/);
  await page.press("Use another wallet");
  assert.match(page.text("pay"), /^Pay from your wallet/);
});

test("a browser wallet that is not there, on another network or not willing is asked for nothing more", async () => {
  const { buyer } = await shop();
  const there = varialOf(77, () => assert.fail("nothing is to be signed"));
  for (const [wallet, said] of [
    [null, /The Varial wallet \(formerly Freighter\) was not found in this browser\. Install it from varialwallet\.com, or use a test wallet\.$/],
    [{ ...there, isConnected: async () => ({ isConnected: false }) }, /was not found in this browser/],
    [{ ...there, isConnected: async () => { throw new Error("no answer"); } }, /was not found in this browser/],
    [{ ...there, requestAccess: async () => ({ error: { message: "The user rejected this request." } }) }, /The user rejected this request\.$/],
    [{ ...there, requestAccess: async () => ({ address: "" }) }, /Varial did not share an address\.$/],
    [{ ...there, getNetwork: async () => ({ networkPassphrase: S.Networks.PUBLIC }) }, /Varial is not on Testnet\. Switch its network to Testnet and connect again\.$/],
  ]) {
    const page = await buyer(1, { wallet });
    await page.press("Connect Varial (Freighter)");
    assert.match(page.text("pay"), said);
    assert.match(page.text("pay"), /^Pay from your wallet/);
  }
  // One that gives neither a signature nor a reason has not signed. Its script is loaded once, however often it is connected.
  const page = await buyer(1, { wallet: { ...varialOf(BOB), signTransaction: async () => ({}) } });
  await page.press("Connect Varial (Freighter)");
  await page.press("Pay with Varial");
  assert.match(page.text("pay"), /Varial did not sign the transaction\.$/);
  await page.press("Use another wallet");
  await page.press("Connect Varial (Freighter)");
  assert.equal(page.document.head.querySelectorAll("script").filter((s) => /varial/.test(s.src)).length, 1);
});

test("a buyer is never asked to pay twice: by a server that is behind, after somebody else paid, or for a sum that was reset", async () => {
  const { net, address, send, buyer } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 300, BOB]] });
  const page = await buyer(1), due = () => page.document.getElementById("due").textContent;
  await page.press("Use a test wallet");

  // The answers to what comes after the payment are from before it.
  const paid = net.ledger;
  net.behind = (method) => (method === "getLedgerEntries" && net.ledger > paid ? net.ledger - paid : 0);
  await page.press("Pay with Test wallet 3");
  assert.equal(net.held(address(1)), units(500));
  assert.match(page.text("pay"), /^Sent, and not shown here yet/);
  assert.equal(page.text("due-line"), "What was just sent from here is not in these figures yet.");
  assert.throws(() => page.find(/^Pay with/));
  await page.press("Look again");
  assert.match(page.text("pay"), /^Sent, and not shown here yet.*The testnet server is behind just now, so what it says is out of date\. Try again in a moment\.Sent 500 TUSD/);
  net.behind = () => 0;
  await page.pass(10_000);
  assert.deepEqual([due(), page.text("stamp")], ["0", "Paid, waiting to be collected"]);
  net.behind = () => 5;
  await page.pass(20_000);
  assert.equal(due(), "0", "an older answer does not take the place of a newer one");
  net.behind = () => 0;

  // Somebody pays part of another one while a sum is being typed.
  const other = await buyer(3);
  await other.press("Use a test wallet");
  const sum = other.document.getElementById("amount");
  await other.fill("amount", "120");
  net.fund(G(77));
  net.payIn(G(70), address(3));
  send(ANN, G(70), 10);
  await other.pass(10_000);
  assert.match(other.text("payin"), /10 TUSD has arrived at pay-in account/);
  assert.equal(sum.value, "120", "what is typed stays, whatever is drawn around it");
  // So does a sum that is more than is owed, if somebody means that.
  await other.fill("amount", "350");
  net.payIn(G(71), address(3), { approved: false });
  send(ANN, G(71), 10);
  await other.pass(10_000);
  assert.match(other.text("payin"), new RegExp(`10 TUSD is in a pay-in account that does not let the gateway move it, ${short(G(71))}\\. Nobody can move it, so it does not count as paid\\.`));
  assert.equal(sum.value, "350");
  await other.fill("amount", "120");
  assert.ok(other.document.activeElement === sum, "and so does the cursor");
  send(BOB, address(3), 100);
  await other.press("Pay with Test wallet 3").catch(() => {});
  assert.match(other.text("pay"), /This invoice has just changed: 190 TUSD is left to pay, not 290 TUSD\. Nothing was sent\./);
  assert.deepEqual([net.held(address(3)), sum.value], [units(100), "120"]);
  // Unless it is more than is left by then.
  send(BOB, address(3), 90);
  await other.pass(10_000);
  assert.equal(sum.value, "100", "and what is on its way in a pay-in account is not left to pay");
  await other.press("Pay with Test wallet 3");
  assert.deepEqual([net.held(address(3)), net.held(G(70))], [units(290), units(10)]);
  // Nor is somebody interrupted who has not finished typing.
  const slow = await buyer(2);
  await slow.press("Use a test wallet");
  await slow.fill("amount", "12.");
  send(ANN, address(2), 100);
  await slow.pass(10_000);
  assert.deepEqual([slow.text("due"), slow.document.getElementById("amount").value], ["200", "12."]);
});

test("a look that was under way when a button was pressed neither draws over what it does nor brings back how things were", async () => {
  const { net, address, send, buyer } = await shop();
  let sign = null, late = null;
  const page = await buyer(1, { wallet: varialOf(BOB, () => new Promise((resolve) => { sign = resolve; })) });
  /** The next question is answered once the test says so: as things are by then, or as they were when it was asked. */
  const hold = () => {
    const then = net.ledger;
    late = null;
    net.holding = () => (late ? undefined : new Promise((resolve) => {
      late = (old) => { if (old) net.behind = () => { net.behind = () => 0; return net.ledger - then; }; resolve(); return page.settle(); };
    }));
  };
  await page.press("Connect Varial (Freighter)");
  await page.pass(1000);
  hold();
  await page.pass(10_000);
  page.find("Pay with Varial").click();
  await page.until(() => sign);
  send(EVE, address(1), 40);
  await late();
  assert.match(page.text("pay"), /Waiting for Varial to sign/);
  assert.deepEqual([...new Set(page.document.querySelectorAll("#pay button").map((b) => b.disabled))], [true]);
  sign(false);
  await page.wait();
  assert.equal(page.text("due"), "460");

  sign = null;
  await page.pass(1000);
  hold();
  await page.pass(10_000);
  page.find("Pay with Varial").click();
  await page.until(() => sign);
  sign(true);
  await page.wait();
  assert.deepEqual([page.text("due"), page.text("stamp")], ["0", "Paid, waiting to be collected"]);
  await late(true);
  assert.deepEqual([page.text("due"), page.text("stamp")], ["0", "Paid, waiting to be collected"]);
});

test("what has arrived at a pay-in address is not asked for again, whoever looks and whichever address the gateway names by now", async () => {
  const { net, box, address, send, buyer } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 80, BOB], [4, 50, BOB], [5, 90, BOB]] }), shown = (page, ...ids) => ids.map((id) => page.document.getElementById(id).textContent);
  // Somebody was given an address and paid part. Since then somebody else has had another made for the same invoice.
  net.payIn(G(70), address(1));
  net.payIn(G(71), address(1));
  net.close();
  send(EVE, G(70), 200);
  const page = await buyer(1);
  await page.until(() => /has arrived/.test(page.text("payin")));
  assert.deepEqual(shown(page, "stamp", "due", "due-line"), ["Open", "300", "200 TUSD has arrived at this invoice's pay-in address and has not been passed on yet."]);
  await page.press("Use a test wallet");
  assert.equal(page.document.getElementById("amount").value, "300");
  assert.match(page.text("pay"), /200 TUSD more is already at this invoice's pay-in address, and is not asked for again\. Anyone can pass it on, below\./);

  // The rest comes while somebody has the page open and is about to send it.
  send(EVE, G(70), 300);
  await page.press("Pay with Test wallet 3").catch(() => {});
  assert.match(page.text("pay"), /This invoice has just changed: nothing is left to pay, not 300 TUSD\. Nothing was sent\./);
  assert.equal(net.held(address(1)), 0n);
  await page.pass(10_000);
  const all = "500 TUSD is at this invoice's pay-in address, and nothing more is to pay. It reaches the invoice once somebody passes it on. Anyone can, below.";
  for (const one of [page, await buyer(1)]) {
    await one.until(() => /500 TUSD has arrived/.test(one.text("payin")));
    assert.deepEqual([...shown(one, "stamp", "due", "payto-label"), one.document.getElementById("stamp").className], ["Paid, waiting to be passed on", "0", "This invoice's own address", "stamp paid"]);
    assert.ok(one.text("pay").startsWith(`Paid, waiting to be passed on${all}`), one.text("pay"));
    assert.doesNotMatch(one.text("payin"), /as an ordinary payment|Make a pay-in address/, "nor is there any other address to pay");
  }
  await page.press("Pass it on and collect");
  assert.deepEqual([box.invoiceAt(1n).status, net.held(G(70))], ["Paid", 0n]);
  // It can be more than was asked for, or the rest of what was paid in part before.
  net.payIn(G(76), address(4));
  send(EVE, address(4), 10);
  send(EVE, G(76), 30);
  const partly = await buyer(4);
  assert.deepEqual(shown(partly, "stamp", "due", "due-line"), ["Part paid", "10", "Part of this invoice has been paid. The same address takes the rest. 30 TUSD has arrived at this invoice's pay-in address and has not been passed on yet."]);
  send(EVE, G(76), 40);
  const generous = await buyer(4);
  assert.deepEqual(shown(generous, "stamp", "due-line"), ["Paid, waiting to be passed on", "Part of this invoice has been paid. 70 TUSD has arrived at this invoice's pay-in address and has not been passed on yet."]);
  assert.deepEqual(shown(generous, "due", "payto-label"), ["0", "This invoice's own address"]);
  assert.match(generous.text("pay"), /^Paid, waiting to be passed on70 TUSD is at this invoice's pay-in address/);

  // Whoever presses before the page has found out what was paid before is kept waiting until it has: whichever accounts there were, or which one there is.
  const named = (method, tx) => method === "simulateTransaction" && JSON.stringify(plain(tx.operations[0].func)).includes(net.gateway);
  for (const [number, sum, first, second, asks] of [[2, 300, G(72), G(73), (method) => method === "getEvents"], [5, 90, G(78), G(77), named]]) {
    for (const account of asks === named ? [first] : [first, second]) net.payIn(account, address(number));
    net.close();
    send(EVE, first, sum);
    let answer = null;
    net.holding = (...asked) => (asks(...asked) && !answer ? new Promise((resolve) => { answer = resolve; }) : undefined);
    const quick = await buyer(number);
    await quick.press("Use a test wallet");
    assert.equal(quick.document.getElementById("due").textContent, String(sum), "so far as it knows");
    await quick.pass(1000);
    quick.find("Pay with Test wallet 3").click();
    await quick.pass(5000);
    assert.match(quick.text("pay"), /Looking for what has been paid already$/);
    answer();
    await quick.wait();
    assert.match(quick.text("pay"), new RegExp(`nothing is left to pay, not ${sum} TUSD\\. Nothing was sent\\.`));
    assert.equal(net.held(address(number)), 0n);
  }
  // Not for ever, though: the network may never say.
  net.payIn(G(74), address(3));
  net.payIn(G(75), address(3));
  net.close();
  send(EVE, G(74), 60);
  net.holding = (method) => (method === "getEvents" ? new Promise(() => {}) : undefined);
  const kept = await buyer(3);
  await kept.press("Use a test wallet");
  await kept.press("Pay with Test wallet 3");
  assert.equal(net.held(address(3)), units(80));
});

test("a pay-in address with a mistake in it is said to be one, and does not keep the page from working", async () => {
  const { net, box, address, send, buyer } = await shop(), good = G(70), wrong = `${good.slice(0, 20)}${good[20] === "A" ? "B" : "A"}${good.slice(21)}`;
  net.payIn(good, address(1));
  net.close();
  send(EVE, good, 40);
  // What is kept in the browser may be no better.
  const shelf = browserOf(EVE, EVE, ANN);
  shelf.set(`tieout:payin:${box.address}:1`, JSON.stringify([wrong, "GABC", 7, null]));
  for (const bad of [wrong, "GABC", address(1)]) {
    const page = await buyer(1, { shelf, link: `&payin=${bad}` });
    await page.until(() => /has arrived/.test(page.text("payin")));
    assert.match(page.text("payin"), /The pay-in address in this link is not an address: something in it was changed on the way\. Do not pay it\. Ask the seller for the link again\./);
    assert.match(page.text("payin"), /40 TUSD has arrived at pay-in account/);
    assert.ok(!page.text().includes(bad) || bad === address(1));
  }
  const page = await buyer(1);
  await page.until(() => /has arrived/.test(page.text("payin")));
  await page.unfold("look-up");
  await page.fill(page.document.querySelectorAll("input").find((i) => i.getAttribute("placeholder") === "G…"), wrong);
  await page.press("Look for it");
  assert.deepEqual([page.went, page.find("Not an account address").disabled], [[], false]);
});

test("a press that was on its way when the page changed under it does nothing, and any other counts", async () => {
  const { net, box, address, send, buyer, seller } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 300, BOB]] });
  /** Presses a button as soon as something is so. */
  const late = async (page, so, label) => {
    await page.until(so);
    page.find(label).click();
    await page.wait();
  };
  // Another button is where one was.
  const page = await buyer(2);
  await page.press("Use a test wallet");
  send(BOB, address(2), 300);
  await late(page, () => page.text("pay").startsWith("Collect it"), "Collect");
  assert.equal(net.held(address(2)), units(300));
  // The same button in the same place would pay another sum: some was paid and booked, all between two looks.
  const other = await buyer(3);
  await other.press("Use a test wallet");
  send(BOB, address(3), 100);
  net.call(box.address, "collect", 3n);
  net.close();
  await late(other, () => other.document.getElementById("amount").value === "200", "Pay with Test wallet 3");
  assert.equal(net.held(address(3)), 0n);
  // The second refund on the list has become the first.
  for (const [n, who, amount] of [[1, ANN, 520], [2, BOB, 40]]) {
    send(who, address(n), amount);
    net.call(box.address, "collect", BigInt(n));
  }
  net.close();
  const desk = await seller(), first = net.held(G(ANN)), owed = () => box.books.credits;
  assert.equal(owed(), units(60));
  net.call(box.address, "refund", G(ANN), 2n, 1n, units(20), G(ANN));
  net.close();
  await late(desk, () => !desk.text("credits").includes("20"), "Refund");
  assert.deepEqual([owed(), net.held(G(ANN)) - first], [units(40), units(20)]);
  // It is the same one, further down: an invoice was recorded in another tab.
  await desk.pass(1500);
  net.call(box.address, "create_invoice", 4n, units(5), G(ANN));
  net.close();
  await late(desk, () => desk.document.querySelectorAll("#invoices tr").length === 5, "Refund");
  assert.equal(owed(), units(40));
  await desk.pass(1500);
  await desk.press("Refund");
  assert.equal(owed(), 0n);

  // Something was drawn, and nothing about this button is different: neither in another row, nor in another panel.
  await desk.unfold("more-4");
  send(ANN, address(1), 5);
  await desk.pass(10_000);
  send(ANN, address(1), 5);
  await late(desk, () => desk.text("tiles").includes("booked10"), "Cancel");
  assert.ok(desk.find("Cancel 4 for good?"));
  let faults = 3;
  net.failing = (method, tx) => method === "simulateTransaction" && plain(tx.operations[0].func).invoke_contract.function_name === "latest" && faults-- > 0;
  const calm = await buyer(3);
  assert.equal(calm.text("payin"), "");
  await late(calm, () => calm.text("payin").startsWith("Paying from an exchange?"), "Use a test wallet");
  assert.match(calm.text("pay"), /^Pay this invoice/);
});

test("a wallet that could not be asked about is not taken for one without an account, and what is asked again is answered", async () => {
  const { net, address, buyer, seller } = await shop();
  const page = await buyer(1);
  let faults = 0;
  // Asked what the wallet holds, one of the servers has a fault of its own, for longer than anybody waits.
  net.failing = (method, tx) => method === "simulateTransaction" && plain(tx.operations[0].func).invoke_contract?.function_name === "balance" && ++faults > 0;
  await page.press("Use a test wallet");
  assert.match(page.text("pay"), /^Pay from your wallet.*The testnet server is not answering just now. Try again in a moment.$/);
  assert.equal(faults, 8);
  // And then for less.
  faults = 7;
  net.failing = (method) => method === "getLedgerEntries" && faults-- > 0;
  await page.press("Use a test wallet");
  await page.press("Pay with Test wallet 3");
  assert.equal(net.held(address(1)), units(500));

  // Pages that are opened while nobody answers open when somebody does.
  for (const visit of [() => buyer(2), seller]) {
    let silent = 50;
    net.failing = () => silent-- > 0;
    const late = await visit();
    await late.until(() => silent < 0 && late.text().includes("300"));
    assert.match(late.warnings.join(), /not answered: (fetch failed|This site is not answering just now)/);
  }
});

test("a buyer is told what stands in the way: no such invoice, no trustline, too little money, a server that has not heard of the invoice yet", async () => {
  const { net, box, address, buyer } = await shop();
  const wrong = await buyer(9), fields = (page) => ["f-lockbox", "f-invoice"].map((id) => page.document.getElementById(id).value);
  assert.match(wrong.text("fatal"), /^Invoice 9 of lockbox \S+ could not be read from testnet. The lockbox has no invoice with that number. \(InvoiceNotFound\)$/);
  assert.deepEqual([wrong.document.getElementById("finder").hidden, ...fields(wrong)], [false, box.address, "9"], "ready to be corrected");
  await wrong.fill("f-invoice", "2");
  await wrong.press("Open it");
  assert.deepEqual(wrong.went.map((url) => Object.fromEntries(new URL(url).searchParams)), [{ lockbox: box.address, invoice: "2" }]);
  // A link with nothing to look up in it asks for that, and asks the network nothing.
  for (const [query, kept] of [["", ""], [`?lockbox=${box.address}`, box.address], [`?lockbox=${box.address}&invoice=1x`, box.address], ["?lockbox=GABC&invoice=1", ""]]) {
    const asked = net.asked, lost = await open("pay.html", { net, query });
    assert.deepEqual([lost.document.getElementById("finder").hidden, lost.document.getElementById("loading").hidden, ...fields(lost), net.asked], [false, true, kept, "1", asked], query);
  }
  // The customer's own account, without a trustline for the currency.
  net.fund(G(77), { limit: null });
  net.fund(G(78), { amount: units(20) });
  net.close();
  const bare = await buyer(1, { shelf: browserOf(EVE, EVE, 77) });
  await bare.press("Use a test wallet");
  assert.match(bare.text("pay"), /· holds 0 TUSD/);
  await bare.press("Pay with Test wallet 3");
  assert.match(bare.text("pay"), /An account in this transaction has no trustline for this token/);
  const poor = await buyer(1, { shelf: browserOf(EVE, EVE, 78) });
  await poor.press("Use a test wallet");
  await poor.press("Pay with Test wallet 3");
  assert.match(poor.text("pay"), /the one paying has too little of this token/);
  assert.equal(net.held(address(1)), 0n);

  net.call(box.address, "create_invoice", 3n, units(70), G(ANN));
  net.close();
  let late = 4;
  net.behind = (method) => (method === "getLedgerEntries" && late-- > 0 ? 1 : 0);
  const early = await buyer(3);
  assert.ok(late <= 0);
  assert.match(early.text(), /No. 3.*70.*TUSD to pay/);
});

test("what the invoice's page hands out: its address, a link the next reader need not look anything up for, a sheet of paper", async () => {
  const { net, box, address, made, buyer } = await shop();
  // What a link says is used if it can be what it should be. The rest is as good as not there.
  for (const more of ["", `&made=${made}`, `&made=${made.slice(1)}&payin=${G(1).slice(1)}`]) {
    const page = await open("pay.html", { net, query: `?lockbox=${box.address}&invoice=1&for=October${more}` });
    assert.match(page.text("payin"), /Anyone can make one\./);
    assert.doesNotMatch(page.text("payin"), /did not pass/, "there is none to say that of");
    await page.press("Copy address");
    await page.press("Copy link to this invoice");
    await page.press("Print");
    const link = new URL(page.copied[1]);
    assert.deepEqual([page.copied[0], link.pathname, Object.fromEntries(link.searchParams), page.files], [address(1), "/pay.html", { lockbox: box.address, invoice: "1", for: "October", made }, ["printed"]]);
    assert.deepEqual(page.warnings, []);
  }
});

test("the QR codes are of the addresses beside them", async () => {
  const { net, address, buyer } = await shop();
  // Draws each character as a row of eight dots, so that a drawing can be read back.
  const qr = (_type, _level) => {
    let text = "", made = false;
    return {
      addData: (data, mode) => { assert.ok(mode === "Alphanumeric" && /^[A-Z2-7]+$/.test(data)); text = data; }, make: () => { made = true; },
      getModuleCount: () => (made ? text.length : 0), isDark: (row, column) => { assert.ok(row < text.length && column < text.length); return column < 8 && ((text.charCodeAt(row) >> column) & 1) === 1; },
    };
  };
  const drawn = (box) => {
    const [svg, ...more] = box.querySelectorAll("svg"), rows = [];
    assert.equal(more.length, 0, "one, however often the page has drawn itself");
    for (const [, column, row] of box.querySelector("path").getAttribute("d").matchAll(/M(\d+) (\d+)h1v1h-1z/g)) rows[row] = (rows[row] ?? 0) | (1 << column);
    assert.equal(svg.getAttribute("viewBox"), `0 0 ${rows.length} ${rows.length}`);
    return String.fromCharCode(...rows);
  };
  net.payIn(G(71), address(1));
  const page = await buyer(1, { qr }), codes = () => page.document.querySelectorAll(".qr").map(drawn);
  assert.deepEqual(codes(), [address(1)]);
  await page.press("Make a pay-in address");
  const [, account] = /ordinary payment(G[A-Z2-7]{55})/.exec(page.text("payin"));
  assert.deepEqual(codes(), [address(1), account]);
  assert.ok(!page.document.getElementById("qr").hidden);
});

test("money in somebody's own account has not arrived, and money in a locked one can be passed on by anybody", async () => {
  const { net, box, address, send, buyer } = await shop();
  const [keyed, locked, mute] = [71, 72, 73].map(G);
  net.payIn(mute, address(1), { approved: false });
  send(EVE, mute, 500);
  net.payIn(keyed, address(1), { weight: 1 });
  send(EVE, keyed, 500);
  // The link names one account that the gateway may not move money out of, and the gateway another that its owner can empty.
  const page = await buyer(1, { link: `&payin=${mute}` });
  assert.ok(!page.text().includes("has arrived"));
  assert.match(page.text("payin"), /The pay-in address in this link did not pass its checks. Do not pay it./);
  assert.doesNotMatch(page.text("payin"), /The account the gateway names/, "one of them is enough to be told of");
  await page.press("Copy link to this invoice");
  assert.equal(new URL(page.copied[0]).searchParams.get("payin"), null, "nobody else is sent there");
  // Nor has money in an account that is another invoice's: it reaches that one.
  const elsewhere = G(74);
  net.payIn(elsewhere, address(2));
  send(EVE, elsewhere, 500);
  const strayed = await buyer(1, { link: `&payin=${elsewhere}` });
  assert.match(strayed.text("payin"), /The pay-in address in this link did not pass its checks\. Do not pay it\..*differsIts route leads to this invoice's address, in the invoice's token, and it can receive that tokenIts route leads somewhere else: C\w{55}same/);
  assert.ok(!strayed.text().includes("has arrived"));
  assert.ok(![...strayed.shelf.values()].some((kept) => kept.includes(elsewhere)), "and it is not remembered as this invoice's");
  net.payIn(locked, address(1));
  send(ANN, locked, 500);
  await page.pass(10_000);
  assert.match(page.text("due-line"), /500 TUSD has arrived at this invoice's pay-in address and has not been passed on yet/);
  await page.press("Pass it on and collect");
  assert.deepEqual([box.books.applied, net.held(keyed), net.held(locked)], [units(500), units(500), 0n]);
  assert.match(page.text("pay"), /^Paid in full/);
  // What nobody can move is still said to be there. The invoice needs no other address for that.
  assert.match(page.text("payin"), /500 TUSD is in a pay-in account that does not let the gateway move it/);
  assert.doesNotMatch(page.text("payin"), /Make a pay-in address|Anyone can make one/);
});

test("a pay-in address is made, checked, paid as an exchange would, and emptied into the invoice", async () => {
  const { net, box, address, buyer } = await shop({ issuer: null });
  const page = await buyer(1);
  assert.match(page.text("payin"), /A throwaway test wallet pays for it: 1\.5 test XLM stays in the account for good/);
  const said = overheard(net, page), heard = () => said.splice(0);
  await page.press("Make a pay-in address");
  assert.deepEqual(heard(), ["Making a test wallet to pay for the account", "Creating the account, locking it and opening its route", "Checking it the way a payer would"]);
  const offered = page.text("payin");
  assert.doesNotMatch(offered, /no longer shown|has not been able to read|could not be made just now|did not pass/);
  const [, account] = /Send XLM here, as an ordinary payment(G[A-Z2-7]{55})/.exec(offered);
  assert.match(offered, /Testnet only\..*No memo is needed.*What was checked about this address \(5 checks, all passed\)/);
  const log = () => page.document.querySelectorAll(".log li").map((li) => li.textContent.replace("view transaction", ""));
  assert.deepEqual(log(), ["Opened its route to this invoice", "Created a pay-in account with its key switched off"]);
  await page.press("Copy pay-in address");
  assert.deepEqual(page.copied, [account]);
  const wallet = new URL(page.document.querySelectorAll("a").find((a) => a.textContent === "Open in a wallet").getAttribute("href"));
  assert.deepEqual(Object.fromEntries(wallet.searchParams), { destination: account, amount: "500", network_passphrase: S.Networks.TESTNET });
  heard();
  await page.press("Send a test payment as an exchange would");
  assert.deepEqual(heard(), ["Making a test wallet to stand in for the exchange", "Sending one ordinary payment, with no contract call in it"]);
  assert.equal(net.held(account), units(500) + 15_000_000n);
  assert.match(page.text("due-line"), /500 XLM has arrived at this invoice's pay-in address and has not been passed on yet/);
  assert.throws(() => page.find("Send a test payment as an exchange would"), /there is no button/, "once is enough");
  heard();
  await page.press("Pass it on and collect");
  assert.deepEqual(heard(), ["Passing it on to the invoice's address", "Collecting it into the lockbox"]);
  assert.deepEqual([net.held(account), net.held(address(1)), box.books.applied], [15_000_000n, 0n, units(500)]);
  assert.deepEqual(log().slice(0, 3), ["Collected and booked by the lockbox", "Passed on 500 XLM to the invoice's address", "An ordinary payment of 500 XLM to the pay-in address"]);
  assert.match(page.text("pay"), /^Paid in full/);
  assert.deepEqual([page.text("payin"), page.text("payin-line")], ["", ""]);
  assert.equal(page.document.activeElement?.textContent, "Paid in full", "the panel with the button is gone, and the keyboard is on what there is to read");
  assert.deepEqual(page.warnings, []);
});

test("a pay-in address is offered while the invoice is owed, and what has arrived at one can be passed on whatever has happened since", async () => {
  const { net, box, address, send, buyer } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB], [3, 80, ANN], [4, 60, ANN]] });
  const lockbox = (...call) => { net.call(box.address, ...call); net.close(); };
  const page = await buyer(1), $ = (id) => page.document.getElementById(id), sentTo = (n) => /ordinary payment(G[A-Z2-7]{55})/.exec(n.text("payin"))?.[1];
  assert.match(page.text("payin"), /^Paying from an exchange\?.*Anyone can make one\. A throwaway test wallet pays for it: 2 test XLM stays in the account for good/);
  assert.equal(page.text("payin-line"), "");
  await page.press("Make a pay-in address");
  const account = sentTo(page);
  // Paid some other way, the invoice needs no such address any more.
  send(ANN, address(1), 500);
  await page.pass(10_000);
  assert.deepEqual([page.text("payin"), page.text("payin-line")], ["", ""]);
  // Whoever had copied it pays all the same. That is said on the page of whoever looks next, and nothing is offered.
  send(EVE, account, 30);
  const next = await buyer(1);
  await page.pass(10_000);
  for (const visitor of [next, page]) assert.match(visitor.text("payin"), new RegExp(`^Paying from an exchange\\?.*30 TUSD has arrived at pay-in account ${short(account)}\\. It reaches the invoice when someone passes it on, and anyone can\\.`));
  assert.ok(!next.text().includes(account));
  assert.doesNotMatch(next.text("payin"), /no longer shown|has not been able to read|No memo is needed|as an ordinary payment|Anyone can make one/);
  assert.equal(next.document.querySelector("#payin .heads-up").getAttribute("role"), "status");
  await next.press("Pass it on and collect");
  assert.deepEqual([net.held(account), box.books.credits], [0n, units(30)]);
  assert.equal(next.text("payin"), "");
  // What nobody can move is said as well, and is no reason to have another one made for an invoice that is paid.
  send(ANN, address(4), 60);
  net.payIn(G(71), address(4), { approved: false });
  send(EVE, G(71), 10);
  const last = await buyer(4);
  assert.match(last.text("payin"), /10 TUSD is in a pay-in account that does not let the gateway move it/);
  assert.throws(() => last.find(/^Make/));
  assert.doesNotMatch(last.text("payin"), /Anyone can make one/);

  // Money at an address that is too near its end to be offered: it can still be passed on, and there is a day by which.
  const second = await buyer(2);
  await second.press("Make a pay-in address");
  const ending = sentTo(second);
  net.close(90 * 17_280 - 2 * 17_280);
  send(BOB, ending, 300);
  const late = await buyer(2);
  assert.match(late.document.querySelector("#payin .oops").textContent, /^300 TUSD has arrived at pay-in account.*That has to happen before about 20\d\d-\d\d-\d\d \d\d:\d\d UTC: after that it cannot be moved\.$/);
  assert.equal(late.document.querySelector("#payin .oops").getAttribute("role"), "alert");
  assert.throws(() => late.find("Make a pay-in address"));
  assert.doesNotMatch(late.text("payin"), /Anyone can make one/);
  lockbox("cancel_invoice", 2n);
  await late.pass(10_000);
  await late.press("Pass it on and collect");
  assert.deepEqual([net.held(ending), box.books.credits], [0n, units(330)]);
  assert.match(late.text("pay"), /^300 TUSD to go back/);

  // The history server is slower than the network: what was just made is offered as soon as it can be checked.
  const third = await buyer(3);
  net.failing = (method, url) => method === "history" && url.includes("/accounts/");
  await third.press("Make a pay-in address");
  assert.match(third.text("payin"), /one check on it could not be made just now\. So it is not shown yet\. This page goes on trying\./);
  assert.doesNotMatch(third.text("payin"), /did not pass/);
  assert.equal(third.find("Make another").className, "quiet");
  net.failing = () => false;
  await third.pass(10_000);
  assert.equal(sentTo(third), undefined);
  await third.pass(15_000);
  assert.ok(sentTo(third));
});

test("whoever sent the wrong currency gets it back on the invoice's page, without the seller", async () => {
  const { net, box, address, buyer } = await shop(), euro = net.another(new S.Asset("EURO", G(ISSUER))), typed = `EURO:${G(ISSUER)}`;
  const page = await buyer(1), focused = () => page.document.activeElement?.textContent || page.document.activeElement?.id, log = () => page.document.querySelectorAll("#pay .log li span").map((li) => li.textContent);
  const look = async (currency) => { await page.fill("w-asset", currency); await page.press("Look for it"); return page.text("w-found"); };
  await page.unfold("wrong");
  assert.match(page.text("wrong"), new RegExp(`^Sent the wrong currency\\? At this address it does not pay the invoice, and it is not lost\\. It can go back to ${short(G(ANN))} and to nobody else\\. That takes no permission from the seller\\. Look for it$`));
  assert.deepEqual([await look(typed), focused()], ["There is no EURO at this invoice's address.", "w-asset"]);
  // Eve pays in euros for Ann, from an account that is not hers. Ann cannot hold them yet.
  net.send(G(ISSUER), address(1), units(12), { token: euro });
  net.close();
  assert.equal(await look(typed), `12 EURO is at this invoice's address.${short(G(ANN))} has no trustline for EURO. Look again once it can take it.`);
  net.put(net.place(G(ANN), euro), { amount: 0n, limit: units(1000), authorized: true }, (v) => ({ trustline: { balance: String(v.amount), limit: String(v.limit), flags: 1 } }));
  net.close();
  assert.deepEqual([await look(typed), focused()], ["12 EURO is at this invoice's address.Send it back", "Send it back"]);
  // Nobody has connected a wallet, and nobody has to: one made for the moment pays the network fee.
  const said = overheard(net, page);
  await page.press("Send it back");
  assert.deepEqual([said, page.document.getElementById("w-asset").value], [["Preparing to send it back"], ""]);
  assert.deepEqual([net.held(G(ANN), euro), net.held(address(1), euro), log(), page.text("w-found")], [units(12), 0n, [`12 EURO went back to ${short(G(ANN))}`], "Look for it"]);
  assert.deepEqual([box.books.entries, page.text("due")], [0n, "500"], "the invoice is owed as before");
  // What cannot be looked for is said, until something else is typed.
  for (const [currency, why] of [["euro", /Write the currency as CODE:ISSUER/], [`TUSD:${G(ISSUER)}`, /TUSD is what this lockbox takes/]]) {
    await look(currency);
    assert.match(page.document.querySelector("#wrong .oops").textContent, why);
    assert.equal(focused(), "w-asset");
  }
  await page.fill("w-asset", "X");
  assert.equal(page.document.querySelector("#wrong .oops"), null);
  // Nor is any of it offered beside an address that has not passed its checks.
  const rigged = await (await shop({ code: { of: LOCKBOX_CODE, is: "ab".repeat(32) } })).buyer(1);
  assert.ok(rigged.document.getElementById("wrong").hidden);
});

test("a page that is opened while the servers do not answer says so, and goes on once they do", async () => {
  const { net, buyer, seller } = await shop();
  for (const [visit, id, shown] of [[() => buyer(1), "stamp", "Open"], [seller, "tie-line", "ties out"]]) {
    let asked = 0;
    net.failing = (method) => method === "simulateTransaction" && (asked += 1) < 40;
    const page = await visit(), { warnings, document } = page;
    assert.ok(asked >= 40 && page.text(id).startsWith(shown), page.text());
    assert.equal(document.getElementById("loading").lastElementChild.textContent, "The testnet server is not answering just now. This page keeps trying…");
    assert.equal(document.getElementById("loading").hidden, true);
    // Two seconds go by between one try and the next, so that a server in trouble is not asked all the harder.
    const tried = warnings.filter((said) => said.startsWith("not answered: "));
    assert.ok(tried.length > 1 && tried.length <= 40 && !tried.some((said) => /undefined/.test(said)), String(tried));
    // Nor does one that takes too long over it.
    net.failing = () => false;
    asked = 0;
    net.holding = (method) => { if (method === "simulateTransaction" && (asked += 1) < 4) throw new Error("timeout of 30000ms exceeded"); };
    const slow = await visit();
    assert.ok(slow.text(id).startsWith(shown), slow.text());
    assert.equal(slow.document.getElementById("loading").lastElementChild.textContent, "The testnet server is not answering just now. This page keeps trying…");
    net.holding = () => {};
  }
});

test("a site that does not answer for a while is asked again which gateway it has, and one that has none does without", async () => {
  const { net, address, send, buyer, seller } = await shop();
  net.payIn(G(70), address(1));
  send(ANN, G(70), 40);
  let asked = 0;
  net.failing = (method, file) => method === "file" && file === "deployed.json" && (asked += 1) < 4;
  const start = Date.now(), desk = await seller(), said = "This site is not answering just now.";
  assert.deepEqual([asked, desk.warnings], [4, Array(3).fill(`not answered: ${said} Try again in a moment.`)]);
  assert.ok(desk.now - start >= 6000, "two seconds go by between one try and the next");
  assert.match(desk.text("invoices"), /40 is in a pay-in account/);
  asked = 0;
  assert.equal((await open("desk.html", { net })).document.getElementById("loading").lastElementChild.textContent, `${said} This page keeps trying…`);
  asked = 0;
  const page = await buyer(1);
  assert.match(page.text("payin"), /This invoice's pay-in address could not be read just now \(This site is not answering just now\. Try again in a moment\.\)/);
  await page.pass(60_000);
  assert.match(page.text("payin"), /40 TUSD has arrived at pay-in account/);

  net.gateway = null;
  const [plainPage, plainDesk] = [await buyer(1), await seller()];
  assert.deepEqual([plainPage.text("payin"), plainPage.text("stamp"), plainPage.warnings], ["", "Open", []]);
  assert.match(plainDesk.text("tie-line"), /^ties out/);
  assert.deepEqual([/pay-in/.test(plainDesk.text("invoices")), plainDesk.warnings], [false, []]);
});

test("drawing the page again leaves whoever is on it where they were", async () => {
  const { net, address, send, buyer } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB]] });
  const page = await buyer(1), { document } = page, unfold = (label) => document.querySelectorAll("summary").find((s) => s.textContent.startsWith(label)).click();
  await page.press("Use a test wallet");
  await page.press("Make a pay-in address");
  const [, account] = /ordinary payment(G[A-Z2-7]{55})/.exec(page.text("payin"));
  const open = () => document.querySelectorAll("details").filter((d) => d.open).map((d) => d.querySelector("summary").textContent);
  const byHand = document.querySelectorAll("input").find((i) => i.getAttribute("placeholder") === "G…"), still = page.find("Pay with Test wallet 3");
  await page.pass(60_000);
  assert.ok(page.find("Pay with Test wallet 3") === still, "nothing is drawn again while nothing has changed");
  unfold("What was checked");
  unfold("Sent to a pay-in address");
  await page.fill(byHand, "GABC");
  assert.ok(document.activeElement === byHand);
  // Money arrives while somebody types an address, reads the checks, or is on a button with their keyboard.
  send(BOB, account, 10);
  await page.pass(10_000);
  assert.match(page.text("payin"), /10 TUSD has arrived/);
  assert.deepEqual([byHand.value, document.activeElement === byHand, open().length], ["GABC", true, 2]);
  await page.press("Look for it");
  page.find("Not an account address");
  unfold("What was checked");
  const before = page.find("Copy pay-in address");
  before.focus();
  send(BOB, account, 10);
  await page.pass(10_000);
  assert.match(page.text("payin"), /20 TUSD has arrived/);
  assert.deepEqual(open().map((label) => label.slice(0, 24)), ["Sent to a pay-in address"], "and what was folded again stays folded");
  assert.ok(document.activeElement === page.find("Copy pay-in address") && before !== document.activeElement);
  assert.equal(document.activeElement.getAttribute("tabindex"), null, "and the Tab key still gets there");
  // Where the button is gone, or the whole panel, it is on what there is to read, and never on another button.
  page.find("Pay with Test wallet 3").focus();
  send(BOB, address(1), 500);
  await page.pass(10_000);
  assert.equal(document.activeElement?.textContent, document.querySelector("#pay h2").textContent);
  assert.match(page.text("pay"), /^Collect it/);
  const other = await buyer(2), typing = await buyer(2);
  other.find("Make a pay-in address").focus();
  await typing.press("Use a test wallet");
  typing.document.getElementById("amount").focus();
  send(BOB, address(2), 300);
  await Promise.all([other, typing].map((visitor) => visitor.pass(10_000)));
  assert.deepEqual([other.text("payin"), other.document.activeElement?.textContent], ["", "No. 2"]);
  assert.deepEqual([typing.document.getElementById("amount"), typing.document.activeElement?.textContent], [null, "Collect it"]);
  await page.press("Use another wallet");
  assert.equal(document.activeElement?.textContent, "Paid, waiting to be collected");
});

test("a page that is open when a pay-in address is made shows it by itself, however long nobody has looked at it", async () => {
  const { net, buyer } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB]] }), offered = (page) => /as an ordinary payment(G[A-Z2-7]{55})/.exec(page.text("payin"))?.[1];
  for (const [number, weeks] of [[1, 0], [2, 2]]) {
    const page = await buyer(number), maker = await buyer(number);
    assert.match(page.text("payin"), /Anyone can make one/);
    page.document.hidden = weeks > 0;
    net.close(weeks * 7 * 17_280);
    await maker.press("Make a pay-in address");
    page.document.hidden = false;
    await page.pass(60_000);
    assert.ok(offered(maker));
    assert.equal(offered(page), offered(maker));
  }
});

test("the fee for passing money on is paid by the wallet that is connected, or by one that is made for it once", async () => {
  const { net, address, send, buyer } = await shop(), made = [], fund = net.fund.bind(net);
  net.fund = (who, ...more) => { made.push(who); return fund(who, ...more); };
  const signed = [], page = await buyer(1, { wallet: varialOf(EVE, (xdr) => signed.push(xdr)) });
  for (const [n, connected] of [[70, false], [71, false], [72, true]]) {
    net.payIn(G(n), address(1));
    send(ANN, G(n), 10);
    made.length = 0;
    if (connected) await page.press("Connect Varial (Freighter)");
    else await page.pass(20_000);
    await page.until(() => /has arrived/.test(page.text("payin")));
    await page.press("Pass it on and collect");
    assert.equal(net.held(G(n)), 0n);
    assert.deepEqual([made.length, signed.length], [n === 70 ? 1 : 0, connected ? 2 : 0]);
  }
});

test("a page that nobody looks at asks nothing, and one that somebody comes back to asks at once", async () => {
  const { net, address, send, buyer, seller } = await shop();
  for (const [page, figures, before, after] of [[await buyer(1), "terms", /yet collected 10 TUSD/, /yet collected 20 TUSD/], [await seller(), "tiles", /not booked20/, /not booked30/]]) {
    const visible = (is) => { page.document.hidden = !is; page.document.dispatch("visibilitychange"); return page.settle(); };
    if (figures === "terms") send(ANN, address(1), 10);
    await page.pass(10_000);
    await visible(false);
    const asked = net.asked;
    send(ANN, address(1), 10);
    await page.pass(60_000);
    assert.equal(net.asked, asked);
    assert.match(page.text(figures), before);
    await visible(true);
    assert.match(page.text(figures), after);
  }
});

test("a pay-in address goes with the invoice's link, and is withdrawn before it is too late to use", async () => {
  const { net, box, send, buyer } = await shop();
  const maker = await buyer(1);
  await maker.press("Make a pay-in address");
  const [, account] = /ordinary payment(G[A-Z2-7]{55})/.exec(maker.text("payin"));
  assert.throws(() => maker.find("Send a test payment as an exchange would"), /there is no button/, "a throwaway wallet has no TUSD to send");
  await maker.press("Copy link to this invoice");
  const link = new URL(maker.copied[0]);
  assert.equal(link.searchParams.get("payin"), account);

  const visit = () => open("pay.html", { net, query: link.search });
  const page = await visit();
  assert.match(page.text("payin-line"), new RegExp(`^Testnet only. By an ordinary payment: ${account} · TUSD only, no memo, before 20\\d\\d-\\d\\d-\\d\\d`));
  const wallet = new URL(page.document.querySelectorAll("a").find((a) => a.textContent === "Open in a wallet").getAttribute("href"));
  assert.deepEqual([wallet.protocol, wallet.pathname, Object.fromEntries(wallet.searchParams)],
    ["web+stellar:", "pay", { destination: account, amount: "500", asset_code: "TUSD", asset_issuer: G(ISSUER), network_passphrase: S.Networks.TESTNET }]);
  assert.match(wallet.search, /=Test%20SDF%20Network%20%3B%20September%202015$/);
  send(ANN, account, 120);
  await page.pass(10_000);
  await page.press("Pass it on and collect");
  assert.deepEqual([box.books.applied, net.held(account)], [units(120), 0n]);
  assert.equal(page.document.getElementById("due").textContent, "380");

  // Not read for five minutes, it is not shown until it is, whether it is this account or everything that cannot be read. Nor is it in the last days of its route.
  const offer = /No memo is needed|as an ordinary payment|This account exists on Stellar's test network/;
  for (const failing of [(method, ...keys) => method === "getLedgerEntries" && keys.some((key) => JSON.stringify(plain(key)).includes(account)), (method) => method !== "history"]) {
    net.failing = failing;
    await page.pass(60_000);
    assert.ok(page.text("payin").includes(account) && offer.test(page.text("payin")), "a minute is no reason to take it away");
    await page.pass(6 * 60_000);
    assert.match(page.text("payin"), /not been able to read the pay-in account for a few minutes, so its address is hidden/);
    assert.ok(!page.text().includes(account));
    assert.doesNotMatch(page.text("payin"), offer);
    net.failing = () => false;
    await page.pass(60_000);
    assert.ok(page.text().includes(account));
  }
  net.close(90 * 17_280 - 4 * 17_280);
  await page.pass(20_000);
  assert.match(page.text("payin"), /near the end of its life, so it is no longer shown. Do not send to it/);
  assert.ok(!page.text().includes(account));
  assert.doesNotMatch(page.text("payin"), offer);
  assert.match((await visit()).text("payin"), /The pay-in address in this link did not pass its checks. Do not pay it.*It has run out or is about to/);
});

test("money sent to a pay-in address this browser has seen is found, whichever the invoice has by now", async () => {
  const { net, box, address, send, buyer } = await shop();
  const maker = await buyer(1);
  await maker.press("Make a pay-in address");
  const [, first] = /ordinary payment(G[A-Z2-7]{55})/.exec(maker.text("payin")), own = new Map(maker.shelf);
  const reader = await buyer(1, { link: `&payin=${first}` });
  // Somebody else makes another, and the gateway remembers one for each invoice.
  net.payIn(G(71), address(1));
  net.close();
  send(ANN, first, 500);
  for (const { shelf } of [maker, reader]) assert.match((await buyer(1, { shelf })).text("payin"), new RegExp(`500 TUSD has arrived at pay-in account ${short(first)}`));
  // So it is in a browser that has seen neither: the network lists a week of openings.
  const newcomer = await buyer(1);
  await newcomer.until(() => /500 TUSD has arrived/.test(newcomer.text("payin")));
  assert.match(newcomer.text("payin"), new RegExp(`500 TUSD has arrived at pay-in account ${short(first)}`));
  // Later than that, the browser remembers it.
  net.close(8 * 17_280);
  for (const [shelf, finds] of [[newcomer.shelf, true], [own, true], [new Map(), false]]) {
    const later = await buyer(1, { shelf });
    await later.pass(20_000);
    assert.equal(new RegExp(`500 TUSD has arrived at pay-in account ${short(first)}`).test(later.text("payin")), finds);
  }
  net.failing = (method) => method === "getEvents";
  const stranger = await buyer(1);
  await stranger.pass(60_000);
  assert.doesNotMatch(stranger.text("payin"), /has arrived/);
  // Without that, whoever paid it knows the address, which is all it takes.
  await stranger.unfold("look-up");
  await stranger.fill(stranger.document.querySelectorAll("input").find((i) => i.getAttribute("placeholder") === "G…"), first);
  await stranger.press("Look for it");
  const found = await open("pay.html", { net, query: new URL(stranger.went[0]).search });
  net.failing = () => false;
  await found.press("Pass it on and collect");
  assert.deepEqual([net.held(first), box.books.applied], [0n, units(500)]);

  // Money in an account that passes it on to another invoice, or passes on another currency, has not arrived for this one.
  net.payIn(G(72), address(1));
  net.payIn(G(73), address(2), { token: C(99) });
  for (const [who, number] of [[G(72), 2], [G(73), 2]]) {
    send(ANN, who, 60);
    const page = await buyer(number, { link: `&payin=${who}` });
    assert.match(page.text("payin"), /The pay-in address in this link did not pass its checks\. Do not pay it\./);
    assert.doesNotMatch(page.text(), /has arrived/);
  }
});

test("a pay-in address that could not be checked is not called a bad one, and is offered once it was", async () => {
  const { net, box, address, buyer } = await shop({ issuer: null });
  const maker = await buyer(1);
  await maker.press("Make a pay-in address");
  const [, account] = /ordinary payment(G[A-Z2-7]{55})/.exec(maker.text("payin"));
  const calls = (contract) => (method, tx) => method === "simulateTransaction" && JSON.stringify(plain(tx.operations[0].func)).includes(contract);
  const unchecked = [(method, url) => method === "history" && url.includes(account), /This invoice has a pay-in address, and one check on it could not be made just now.*uncheckedIt was locked by the transaction that created it.*Not checked: the history server could not be read/];
  for (const [failing, said, link = ""] of [
    unchecked, [...unchecked, `&payin=${account}`],
    [calls(net.gateway), /This invoice's pay-in address could not be read just now \(The testnet server is not answering just now. Try again in a moment.\). The invoice can still be paid at its own address./],
    // The gateway names it, and what it is cannot be read. That is no reason to have another one made.
    [(method, ...keys) => method === "getLedgerEntries" && keys.some((key) => JSON.stringify(plain(key)).includes(account)), /This invoice's pay-in address could not be read just now \(The testnet server is not answering just now\. Try again in a moment\.\)[^]*This page goes on trying\.$/],
  ]) {
    net.failing = failing;
    const page = await buyer(1, { link });
    await page.until(() => said.test(page.text("payin")));
    assert.doesNotMatch(page.text("payin"), /did not pass|Do not pay it/);
    assert.ok(!page.text().includes(account) && page.text().includes(address(1)));
    if (failing === unchecked[0]) {
      // It is tried again, and nothing is drawn anew while that comes to the same, which it does but for the minute by which to pay. Whoever is sent the link meanwhile is still told of the address.
      const same = [];
      for (let i = 0; i < 3; i++) {
        const text = page.text("payin"), still = page.find("Make another");
        await page.pass(20_000);
        if (page.text("payin") === text) same.push(page.find("Make another") === still);
      }
      assert.ok(same.length >= 2 && !same.includes(false), String(same));
      await page.press("Copy link to this invoice");
      assert.equal(new URL(page.copied[0]).searchParams.get("payin"), link ? account : null);
      // One try that takes its time is the only one.
      let trying = 0;
      net.holding = (method) => (method === "history" && ++trying ? new Promise(() => {}) : undefined);
      net.failing = () => false;
      const slow = await buyer(1, { link });
      const begun = trying;
      await slow.pass(60_000);
      assert.ok(begun > 0 && trying === begun, `${trying} questions, after ${begun}`);
      net.holding = () => {};
    }
    net.failing = () => false;
    await page.pass(40_000);
    assert.ok(page.text("payin").includes(account));
  }

  // What the gateway names can be anybody's. One that fails is not shown, and another can be made.
  net.payIn(G(71), address(2), { weight: 1 });
  net.close();
  const page = await buyer(2);
  assert.match(page.text("payin"), /The account the gateway names for this invoice did not pass the checks, so it is not shown./);
  const byHand = page.document.querySelectorAll("input").find((i) => i.getAttribute("placeholder") === "G…");
  await page.unfold("look-up");
  await page.fill(byHand, address(2));
  await page.press("Look for it");
  assert.deepEqual([page.went, page.find("Not an account address").disabled], [[], false]);
  await page.pass(2000);
  await page.fill(byHand, ` ${account} `);
  await page.press("Look for it");
  assert.equal(new URL(page.went[0]).searchParams.get("payin"), account);
  // Its creation goes through and its opening is turned away: first when nobody can say how the account stands, then when it still names the opening as what it waits for, and later for good.
  const include = net.include.bind(net), tries = [];
  let turned = 0;
  net.include = (tx) => {
    if (tx.innerTransaction) tries.push(page.now);
    const away = tx.innerTransaction && tries.length < 3;
    net.failing = (method) => away && tries.length === 1 && ["getLedgerEntries", "simulateTransaction"].includes(method);
    return away ? { status: "ERROR", hash: "" } : include(tx);
  };
  await page.press("Make a pay-in address");
  assert.match(page.text("payin"), /5 checks, all passed/);
  assert.equal(tries.length, 3);
  assert.ok(tries[1] - tries[0] >= 3000 && tries[2] - tries[1] >= 3000, "not in the same breath");
  for (const n of [3n, 4n]) net.call(box.address, "create_invoice", n, units(70), G(ANN));
  net.close();
  // One that turns out not to be what was asked for is not shown because it was made here.
  const fourth = await buyer(4), open = net.open;
  net.include = include;
  net.open = (who, ...route) => { const opened = open.call(net, who, ...route); net.fund(who, { amount: units(2), weight: 1 }); return opened; };
  await fourth.press("Make a pay-in address");
  delete net.open;
  assert.match(fourth.text("payin"), /The pay-in address just made did not pass its checks\. Do not pay it\.differsNothing can sign for this account any more/);
  assert.doesNotMatch(fourth.text("payin"), /as an ordinary payment|could not be made just now/);
  const third = await buyer(3);
  net.include = (tx) => (tx.innerTransaction ? { status: "ERROR", hash: "" } : include(tx));
  await third.press("Make a pay-in address");
  assert.match(third.text("payin"), /The account G\w{55} could not be made ready, so it must not be paid. Make another. \(The network turned the transaction away/);
  // Or it gets as far as a ledger and fails there. That is not tried again: what could open it is used up.
  turned = 0;
  net.include = (tx) => {
    if (tx.innerTransaction && ++turned) net.open = (who, token, _to, expires) => Network.prototype.open.call(net, who, token, net.gateway, expires);
    return include(tx);
  };
  await third.press("Make a pay-in address");
  assert.match(third.text("payin"), / could not be made ready, so it must not be paid. Make another. \(The transaction failed/);
  assert.equal(turned, 1);
  delete net.open;
  net.include = include;
  // The first got nowhere, and nobody could be asked about it. The second finds that there is no account.
  net.failing = (method, tx) => method === "getTransaction" || (method === "sendTransaction" && !tx.innerTransaction);
  await third.press("Make a pay-in address");
  await third.pass(340_000);
  assert.match(third.text("payin"), /The account G\w{55} was not created, and nothing was spent on it. Make another. \(The network turned the transaction away/);
  // It went through, and nobody would say so. The gateway knows.
  net.failing = (method) => method === "getTransaction" && net.wrapped.size > opened;
  const opened = net.wrapped.size;
  await third.press("Make a pay-in address");
  net.failing = () => false;
  await third.pass(40_000);
  assert.match(third.text("payin"), /5 checks, all passed/);
});

test("a pay-in address that can be used is found among any number that cannot, and looked for no more often than there is reason to", async () => {
  const { net, address, send, buyer } = await shop(), offered = (page) => /as an ordinary payment(G[A-Z2-7]{55})/.exec(page.text("payin"))?.[1];
  const maker = await buyer(1);
  await maker.press("Make a pay-in address");
  const account = offered(maker);
  // Anybody can have the gateway name others since: here some whose time is nearly up, and some it may not move the money out of. It is asked for the newest first.
  for (let n = 80; n < 94; n++) {
    net.payIn(G(n), address(1), n % 2 ? { life: 17_280 } : { approved: 1n });
    if (n % 2 === 0) send(EVE, G(n), 1);
  }
  net.close();
  const page = await buyer(1);
  await page.until(() => offered(page));
  assert.equal(offered(page), account);
  // Another one that is made later is no reason to look into them all again, or to change what a buyer may have copied.
  let looked = 0;
  net.failing = (method) => { looked += method === "history"; return false; };
  net.payIn(G(95), address(1));
  net.close();
  await page.pass(60_000);
  assert.deepEqual([offered(page), looked], [account, 0]);

  // The only one there is cannot be used. It is read once to see that and once for what it holds, and again when the page next looks whether anything has changed.
  net.payIn(G(96), address(2), { life: 17_280 });
  net.close();
  let read = 0;
  net.failing = (method, ...keys) => { read += method === "getLedgerEntries" && keys.some((key) => JSON.stringify(plain(key)).includes(G(96))); return false; };
  const other = await buyer(2);
  assert.match(other.text("payin"), /The account the gateway names for this invoice did not pass the checks, so it is not shown\. Anyone can put an account there\./);
  assert.equal(read, 2);
  await other.pass(10_000);
  assert.equal(read, 3);
  // Another is made. Whoever has the first in their link is shown that one, also while something about the first cannot be read.
  net.failing = () => false;
  await other.press("Make a pay-in address");
  net.failing = (method, tx) => method === "simulateTransaction" && JSON.stringify(plain(tx.operations[0].func)).includes(G(96));
  const linked = await buyer(2, { link: "&payin=" + G(96) });
  await linked.until(() => offered(linked));
  assert.equal(offered(linked), offered(other));
});

test("an account whose history does not hold is turned down for that, and by the name it goes by", async () => {
  const { net, buyer } = await shop();
  const maker = await buyer(1);
  await maker.press("Make a pay-in address");
  const [, account] = /ordinary payment(G[A-Z2-7]{55})/.exec(maker.text("payin"));
  // It looks as it should by now. But it was there before the transaction that is supposed to have created it.
  const earlier = new S.TransactionBuilder(new S.Account(G(EVE), "1"), { fee: "100", networkPassphrase: S.Networks.TESTNET })
    .addOperation(S.Operation.payment({ destination: account, asset: S.Asset.native(), amount: "1" })).setTimeout(0).build();
  net.results = new Map([["ab".repeat(32), { ledger: 1, tx: earlier, status: "SUCCESS" }], ...net.results]);
  for (const [link, said] of [["", /The account the gateway names for this invoice did not pass the checks, so it is not shown\./], [`&payin=${account}`, /The pay-in address in this link did not pass its checks\. Do not pay it\..*the transaction that created it has operations payment, not/]]) {
    const page = await buyer(1, { link }), text = page.text("payin");
    assert.match(text, said);
    assert.equal([/The account the gateway names/, /in this link did not pass/, /just made/, /could not be made just now/].filter((other) => other.test(text)).length, 1, text);
    assert.ok(!text.includes(account));
  }
});

test("a page that is left open until its pay-in address has run out goes on without it", async () => {
  const { net, address, send, buyer } = await shop({ issuer: null });
  const page = await buyer(1);
  await page.press("Make a pay-in address");
  assert.ok(page.find("Send a test payment as an exchange would"));
  // In its last days, and once the network has forgotten its route.
  for (const [days, left] of [[86, "490"], [5, "480"]]) {
    net.close(days * 17_280);
    send(ANN, address(1), 10);
    await page.pass(20_000);
    assert.match(page.text("payin"), /This pay-in address is near the end of its life, so it is no longer shown\. Do not send to it/);
    assert.throws(() => page.find("Send a test payment as an exchange would"), /there is no button/);
    assert.deepEqual([page.text("payin-line"), page.text("due"), page.warnings.filter((said) => !said.startsWith("pay-in accounts not looked for this time"))], ["", left, []]);
  }
});

test("a pay-in address that is found while a wallet is being asked is shown once that is over", async () => {
  const { net, address, buyer } = await shop(), offered = (page) => /as an ordinary payment(G[A-Z2-7]{55})/.exec(page.text("payin"))?.[1];
  const maker = await buyer(1);
  await maker.press("Make a pay-in address");
  let sign = null;
  const held = [], page = await buyer(1, { shelf: new Map(), wallet: varialOf(BOB, () => new Promise((resolve) => { sign = resolve; })) });
  assert.ok(offered(page));
  net.holding = (method, tx) => (method === "simulateTransaction" && JSON.stringify(plain(tx.operations[0].func)).includes(net.gateway) ? new Promise((resolve) => { held.push(resolve); }) : undefined);
  const early = await buyer(1, { shelf: new Map(), wallet: varialOf(BOB, () => new Promise((resolve) => { sign = resolve; })) });
  assert.equal(early.text("payin"), "", "it has not been found yet");
  await early.press("Connect Varial (Freighter)");
  await early.pass(1000);
  early.find("Pay with Varial").click();
  await early.until(() => sign);
  net.holding = () => {};
  for (const answer of held) answer();
  await early.pass(5000);
  assert.match(early.text("pay"), /Waiting for Varial to sign/);
  assert.deepEqual([...new Set(early.document.querySelectorAll("#pay button").map((b) => b.disabled))], [true]);
  sign(false);
  await early.wait();
  assert.equal(offered(early), offered(maker));
  assert.equal(net.held(address(1)), 0n);
});

test("what is owed back on an invoice is asked about once there can be any", async () => {
  const { net, box, address, send, buyer } = await shop();
  send(BOB, address(2), 310);
  net.call(box.address, "collect", 2n);
  net.close();
  let receipts = 0;
  net.failing = (method, ...keys) => { receipts += method === "getLedgerEntries" && keys.some((key) => /"Receipt"/.test(JSON.stringify(plain(key)))); return false; };
  await (await buyer(1)).pass(30_000);
  assert.equal(receipts, 0);
  assert.match((await buyer(2)).text("pay"), /^10 TUSD to go back/);
  assert.ok(receipts > 0);
});

test("a lockbox in XLM: paid from a wallet and as an exchange would, collected, swept, and paid back from the desk", async () => {
  const { net, box, address, send, buyer, seller } = await shop({ issuer: null });
  const page = await buyer(1);
  assert.doesNotMatch(page.text("terms"), /Issued by/);
  await page.press("Use a test wallet");
  await page.fill("amount", "120");
  await page.press("Pay with Test wallet 3");
  const locked = G(72);
  net.payIn(locked, address(1));
  send(ANN, locked, 400);
  const desk = await seller();
  assert.match(desk.text("tiles"), /^Arrived, not booked520/);
  assert.match(desk.text("invoices"), /400 is in a pay-in account. Collect it before 20\d\d-\d\d-\d\d, or it stays there for good./);
  await desk.press("Collect 520 XLM");
  await desk.press("Refund");
  await desk.press("Send 500 XLM to the treasury");
  assert.equal(desk.text("bar"), "500 XLM is in the treasury.Close");
  assert.deepEqual([box.books.swept, box.books.credits, net.held(locked)], [units(500), 0n, 2n * TUSD]);
  await page.pass(10_000);
  assert.match(page.text("pay"), /^Paid in full/);
  assert.deepEqual([page.warnings, desk.warnings], [[], []]);
});
