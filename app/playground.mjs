// Runs the page's playground (docs/playground.js) from Node against testnet,
// with assertions. About a minute, no keys needed: every account is new.
//
//   npm run playground
//   npm run playground -- --batch    also: ten invoices collected in one transaction
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as S from "@stellar/stellar-sdk";
import { createPlayground, fromUnits, toUnits } from "../docs/playground.js";
import { createInvoiceDesk } from "../docs/invoice.js";
import { createPayIn } from "../docs/payin.js";
import { invoiceAddress } from "./address.mjs";
import { loadEvidence } from "./evidence.mjs";
import { addr, call, deploy, explorerContract, explorerTx, i128, send, u32, upload as uploadCode } from "./chain.mjs";

const { contracts } = loadEvidence();
const upload = process.argv.includes("--upload");
const batch = process.argv.includes("--batch");
const say = (mark, text, link) => console.log(`  ${mark.padEnd(7)} ${text}${link ? `\n          ${link}` : ""}`);

const p = createPlayground(S, {
  code: { lockbox: contracts.lockbox_code, collector: contracts.collector_code },
  loadWasm: async (name) => readFileSync(new URL(`../docs/wasm/${name}.wasm`, import.meta.url)),
  forceUpload: upload,
  rpcUrl: process.env.TIEOUT_RPC,
  onEvent: (e) => {
    if (e.type === "done") say("ok", e.what, e.hash && explorerTx(e.hash));
    if (e.type === "refused") say("no", `${e.what}: ${e.error}`);
  },
});
const same = (title, actual, expected) => {
  assert.equal(String(actual), String(expected), title);
  say("same", title);
};

console.log("TieOut playground: a lockbox of your own on testnet, holding test XLM\n");
const { lockbox } = await p.start();
say("", `lockbox ${lockbox}`, explorerContract(lockbox));

// An invoice for 25, paid with 30: 25 applied, 5 credit.
const inv = await p.invoice(toUnits("25"));
same("the address worked out by the page equals the one the contract returned", inv.derived, inv.address);
same("and equals the offline derivation in app/address.mjs", inv.address,
  invoiceAddress(S.Networks.TESTNET, lockbox, { invoice: 1, amount: inv.amount, customer: p.accounts().buyer }));

const paid = await p.pay(1, toUnits("30"));
same("nothing was deployed at the address when the buyer paid", paid.emptyBefore, true);
let s = await p.state();
same("30 XLM waits at the address and the lockbox holds nothing", `${fromUnits(s.invoices[0].waiting)} ${fromUnits(s.balance)}`, "30 0");

const collected = await p.collect(1);
same("the passer-by's call collected 30 XLM", fromUnits(collected.collected), "30");
s = await p.state();
same("invoice 1 is Paid, with a collector now at its address", `${s.invoices[0].status} ${s.invoices[0].deployed}`, "Paid true");
same("25 applied, 5 credit", `${fromUnits(s.books.applied)} ${fromUnits(s.books.credits)}`, "25 5");

const credit = await p.creditOn(1);
same("the credit is refundable to the buyer only", credit.refund_to, p.accounts().buyer);
same("the seller cannot take it", await p.refundToSeller(credit), "WrongRecipient");
await p.refund(credit);

const stray = await p.missend(toUnits("3"));
same("money sent to the lockbox itself is parked, not applied", fromUnits(stray.parked), "3");

const before = s.treasury;
const swept = await p.sweep();
same("the sweep moved exactly the applied 25 XLM", fromUnits(swept.swept), "25");
s = await p.state();
same("the treasury received 25 XLM", fromUnits(s.treasury - before), "25");
same("the lockbox holds only the parked 3 XLM, and its books equal its balance",
  `${fromUnits(s.balance)} ${fromUnits(s.books.parked)} ${s.tiesOut}`, "3 3 true");

