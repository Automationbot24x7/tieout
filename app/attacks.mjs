// Four attacks, run for real on testnet.
//
// Three are on what a payer is asked to trust. In each one every address a
// payer can look at runs the published code and holds the right state, and a
// thief can still take the money. One check on the invoice's page is not
// passed, and that is enough for the page to keep the address to itself: the
// links printed on the way open it there. Each run then sends the money anyway
// and lets the thief take it, to show that the check is the only thing in the
// way.
//
// The fourth takes nothing. It costs next to nothing either: somebody sends a
// lockbox dust, over and over, so that calls others have signed already no
// longer fit what they were prepared for.
//
// About two minutes: they run side by side, with new accounts, and no keys
// are needed.
//
//   npm run attacks
import assert from "node:assert/strict";
import * as S from "@stellar/stellar-sdk";
import { toUnits } from "../docs/base.js";
import { createSellerDesk } from "../docs/desk.js";
import { cleared } from "../docs/invoice.js";
import { createPayIn } from "../docs/payin.js";
import { invoiceAddress, invoiceSalt } from "./address.mjs";
import {
  PASSPHRASE, addr, bytes, call, codeOnNetwork, deploy, explorerTx, funded, gatewayOnNetwork, i128, invoiceDesk, ledgerKey, loadWasm, send,
  server, termsOf, u32, u64, walletOf,
} from "./chain.mjs";
import { loadEvidence } from "./evidence.mjs";

const { contracts } = loadEvidence();
const desk = invoiceDesk();
const token = S.Asset.native().contractId(PASSPHRASE);
const TEN = toUnits("10");
const pub = (kp) => kp.publicKey();
/** What the page makes of these checks: whether it would show the address and, if not, which checks stand in the way and how each came out. */
const verdict = (checks) => (cleared(checks) ? "shown" : checks.filter((c) => !cleared([c])).map((c) => `${c.title}: ${c.mark}`).join("; "));

/** An invoice's page, where `npm run serve` puts it. */
const page = (lockbox, invoice, more) => `http://127.0.0.1:4173/pay.html?lockbox=${lockbox}&invoice=${invoice}${more}`;

/** One attack. What it has to say is kept, so that all can run at once and still be read one after the other. */
async function attack(title, run) {
  const lines = [`\n${title}\n`];
  const say = (mark, text, link) => lines.push(`  ${mark.padEnd(7)} ${text}${link ? `\n          ${link}` : ""}`);
  const same = (what, actual, expected, link) => {
    assert.equal(String(actual), String(expected), what);
    say("same", what, link);
  };
  const failed = await run({ say, same }).then(() => null, (err) => err);
  return { text: lines.join("\n"), failed };
}

/** Sends 10 XLM to `target` and has `thief` take it, using an approval nobody but the thief knew of. */
async function rob({ say, same }, payer, target, thief, payment) {
  const before = await desk.wallet(pub(thief), { token: { contract: token } });
  const paid = await desk.submit(await walletOf(payer).sign(await payment()));
  say("ok", "ignoring the check, someone pays it 10 XLM", explorerTx(paid.hash));
  const taken = await call(thief, token, "transfer_from", addr(pub(thief)), addr(target), addr(pub(thief)), i128(TEN));
  const after = await desk.wallet(pub(thief), { token: { contract: token } });
  same("the thief takes it: 10 XLM, less a fee", after.balance - before.balance > toUnits("9"), true, explorerTx(taken.hash));
}

console.log("Four attacks, on testnet\n");
const [seller] = await funded(1);
const lockboxCode = await codeOnNetwork(seller, "tieout");
const collectorCode = await codeOnNetwork(seller, "collector");
const lookalikeCode = await codeOnNetwork(seller, "lookalike");
const parties = (checker) => [addr(pub(seller)), addr(pub(seller)), addr(token), addr(pub(seller)), addr(checker), bytes(collectorCode)];
const { address: lockbox } = await deploy(seller, lockboxCode, parties(token));
await call(seller, lockbox, "create_many", S.xdr.ScVal.scvVec([1, 2].map((n) => termsOf(n, TEN, pub(seller)))));
const gateway = await gatewayOnNetwork(seller, contracts);
const expires = (await server.getLatestLedger()).sequence + 100_000;
console.log(`  a real lockbox with two invoices for 10 XLM: ${lockbox}`);