// The invoice page (docs/pay.html): a buyer who was only sent a link checks
// the invoice, then pays it from a wallet the lockbox has never heard of.
console.log("\nAn invoice paid from its own page, by a wallet with no role\n");
{
  const desk = createInvoiceDesk(S, {
    rpcUrl: process.env.TIEOUT_RPC,
    loadWasm: async (name) => readFileSync(new URL(`../docs/wasm/${name}.wasm`, import.meta.url)),
  });
  const issued = await p.invoice(toUnits("40"));
  let seen = await desk.load(lockbox, issued.number);
  same("the page reads the invoice as Open, 40 XLM due", `${seen.state} ${fromUnits(seen.due)} ${seen.token.symbol}`, "Open 40 XLM");
  const checks = await desk.check(seen);
  const made = checks.filter((c) => c.pass !== null);
  same(`all ${made.length} of the page's checks pass: address, lockbox code, collector code, token`, made.length === 4 && made.every((c) => c.pass === true), true);

  const wallet = await desk.throwaway();
  const part = await desk.submit(await wallet.sign(await desk.payment(wallet.address, seen, toUnits("15"))));
  say("ok", "a wallet with no role sends 15 XLM to the invoice's address", explorerTx(part.hash));
  seen = await desk.load(lockbox, issued.number);
  same("the page shows it Part paid, with 15 XLM waiting", `${seen.state} ${fromUnits(seen.waiting)}`, "Part paid 15");

  const rest = await desk.submit(await wallet.sign(await desk.payment(wallet.address, seen, toUnits("30"))));
  say("ok", "and then 30 XLM more, 5 over", explorerTx(rest.hash));
  seen = await desk.load(lockbox, issued.number);
  same("the page shows it paid and waiting to be collected", seen.state, "Paid, waiting to be collected");

  const booked = await desk.submit(await wallet.sign(await desk.collection(wallet.address, seen)));
  say("ok", "the same wallet collects it: no permission needed", explorerTx(booked.hash));
  seen = await desk.load(lockbox, issued.number);
  same("the page shows it Paid, 40 XLM booked, nothing waiting", `${seen.state} ${fromUnits(seen.paid)} ${fromUnits(seen.waiting)}`, "Paid 40 0");
  const credit = await p.creditOn(issued.number);
  same("the 5 XLM over is a credit for the buyer the invoice names, not for the wallet that paid",
    `${fromUnits(credit.credit)} ${credit.refund_to === p.accounts().buyer}`, "5 true");
  s = await p.state();
  same("the books still equal the balance", s.tiesOut, true);
}

// A payer who can only send an ordinary payment: an exchange, or a wallet
// that cannot name a contract address. docs/pay.html offers this as well.
console.log("\nAn invoice paid by an ordinary payment, the kind an exchange sends\n");
{
  const loadWasm = async (name) => readFileSync(new URL(`../wasm/${name}.wasm`, import.meta.url));
  const desk = createInvoiceDesk(S, { rpcUrl: process.env.TIEOUT_RPC, loadWasm });
  // The recorded gateway if it is still on testnet, otherwise a new one.
  let gateway = contracts.gateway;
  if (upload || !gateway || (await desk.codeAt(gateway).catch(() => null)) !== contracts.gateway_code) {
    const deployer = S.Keypair.random();
    await desk.fund(deployer.publicKey());
    gateway = (await deploy(deployer, await uploadCode(deployer, "gateway"))).address;
    say("ok", `a new gateway is deployed: ${gateway}`);
  }
  const payin = createPayIn(S, desk, { gateway, loadWasm });

  const issued = await p.invoice(toUnits("60"));
  let seen = await desk.load(lockbox, issued.number);
  const maker = await desk.throwaway();
  const made = await payin.create(maker, seen);
  say("ok", "a wallet with no role creates an ordinary account and switches its key off, in one transaction", explorerTx(made.lock.hash));
  say("ok", "the account's route to the invoice's address is opened by the one transaction it authorised in advance", explorerTx(made.open.hash));
  same("the gateway names that account for the invoice's address", await payin.find(seen), made.account);
  let checks = await payin.check(made.account, seen);
  same("all five checks on it pass: no signer, one route, published gateway code, clean history, time left",
    checks.length === 5 && checks.every((c) => c.pass === true), true);
  let refusal = "";
  await payin.forward(maker.address, made.account).catch((err) => (refusal = String(err.message)));
  same("with nothing in it, the gateway refuses to forward", /Error\(Contract, #4\)/.test(refusal), true);

  const exchange = await desk.throwaway();
  const sent = await desk.submit(await exchange.sign(await payin.ordinaryPayment(exchange.address, made.account, seen, toUnits("60"))));
  say("ok", "a third wallet sends 60 XLM as one classic payment: no contract is called", explorerTx(sent.hash));
  let account = await payin.read(made.account, seen);
  seen = await desk.load(lockbox, issued.number);
  same("60 XLM waits in the account and the invoice has seen nothing", `${fromUnits(account.held)} ${fromUnits(seen.waiting)} ${seen.state}`, "60 0 Open");

  const moved = await desk.submit(await exchange.sign(await payin.forward(exchange.address, made.account)));
  say("ok", "anyone forwards: the gateway moves it to the invoice's address", explorerTx(moved.hash));
  seen = await desk.load(lockbox, issued.number);
  same("the invoice page shows it paid and waiting to be collected", `${fromUnits(moved.value)} ${seen.state}`, "60 Paid, waiting to be collected");
  await p.collect(issued.number);
  seen = await desk.load(lockbox, issued.number);
  account = await payin.read(made.account, seen);
  same("collected: the invoice is Paid, the account is empty and still has no signer",
    `${seen.state} ${fromUnits(seen.paid)} ${fromUnits(account.held)} ${account.locked}`, "Paid 60 0 true");
  s = await p.state();
  same("the books still equal the balance", s.tiesOut, true);

  // The check that needs history is there for this case: an account that
  // looks exactly like a pay-in account now, but approved a second spender
  // before it was locked.
  console.log("\nA look-alike that was rigged before it was locked\n");
  const target = await p.invoice(toUnits("10"));
  const wanted = await desk.load(lockbox, target.number);
  const [rigged, thief] = [S.Keypair.random(), S.Keypair.random()];
  await Promise.all([desk.fund(rigged.publicKey()), desk.fund(thief.publicKey())]);
  const expires = (await desk.server.getLatestLedger()).sequence + 100_000;
  await call(rigged, p.token, "approve", addr(rigged.publicKey()), addr(thief.publicKey()), i128(toUnits("1000000")), u32(expires));
  await call(rigged, gateway, "open", addr(rigged.publicKey()), addr(p.token), addr(wanted.address), u32(expires));
  await send(rigged, S.Operation.setOptions({ masterWeight: 0 }), { classic: true });
  say("ok", "an account approves a second spender, opens a route to the invoice, and only then switches its key off");
  const look = await payin.read(rigged.publicKey(), wanted);
  same("read from the ledger it is the same as a real one: no signer, and a route to the invoice",
    `${look.locked} ${look.route.to === wanted.address}`, "true true");
  checks = await payin.check(rigged.publicKey(), wanted, look);
  same("one check fails, the one that reads its history, so the page never shows it as a pay-in address",
    checks.filter((c) => c.pass !== true).map((c) => c.title.slice(0, 13)).join(), "It was locked");
  const before = await desk.wallet(thief.publicKey(), wanted);
  await desk.submit(await exchange.sign(await payin.ordinaryPayment(exchange.address, rigged.publicKey(), wanted, toUnits("10"))));
  await call(thief, p.token, "transfer_from", addr(thief.publicKey()), addr(rigged.publicKey()), addr(thief.publicKey()), i128(toUnits("10")));
  const after = await desk.wallet(thief.publicKey(), wanted);
  same("and this is what the check prevents: money sent to it was taken by the second spender (10 XLM, less its fee)",
    after.balance - before.balance > toUnits("9"), true);

  // The other way to rig one, found by the fifth review. "The gateway runs
  // the published code" is true of today. contracts/lookalike answers `open`
  // as the gateway does, approves a thief in the same call, and afterwards
  // replaces its own code with the gateway's. The account is then locked by
  // the transaction that created it, its route and its gateway's code are
  // all in order, and a thief holds an approval. What gives it away is what
  // the account's one transaction authorised.
  console.log("\nA look-alike gateway that swapped its code for the published one\n");
  const victim = await desk.load(lockbox, (await p.invoice(toUnits("10"))).number);
  const [crook, pocket] = [S.Keypair.random(), S.Keypair.random()];
  await Promise.all([desk.fund(crook.publicKey()), desk.fund(pocket.publicKey())]);
  const fake = (await deploy(crook, await uploadCode(crook, "lookalike"))).address;
  await call(crook, fake, "rig", addr(pocket.publicKey()));
  const viaFake = createPayIn(S, desk, { gateway: fake, loadWasm });
  const crookWallet = { address: crook.publicKey(), sign: async (xdr) => { const t = S.TransactionBuilder.fromXDR(xdr, desk.passphrase); t.sign(crook); return t.toXDR(); } };
  // The page's own code will not make this account: it checks what it is about to send.
  const turnedAway = await viaFake.plan(crook.publicKey(), victim).then(() => "sent", (err) => String(err.message));
  same("asked to make a pay-in account through it, the page's code refuses before sending anything",
    /not the one a payer would accept/.test(turnedAway), true);
  // So the crook builds it without that check.
  const forged = await viaFake.draft(crook.publicKey(), victim);
  await desk.submit(await crookWallet.sign(forged.lock));
  const openTx = S.TransactionBuilder.fromXDR(forged.open, desk.passphrase);
  await desk.submit(await crookWallet.sign(S.TransactionBuilder.buildFeeBumpTransaction(crook.publicKey(), "1000", openTx, desk.passphrase).toXDR()));
  await call(crook, fake, "turn_into", S.nativeToScVal(Buffer.from(await desk.codeAt(gateway), "hex"), { type: "bytes" }));
  say("ok", "a look-alike opens an account's route, approves a thief in the same call, then replaces its own code with the gateway's");
  const seenFake = await viaFake.read(forged.account, victim);
  checks = await viaFake.check(forged.account, victim, seenFake);
  same("its address now runs the published gateway, and the account is locked with a route to the invoice",
    `${await desk.codeAt(fake) === await desk.codeAt(gateway)} ${seenFake.locked} ${seenFake.route.to === victim.address}`, "true true true");
  same("one check fails, the one that reads what the account's one transaction authorised",
    checks.filter((c) => c.pass !== true).map((c) => c.title.slice(0, 13)).join(), "It was locked");
  const pocketBefore = await desk.wallet(pocket.publicKey(), victim);
  await desk.submit(await exchange.sign(await viaFake.ordinaryPayment(exchange.address, forged.account, victim, toUnits("10"))));
  await call(pocket, p.token, "transfer_from", addr(pocket.publicKey()), addr(forged.account), addr(pocket.publicKey()), i128(toUnits("10")));
  const pocketAfter = await desk.wallet(pocket.publicKey(), victim);
  same("and without that check the money would be gone: the thief took what was sent to it (10 XLM, less its fee)",
    pocketAfter.balance - pocketBefore.balance > toUnits("9"), true);
}

if (batch) {
  // The most `collect_many` accepts: ten invoice addresses, none of them
  // collected before, so ten collectors are deployed in one transaction.
  console.log("\nTen invoices, each paid by a transfer, collected in one transaction\n");
  const numbers = [];
  for (let i = 0; i < 10; i++) {
    const next = await p.invoice(toUnits("1"));
    await p.pay(next.number, toUnits("1"));
    numbers.push(next.number);
  }
  const many = await p.collectMany(numbers);
  same("one transaction collected all ten", fromUnits(many.collected), "10");
  s = await p.state();
  same("all ten are Paid, each with a collector at its address",
    s.invoices.slice(5).every((i) => i.status === "Paid" && i.deployed), true);
  same("the books still equal the balance", s.tiesOut, true);
}

console.log("\nAll as expected.");