const attacks = [
  attack("1. An ordinary account that was rigged before it was locked", async ({ say, same }) => {
    const [rigged, thief, payer] = await funded(3);
    const payin = createPayIn(S, desk, { gateway, loadWasm });
    const inv = await desk.load(lockbox, 1);
    await call(rigged, token, "approve", addr(pub(rigged)), addr(pub(thief)), i128(toUnits("1000000")), u32(expires));
    await call(rigged, gateway, "open", addr(pub(rigged)), addr(token), addr(inv.address), u32(expires));
    await send(rigged, S.Operation.setOptions({ masterWeight: 0 }), { classic: true });
    say("ok", "an account approves a second spender, opens a route to the invoice, and only then switches its key off");
    const state = await payin.read(pub(rigged), inv);
    same("read from the ledger it is the same as a real pay-in account: no signer, and a route to the invoice",
      `${state.locked} ${state.route.to === inv.address}`, "true true");
    same("one check fails, the one that reads its history",
      verdict(await payin.check(pub(rigged), inv, state)), "It was locked by the transaction that created it, and all it could do afterwards was open this route: differs");
    say("see", "the invoice's page turns it down (npm run serve)", page(lockbox, 1, `&payin=${pub(rigged)}`));
    await rob({ say, same }, payer, pub(rigged), thief, () => payin.ordinaryPayment(pub(payer), pub(rigged), inv, TEN));
  }),

  attack("2. A gateway that was something else when the account signed", async ({ say, same }) => {
    const [crook, thief, payer] = await funded(3);
    const fake = (await deploy(crook, lookalikeCode)).address;
    await call(crook, fake, "rig", addr(pub(thief)));
    const payin = createPayIn(S, desk, { gateway: fake, loadWasm });
    const inv = await desk.load(lockbox, 2);
    // The page's own code will not make this account: it checks what it is about to send.
    const refusal = await payin.plan(pub(crook), inv).then(() => "sent", (err) => String(err.message));
    same("asked to make a pay-in account through it, the page's code refuses before sending anything",
      /not the one a payer would accept/.test(refusal), true);
    // So the crook builds it without that check.
    const forged = await payin.draft(pub(crook), inv);
    const sign = walletOf(crook).sign;
    await desk.submit(await sign(forged.lock));
    const inner = S.TransactionBuilder.fromXDR(forged.open, PASSPHRASE);
    await desk.submit(await sign(S.TransactionBuilder.buildFeeBumpTransaction(pub(crook), "1000", inner, PASSPHRASE).toXDR()));
    await call(crook, fake, "turn_into", bytes(await codeOnNetwork(crook, "gateway")));
    say("ok", "a look-alike opens the account's route, approves a thief in the same call, then replaces its code with the gateway's");
    const state = await payin.read(forged.account, inv);
    same("its address now runs the published gateway, and the account is locked with a route to the invoice",
      `${await desk.codeAt(fake) === await desk.codeAt(gateway)} ${state.locked} ${state.route.to === inv.address}`, "true true true");
    same("one check fails, the one that reads what the account's one transaction authorised",
      verdict(await payin.check(forged.account, inv, state)), "It was locked by the transaction that created it, and all it could do afterwards was open this route: differs");
    say("see", "the invoice's page turns it down (npm run serve)", page(lockbox, 2, `&payin=${forged.account}`));
    await rob({ say, same }, payer, forged.account, thief, () => payin.ordinaryPayment(pub(payer), forged.account, inv, TEN));
  }),

  attack("3. A lockbox that was something else when it was created", async ({ say, same }) => {
    const [crook, thief, payer] = await funded(3);
    // The seller it names is one account and the one that creates it another, so nobody comes across its creation among the seller's transactions.
    const owner = [addr(pub(crook)), addr(pub(crook)), addr(token), addr(pub(crook)), addr(pub(thief)), bytes(collectorCode)];
    // A real lockbox, made only to copy what a new one keeps in its storage.
    const real = (await deploy(crook, lockboxCode, owner)).address;
    const [entry] = (await server.getLedgerEntries(ledgerKey.instance(real))).entries;
    const { address: fake, hash: created } = await deploy(thief, lookalikeCode);
    for (const { key, val } of entry.val.value.val.instance.storage) await call(crook, fake, "put", key, val);
    const wanted = { invoice: 1, amount: TEN, customer: pub(payer) };
    const planted = (await call(crook, fake, "plant", bytes(invoiceSalt(wanted)), bytes(lookalikeCode))).value;
    await call(crook, planted, "betray", addr(token), addr(pub(thief)), u32(expires));
    await call(crook, planted, "put", S.xdr.ScVal.scvVec([S.xdr.ScVal.scvSymbol("Owner")]), addr(fake));
    await call(crook, planted, "turn_into", bytes(collectorCode));
    await call(crook, fake, "turn_into", bytes(lockboxCode));
    say("ok", "a look-alike puts a contract at invoice 1's address, which approves a thief and turns into the published collector");
    say("ok", "then it turns into the published lockbox, and its owner records invoice 1");
    await call(crook, fake, "create_invoice", u64(1), i128(TEN), addr(pub(payer)));
    const inv = await desk.load(fake, 1);
    same("the invoice's address is the one its terms imply", `${inv.address === planted} ${inv.address === invoiceAddress(PASSPHRASE, fake, wanted)}`, "true true");
    same("the lockbox and the collector at that address both run the published code",
      `${await desk.codeAt(fake) === lockboxCode.toString("hex")} ${inv.deployedCode === collectorCode.toString("hex")}`, "true true");
    const birth = "It was created with that code, so it has never run any other";
    same("from the seller's transactions nobody can tell how it was created, so one check cannot be made, and that is enough to keep the address back",
      verdict(await desk.check(inv)), `${birth}: unchecked`);
    same("a link that names the transaction makes the check possible, and it fails", verdict(await desk.check(inv, { made: created })), `${birth}: differs`);
    say("see", "with that link the invoice's page says not to pay it (npm run serve)", page(fake, 1, `&made=${created}`));
    await rob({ say, same }, payer, inv.address, thief, () => desk.payment(pub(payer), inv, TEN));
    same("and the invoice is still unpaid", (await desk.load(fake, 1)).state, "Open");
  }),

  attack("4. Dust, sent to make calls fail that others have signed", async ({ say, same }) => {
    const [owner, stranger] = await funded(2), customers = Array.from({ length: 50 }, () => S.Keypair.random()), ONE = toUnits("1");
    // The hardest moment for it: the journal has 45 entries, and the call that posts the 50th has to put a whole page away as well.
    await send(owner, customers.map((kp) => S.Operation.createAccount({ destination: pub(kp), startingBalance: "20" })), { classic: true });
    const { address: shop } = await deploy(owner, lockboxCode, [addr(pub(owner)), addr(pub(owner)), addr(token), addr(pub(owner)), addr(pub(stranger)), bytes(collectorCode)]);
    for (const from of [0, 20, 40]) await call(owner, shop, "create_many", S.xdr.ScVal.scvVec(customers.slice(from, from + 20).map((kp, i) => termsOf(from + i + 1, ONE, pub(kp)))));
    const box = createSellerDesk(S, desk).follow(shop), { invoices: unpaid } = await box.read();
    await Promise.all(customers.map((kp, i) => call(kp, token, "transfer", addr(pub(kp)), addr(unpaid[i].address), i128(ONE))));
    for (const from of [5, 15, 25, 35, 45]) await call(stranger, shop, "collect_many", S.xdr.ScVal.scvVec(unpaid.slice(from, from + 10).map((inv) => u64(inv.number))));
    say("ok", "fifty customers pay an invoice each, and 45 of the payments are collected: 45 entries in the journal, five short of a page");

    // Six calls, all prepared for the lockbox as it is at this moment.
    const signed = await Promise.all([
      ...customers.slice(0, 5).map((kp, i) => desk.load(shop, i + 1).then((inv) => desk.collection(pub(kp), inv)).then(walletOf(kp).sign)),
      box.close(pub(owner), 1).then(walletOf(owner).sign),
    ]);
    say("ok", "the other five customers sign the collection of theirs, and the seller signs the close of the period");
    const dust = () => call(stranger, token, "transfer", addr(pub(stranger)), addr(shop), i128(1));
    await dust();
    const booked = await call(stranger, shop, "park"), last = await dust();
    say("ok", "before any of that is sent, a stranger sends the lockbox a speck of dust and has it booked", explorerTx(booked.hash));
    say("ok", "and another one, which whoever comes next has to book", explorerTx(last.hash));
    const sent = await Promise.all(signed.map((xdr) => desk.submit(xdr)));
    same("all six go through", new Set(sent.map((r) => r.hash)).size, 6, explorerTx(sent[5].hash));
    const { books, ties, journal, invoices } = await box.read();
    same("fifty invoices paid, fifty receipts, one period closed, and a journal of 52 entries that gives the contract's hash",
      `${invoices.filter((i) => i.state === "Paid").length} ${books.receipts} ${books.period - 1} ${journal.entries.length} ${journal.same} ${ties}`, "50 50 1 52 true true");
  }),
];
for (const over of attacks) {
  const { text, failed } = await over;
  console.log(text);
  if (failed) throw failed;
}

console.log("\nThree turned down, each by one check, and one that comes to nothing. All as expected.");
