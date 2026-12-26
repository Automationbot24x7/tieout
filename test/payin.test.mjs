// Offline: what a payer's checks of a pay-in account make of forged ones,
// and such accounts made, read and paid on a network in memory (model.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as S from "@stellar/stellar-sdk";
import { createHistory } from "../docs/history.js";
import { ledgerKeys, plain } from "../docs/ledger.js";
import { createPayIn, decimal, onlySignerAfterCreation, opensThisRoute, replaceKey } from "../docs/payin.js";
import { UNIT } from "../docs/base.js";
import { C, G, Network, loadWasm } from "./model.mjs";

const PASSPHRASE = S.Networks.TESTNET;
const key = () => S.Keypair.random().publicKey();
const [funder, account, issuer] = [key(), key(), key()];
const gateway = S.StrKey.encodeContract(Buffer.alloc(32, 7));
const invoiceAddress = S.StrKey.encodeContract(Buffer.alloc(32, 9));
const xlm = S.Asset.native();
const dollar = new S.Asset("TUSD", issuer);
const hash = Buffer.alloc(32, 3);

const tx = (source, ...ops) => {
  const b = new S.TransactionBuilder(new S.Account(source, "5"), { fee: "100", networkPassphrase: PASSPHRASE });
  for (const op of ops) b.addOperation(op);
  return b.setTimeout(0).build();
};
const create = (to = account) => S.Operation.createAccount({ destination: to, startingBalance: "1.5" });
const lock = (extra = {}) => S.Operation.setOptions({
  source: account, masterWeight: 0, lowThreshold: 1, medThreshold: 1, highThreshold: 1, signer: { preAuthTx: hash, weight: 1 }, ...extra,
});

test("an account created and locked in one transaction has one thing it can still authorise", () => {
  assert.equal(onlySignerAfterCreation(S, tx(funder, create(), lock()), account, xlm), hash.toString("hex"));
  const trust = S.Operation.changeTrust({ source: account, asset: dollar });
  assert.equal(onlySignerAfterCreation(S, tx(funder, create(), trust, lock()), account, dollar), hash.toString("hex"));
});

test("anything else in the transaction that created it is turned down, for that reason", () => {
  /** `says` is what it is turned down for. Being caught by some other rule would leave the one meant untested. */
  const bad = (says, title, ops, asset = xlm) => assert.throws(() => onlySignerAfterCreation(S, tx(funder, ...ops), account, asset), says, title);
  const trust = (more = {}) => S.Operation.changeTrust({ source: account, asset: dollar, ...more });
  const another = S.Operation.setOptions({ source: account, signer: { ed25519PublicKey: key(), weight: 1 } });
  const otherOperations = /^Error: the transaction that created it has operations /;
  bad(otherOperations, "created and nothing else: the key still works", [create()]);
  bad(otherOperations, "a second signer, which can add an approval and then take itself out", [create(), another, lock()]);
  bad(otherOperations, "the same in an account for an issued asset", [create(), another, trust(), lock()], dollar);
  bad(otherOperations, "something came after the lock", [create(), lock(), another]);
  bad(otherOperations, "an account for an issued asset that cannot hold it", [create(), lock()], dollar);
  bad(otherOperations, "an XLM account has no business trusting an asset", [create(), trust(), lock()]);
  bad(otherOperations, "the account was there before, and was only paid", [S.Operation.payment({ destination: account, asset: xlm, amount: "2" }), lock()]);
  bad(/own key was left able to sign/, "the key was left with its weight", [create(), lock({ masterWeight: 1 })]);
  bad(/own key was left able to sign/, "the key's weight was not set at all", [create(), S.Operation.setOptions({ source: account, signer: { preAuthTx: hash, weight: 1 } })]);
  bad(/no transaction hash was made its signer/, "nothing was made a signer", [create(), lock({ signer: undefined })]);
  bad(/no transaction hash was made its signer/, "another key was made a signer", [create(), lock({ signer: { ed25519PublicKey: key(), weight: 1 } })]);
  bad(/no transaction hash was made its signer/, "the signer was added with no weight", [create(), lock({ signer: { preAuthTx: hash, weight: 0 } })]);
  bad(/no transaction hash was made its signer/, "or with more than it needs", [create(), lock({ signer: { preAuthTx: hash, weight: 2 } })]);
  bad(/created a different account/, "a different account was created", [create(key()), lock()]);
  bad(/acts for a different account/, "the lock is the funder's, not the account's", [create(), lock({ source: undefined })]);
  bad(/acts for a different account/, "the funder trusts the asset, not the account", [create(), trust({ source: undefined }), lock()], dollar);
  bad(/trusts an asset other than/, "it trusts a different asset", [create(), trust({ asset: new S.Asset("TEUR", issuer) }), lock()], dollar);
  // Harmless to the money, but nothing a lock needs, so not accepted either.
  bad(/limits how much/, "it can hold almost none of the asset", [create(), trust({ limit: "0.0000001" }), lock()], dollar);
  bad(/thresholds other than one/, "it sets a threshold of zero", [create(), lock({ medThreshold: 0 })]);
  bad(/also sets homeDomain/, "it sets a home domain", [create(), lock({ homeDomain: "example.com" })]);
  bad(/also sets setFlags/, "it sets a flag", [create(), lock({ setFlags: S.AuthRequiredFlag })]);
});

// The transaction that opens a route, as the page builds it: the account's
// own call of `open`, authorising that call and the one approval inside it.
const token = xlm.contractId(PASSPHRASE);
const WHOLE = (1n << 127n) - 1n;
const address = (a) => new S.Address(a).toScVal();
const u32 = (n) => S.nativeToScVal(n, { type: "u32" });
const invocation = (contract, name, args, inside = []) => new S.xdr.SorobanAuthorizedInvocation({
  function: S.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new S.xdr.InvokeContractArgs({
    contractAddress: new S.Address(contract).toScAddress(), functionName: name, args,
  })),
  subInvocations: inside,
});
const approval = (spender = gateway, { amount = WHOLE, until = 1000, on = token, inside = [] } = {}) =>
  invocation(on, "approve", [address(account), address(spender), S.nativeToScVal(amount, { type: "i128" }), u32(until)], inside);
const opening = ({ who = account, to = invoiceAddress, on = gateway, name = "open", source = account, until = 1000, args = [address(who), address(token), address(to), u32(until)],
  inside = [approval()], root = invocation(on, name, args, inside), auth, credentials = S.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), by, along = [] } = {}) => {
  const func = S.xdr.HostFunction.hostFunctionTypeInvokeContract(new S.xdr.InvokeContractArgs({
    contractAddress: new S.Address(on).toScAddress(), functionName: name, args,
  }));
  const entry = new S.xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: root });
  return tx(source, S.Operation.invokeHostFunction({ func, auth: auth ?? [entry], ...(by && { source: by }) }), ...along);
};
const route = { gateway, account, token, to: invoiceAddress };

test("the account's own call of open, authorising one approval of the gateway, opens the route", () => {
  assert.equal(opensThisRoute(S, opening(), route), 1000);
  assert.equal(opensThisRoute(S, opening({ by: account }), route), 1000, "naming the account once more changes nothing");
});

test("a call that is not this route's is turned down", () => {
  const bad = (title, t) => assert.equal(opensThisRoute(S, t, route), false, title);
  bad("it routes to the gateway itself", opening({ to: gateway }));
  bad("it opens a route for a different account", opening({ who: funder }));
  bad("it calls a different function", opening({ name: "forward" }));
  bad("it calls a different contract", opening({ on: invoiceAddress }));
  bad("it is not a contract call at all", tx(account, S.Operation.setOptions({ signer: { ed25519PublicKey: key(), weight: 1 } })));
  bad("it is somebody else's transaction", opening({ source: funder }));
  bad("the call in it is somebody else's", opening({ by: funder }));
  bad("something else is done along with it", opening({ along: [S.Operation.setOptions({ signer: { ed25519PublicKey: key(), weight: 1 } })] }));
  const [who, what, where] = [address(account), address(token), address(invoiceAddress)];
  bad("it says more than an opening does", opening({ args: [who, what, where, u32(1000), address(funder)] }));
  bad("it says less", opening({ args: [who, what, where] }));
  bad("it ends at something that is no ledger", opening({ args: [who, what, where, S.nativeToScVal(1000n, { type: "u64" })], inside: [invocation(token, "approve", [who, address(gateway), S.nativeToScVal(WHOLE, { type: "i128" }), S.nativeToScVal(1000n, { type: "u64" })])] }));
  const asAuthorised = invocation(gateway, "open", [who, what, where, u32(1000)], [approval()]);
  bad("it calls something else than it authorises", opening({ on: invoiceAddress, root: asAuthorised }));
  bad("it authorises something else than it calls", opening({ root: invocation(invoiceAddress, "open", [who, what, where, u32(1000)], [approval()]) }));
});

// What a contract address runs today says nothing about what it ran when the
// transaction was applied, so the authorisation is checked as well as the call.
test("a call of open that authorises anything more than one approval of the gateway is turned down", () => {
  const bad = (title, t) => assert.equal(opensThisRoute(S, t, route), false, title);
  const thief = key();
  bad("it also approves a second spender", opening({ inside: [approval(), approval(thief)] }));
  bad("it approves a spender other than the gateway", opening({ inside: [approval(thief)] }));
  bad("it approves nothing", opening({ inside: [] }));
  bad("it carries no authorisation", opening({ auth: [] }));
  bad("it approves the gateway on a different token", opening({ inside: [approval(gateway, { on: invoiceAddress })] }));
  bad("it approves less than everything", opening({ inside: [approval(gateway, { amount: 5n })] }));
  bad("the approval ends at a different ledger from the route", opening({ inside: [approval(gateway, { until: 999 })] }));
  bad("something is authorised inside the approval", opening({ inside: [approval(gateway, { inside: [approval(thief)] })] }));
  const second = new S.xdr.SorobanAuthorizationEntry({
    credentials: S.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: approval(thief),
  });
  const first = new S.xdr.SorobanAuthorizationEntry({
    credentials: S.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: invocation(gateway, "open", [address(account), address(token), address(invoiceAddress), u32(1000)], [approval()]),
  });
  bad("a second authorisation rides along", opening({ auth: [first, second] }));
  const signed = S.xdr.SorobanCredentials.sorobanCredentialsAddress(new S.xdr.SorobanAddressCredentials({
    address: new S.Address(account).toScAddress(), nonce: 1n, signatureExpirationLedger: 2000, signature: S.xdr.ScVal.scvVoid(),
  }));
  bad("the authorisation is a signature, not the transaction's own", opening({ credentials: signed }));
});

// The second check, on a state handed to it: what the gateway holds for the
// account is only as good as what the account can receive and pass on. A
// look-alike that became the published gateway can have written anything.
test("a route that could not pass a payment on in full is turned down, whatever else is in order", async () => {
  const code = Buffer.from("gateway code");
  const published = createHash("sha256").update(code).digest("hex");
  const past = createHistory(S, { passphrase: PASSPHRASE, fetch: async () => { throw new Error("offline"); } });
  const silent = async () => { throw Object.assign(new Error("offline"), { silent: true }); };
  const payin = createPayIn(S, { server: { getLatestLedger: silent, getLedgerEntries: silent }, passphrase: PASSPHRASE, past, view: async () => null, codeAt: async () => published },
    { gateway, loadWasm: async () => code });
  const second = async (inv, state) => (await payin.check(account, inv, state))[1];
  const soon = new Date(Date.now() + 86_400_000);
  const inXlm = { address: invoiceAddress, token: { contract: token, symbol: "XLM", builtIn: true } };
  const state = (changes = {}, route = {}) => ({
    account, exists: true, locked: true, native: true, allowance: 1n, balance: 15_000_000n, reserve: 10_000_000n, trust: null, landing: true,
    held: 0n, ledgersLeft: 1000, until: soon, payBy: soon, usable: true,
    route: { token, to: invoiceAddress, floor: 15_000_000n, expires: 1000, ...route }, ...changes,
  });
  assert.equal((await second(inXlm, state())).pass, true);
  assert.equal((await second(inXlm, state({}, { floor: 10_000_000n }))).pass, true, "it holds back exactly what the account must keep");
  const bad = async (title, st, inv = inXlm) => assert.equal((await second(inv, st)).pass, false, title);
  await bad("no route", state({ route: null }));
  await bad("a route to somewhere else", state({}, { to: gateway }));
  await bad("a route for another token", state({}, { token: gateway }));
  await bad("it holds back more than the account has", state({}, { floor: 15_000_001n }));
  await bad("it holds back less than the account must keep", state({}, { floor: 9_999_999n }));
  await bad("it holds back less than nothing", state({ reserve: 0n }, { floor: -1n }));

  const usd = dollar.contractId(PASSPHRASE);
  const inUsd = { address: invoiceAddress, token: { contract: usd, symbol: "TUSD", issuer, builtIn: true } };
  const held = (changes = {}, route = {}) => state({ native: false, balance: 0n, reserve: 0n, trust: { authorized: true, unlimited: true }, ...changes },
    { token: usd, floor: 0n, ...route });
  assert.equal((await second(inUsd, held())).pass, true);
  await bad("an issued asset, held back by less than nothing", held({}, { floor: -1n }), inUsd);
  await bad("the account cannot hold the asset", held({ trust: null }), inUsd);
  await bad("the issuer has not authorised the account", held({ trust: { authorized: false, unlimited: true } }), inUsd);
  await bad("the account limits what it can hold", held({ trust: { authorized: true, unlimited: false } }), inUsd);
  await bad("the issuer has not authorised the invoice's address", held({ landing: false }), inUsd);

  // And the history check, when the history server cannot be asked, is not a pass.
  const all = await payin.check(account, inXlm, state());
  assert.deepEqual(all.map((c) => c.pass), [true, true, true, null, true]);
});

// The whole history check, against a history server made up here: the last
// check of a pay-in account that is in order, and of three that are not.
test("the history of a pay-in account is read back from its first transaction", async () => {
  const code = Buffer.from("gateway code");
  const soon = new Date(Date.now() + 86_400_000);
  const inv = { address: invoiceAddress, token: { contract: token, symbol: "XLM", builtIn: true } };
  const state = {
    account, exists: true, locked: true, native: true, allowance: 1n, balance: 15_000_000n, reserve: 10_000_000n, trust: null, landing: true,
    held: 0n, ledgersLeft: 1000, until: soon, payBy: soon, usable: true, route: { token, to: invoiceAddress, floor: 15_000_000n, expires: 1000 },
  };
  const fourth = async ({ opened = opening(), named = opened, elder = 2, successful = true, first = {}, sponsored = false, silent = null, stands = {} } = {}) => {
    const created = tx(funder, create(), lock({ signer: { preAuthTx: named.hash(), weight: 1 } }));
    const sent = sponsored ? S.TransactionBuilder.buildFeeBumpTransaction(funder, "1000", created, PASSPHRASE) : created;
    const answers = {
      "/": { history_elder_ledger: elder },
      [`/accounts/${account}/transactions?order=asc&limit=1`]: { _embedded: { records: first && [{ envelope_xdr: sent.toXDR(), successful: true, ...first }] } },
      [`/transactions/${Buffer.from(named.hash()).toString("hex")}`]: { envelope_xdr: opened.toXDR(), successful },
    };
    const fetch = async (url) => ({ ok: true, json: async () => answers[url.replace("https://history.test", "")] });
    const past = createHistory(S, { passphrase: PASSPHRASE, horizonUrl: "https://history.test", fetch });
    const server = {
      getLatestLedger: async () => { if (silent) throw silent; return { sequence: 5_000_000 }; },
      getLedgerEntries: async (key) => ({ entries: [{ key, val: { config_setting: { state_archival: { max_entry_ttl: 3_110_400 } } } }] }),
    };
    const payin = createPayIn(S, { server, passphrase: PASSPHRASE, past, view: async () => null, codeAt: async () => createHash("sha256").update(code).digest("hex") },
      { gateway, loadWasm: async () => code });
    const checks = await payin.check(account, inv, { ...state, ...stands });
    for (const c of checks) assert.doesNotMatch(`${c.title} ${c.detail}`, /undefined|\[object/);
    return { ...checks[3], created: Buffer.from(created.hash()).toString("hex") };
  };
  const good = await fourth();
  assert.equal(good.pass, true);
  assert.match(good.detail, /read from history\.test and checked here/);
  const bad = async (title, how, says) => {
    const c = await fourth(how);
    assert.equal(c.pass, false, title);
    assert.match(c.detail, says, title);
  };
  await bad("its approval ends before its route", { opened: opening({ until: 900, inside: [approval(gateway, { until: 900 })] }) }, /until ledger 900, but its route says 1000/);
  await bad("the transaction that opened the route failed", { successful: false }, /failed/);
  await bad("its first transaction is not what created it", { first: { successful: false } }, /not the one that created it/);
  await bad("the one transaction it could authorise did something else too", { opened: opening({ inside: [approval(), approval(key())] }) }, /does something other than open this route, or authorises more than that/);
  const paidFor = await fourth({ sponsored: true });
  assert.equal(paidFor.pass, true, "somebody else may have paid the fee for creating it");
  assert.match(paidFor.detail, new RegExp(`^created in ${paidFor.created}, opened in `));
  assert.equal((await fourth({ stands: { route: null } })).pass, true, "what it did does not change when its route has ended");
  // What nobody could say is not a pass, and is not called a failure either.
  const unsaid = async (title, how, says) => {
    const c = await fourth(how);
    assert.deepEqual([c.pass, c.mark], [null, "unchecked"], title);
    assert.match(c.detail, says, title);
  };
  // An approval given in an earlier life of the account can be as old as the network lets one get.
  assert.equal((await fourth({ elder: 5_000_000 - 3_110_400 })).pass, true);
  await unsaid("records that start too late could be hiding an earlier life of the account", { elder: 5_000_000 - 3_110_400 + 1 }, /too late to rule out an earlier life/);
  await unsaid("a different transaction from the one asked for", { named: opening({ until: 900 }) }, /different transaction/);
  await unsaid("the fee somebody paid around it, for the transaction itself", { named: S.TransactionBuilder.buildFeeBumpTransaction(funder, "1000", opening(), PASSPHRASE), opened: S.TransactionBuilder.buildFeeBumpTransaction(funder, "1000", opening(), PASSPHRASE) }, /different transaction/);
  await unsaid("a server that has not heard of the account", { first: null }, /knows no transaction for this account/);
  for (const silent of [Object.assign(new Error("The testnet server is not answering just now. Try again in a moment."), { silent: true }), new Error("timeout of 30000ms exceeded")]) {
    await unsaid("the testnet server does not answer", { silent }, /^Not checked: The testnet server .*Try again in a moment\. Without this, do not pay the account\.$/);
  }
});

// ---- made, read and paid -----------------------------------------------------------------

const DAY = 17_280; // ledgers, at five seconds each
/** What a check says, having seen that the word beside it is the right one. */
const said = ({ title, pass, mark, detail }) => (assert.equal(mark, pass === null ? "unchecked" : pass ? "same" : "differs", title), detail);
/** A lockbox with one invoice over 500, in XLM or an issuer's asset, and what makes pay-in accounts for it. */
async function office(issuer = null, options = {}) {
  const net = new Network({ issuer }), desk = net.desk();
  for (const n of [1, 2, 3, 10]) net.fund(G(n));
  net.lockbox(C(1));
  net.call(C(1), "create_invoice", 1n, 500n * UNIT, G(10));
  net.close();
  const payin = createPayIn(S, desk, { gateway: net.gateway, loadWasm, ...options }), inv = await desk.load(C(1), 1n);
  return { net, desk, payin, inv, funder: await desk.throwaway(), now: () => net.ledger - 1, details: async (who, state) => (await payin.check(who, inv, state)).map(said) };
}
const at = ledgerKeys(S);

test("a pay-in account, for XLM or an issued asset, is made as a payer's checks want it, and passes on what it is paid", async () => {
  for (const [by, keeps] of [[null, 15_000_000n], [G(50), 20_000_000n]]) {
    const { net, desk, payin, inv, funder, now } = await office(by), sent = [];
    net.failing = (method) => method === "sendTransaction" && void sent.push(method);
    const latest = now(), made = await payin.create(funder, inv);
    assert.deepEqual([made.expires, sent.length], [latest + 90 * DAY, 2]);
    const { amount, thresholds, signers } = net.get(at.account(made.account));
    assert.deepEqual([amount, thresholds, signers], [keeps, "00010101", []], "what it keeps, and that nothing can sign for it");
    assert.equal(await payin.find(inv), made.account);

    const empty = await payin.read(made.account, inv);
    const checks = await payin.check(made.account, inv, empty), opened = [...net.wrapped.keys()].at(-1);
    assert.deepEqual(checks.map((c) => c.pass), [true, true, true, true, true]);
    for (const [i, says] of ["Its own key has weight zero and it has no other signer.", `to ${inv.address}`, "sha256 a00bfbd4", `created in ${made.lock.hash}, opened in ${opened}; read from `, "Pay before "].entries()) {
      assert.ok(said(checks[i]).startsWith(says), says);
    }
    assert.deepEqual([empty.exists, empty.held, empty.ledgersLeft, empty.reserve], [true, 0n, made.expires - now(), 10_000_000n]);
    const days = (date) => Math.round((date - Date.now()) / 86_400) / 1000;
    assert.deepEqual([days(empty.until), days(empty.payBy)], [90, 87], "it is asked to be paid three days before its end");

    net.send(G(10), made.account, 500n * UNIT);
    net.close();
    assert.equal((await payin.read(made.account, inv)).held, 500n * UNIT);
    const { value } = await desk.submit(await funder.sign(await payin.forward(funder.address, made.account)));
    assert.deepEqual([value, net.held(inv.address), (await payin.read(made.account, inv)).held], [500n * UNIT, 500n * UNIT, 0n]);
  }
});

test("a pay-in account lives for as long as was asked, if the network allows that, whatever its pace", async () => {
  const { net, desk, payin, inv, funder, now } = await office();
  const lives = async (days, how = payin) => (await how.plan(funder.address, inv, { days })).expires - now();
  assert.deepEqual([await lives(30), await lives(500)], [30 * DAY, 3_110_400 - DAY], "the most is a day less than an approval can live");
  const afresh = () => createPayIn(S, desk, { gateway: net.gateway, loadWasm });
  for (const [setting, name, value, unreadable] of [["configSettingScpTiming", "ledger_target_close_time_milliseconds", 2500, [999, 60_001, undefined]], ["configSettingStateArchival", "max_entry_ttl", 100_000, [30_000, undefined]]]) {
    const set = (n) => { net.setting(setting, { [name === "max_entry_ttl" ? "state_archival" : "scp_timing"]: { [name]: n } }); net.close(); };
    const patient = afresh();
    for (const n of unreadable) {
      set(n);
      await assert.rejects(lives(30, patient), /could not read how long the network/);
    }
    set(value);
    assert.equal(await lives(30, patient), name === "max_entry_ttl" ? 100_000 - 2 * DAY : 60 * DAY, "and one that could not be read is asked for again");
  }
  for (const pace of [1000, 60_000]) {
    net.setting("configSettingScpTiming", { scp_timing: { ledger_target_close_time_milliseconds: pace } });
    net.close();
    assert.equal(await afresh().pace(), pace);
  }
});

test("nothing is sent for an account that a payer's checks would turn down, or that costs too much", async () => {
  const { net, desk, payin, inv, funder } = await office(), ask = desk.server.simulateTransaction, sent = net.results.size;
  const rigged = async (change) => {
    desk.server.simulateTransaction = async (tx) => { const sim = await ask(tx); if (sim.result?.auth.length) change(sim); return sim; };
    return payin.create(funder, inv);
  };
  const thief = (sim) => {
    const { rootInvocation: root, credentials } = sim.result.auth[0];
    const [inside] = root.subInvocations;
    sim.result.auth = [new S.xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: new S.xdr.SorobanAuthorizedInvocation({ function: root.function, subInvocations: [inside, inside] }) })];
  };
  await assert.rejects(rigged(thief), /not the one a payer would accept. Nothing was sent./);
  await assert.rejects(rigged((sim) => { sim.transactionData.setResourceFee("90000000"); }), /could cost up to 29 XLM in network fees/);
  desk.server.simulateTransaction = async (tx) => ({ ...await ask(tx), result: undefined, error: "HostError: Error(Contract, #3)" });
  await assert.rejects(payin.create(funder, inv), (err) => /#3/.test(err.message) && err.contract === net.gateway);
  assert.equal(net.results.size, sent);
  await assert.rejects(payin.plan(funder.address, { ...inv, token: { ...inv.token, builtIn: false } }), /can only take a Stellar asset/);
  await assert.rejects(payin.plan(funder.address, { ...inv, token: { ...inv.token, symbol: "TUSD", issuer: G(50) } }), /can only take a Stellar asset/, "a token that is not the asset it is called after");
});

test("a payer is told what is wrong with a pay-in account", async () => {
  const { net, inv, payin, details } = await office(G(50));
  net.payIn(G(71), inv.address);
  net.close();
  assert.deepEqual((await payin.check(G(71), inv)).map((c) => c.pass), [true, true, true, null, true], "all is well but its history, of which the server knows nothing");
  const says = async (who, i, what, rig = () => {}) => {
    rig();
    net.close();
    assert.match((await details(who))[i], what);
  };
  await says(G(72), 0, /^There is no such account\.$/);
  await says(G(72), 1, /^It has no route in the gateway\.$/);
  await says(G(72), 4, /^No route\.$/);
  await says(G(73), 0, /^A key can still sign for it/, () => net.payIn(G(73), inv.address, { weight: 1 }));
  await says(G(74), 1, new RegExp(`^Its route leads somewhere else: ${C(9)}$`), () => net.payIn(G(74), C(9)));
  await says(G(75), 1, /^The account cannot hold TUSD\.$/, () => net.payIn(G(75), inv.address, { limit: null }));
  await says(G(76), 1, /^The account limits how much TUSD it can hold\.$/, () => net.payIn(G(76), inv.address, { limit: 5n }));
  await says(G(78), 1, /^The route holds back more than the account has/, () => { net.payIn(G(78), inv.address, { amount: 30n }); net.clawback(G(78), 20n); });
  assert.equal((await payin.read(G(78), inv)).held, 0n);
  await says(G(71), 1, /^The issuer has not authorised the account to hold TUSD/, () => net.authorise(G(71), false));
  await says(G(71), 1, /^The issuer has not authorised the invoice's address to hold TUSD/, () => { net.authorise(G(71), true); net.authorise(inv.address, false); });
  await says(G(71), 2, /^on chain cdcd\w+, published a00bfbd4/, () => net.runs(net.gateway, { wasm: "cd".repeat(32) }));
  const [, , unlike] = await createPayIn(S, net.desk(), { gateway: net.gateway }).check(G(71), inv);
  assert.equal(unlike.pass, null);
  assert.match(said(unlike), /^Not compared, for want of the published file\. It runs sha256 cdcd/);

  // A route can name any contract as its token. That contract is asked nothing: it could answer anything, or never.
  const [key, route] = [at.temporary(net.gateway, "Route", address(G(77))), C(66)], asked = [];
  net.payIn(G(77), inv.address);
  net.get(key).token = route;
  net.close();
  net.failing = (method, tx) => method === "simulateTransaction" && void asked.push(JSON.stringify(tx.operations[0].func));
  const odd = await payin.read(G(77), inv);
  assert.deepEqual([odd.held, odd.balance, odd.allowance, odd.usable], [0n, 0n, 0n, false]);
  assert.match((await details(G(77), odd))[1], /^Its route is for a different token\.$/);
  assert.ok(asked.length > 0 && !asked.some((call) => call.includes(route)));
});

test("a pay-in address is offered until four days before its route ends, and what came too late is not shown as on its way", async () => {
  const { net, inv, payin, details } = await office();
  const [soon, short] = [G(71), G(72)];
  for (const [who, left] of [[soon, 4 * DAY + 1], [short, 4 * DAY]]) net.payIn(who, inv.address, { life: left });
  net.close();
  assert.deepEqual([(await payin.read(soon, inv)).usable, (await payin.read(short, inv)).usable], [true, false], "three days to pass the money on and one to pay");
  assert.match((await details(short))[4], /^It has run out or is about to\./);
  net.send(G(10), soon, 5n * UNIT);
  net.payIn(G(73), inv.address, { approved: false });
  net.close();
  assert.equal((await payin.read(soon, inv)).held, 5n * UNIT);
  assert.equal((await payin.read(G(73), inv)).usable, false, "the gateway was never approved");
  // A record that ends between two questions is as good as none, and makes no date that is not one.
  const entry = net.entry.bind(net), route = at.temporary(net.gateway, "Route", address(soon)).toXDR("base64");
  net.entry = (key, ledger) => (key.toXDR("base64") === route ? [] : entry(key, ledger));
  const ending = await payin.read(soon, inv);
  assert.deepEqual([ending.usable, ending.until < Date.now()], [false, true]);
  net.entry = entry;
  net.close(4 * DAY);
  const late = await payin.read(soon, inv);
  assert.deepEqual([late.route, late.held, late.until, late.payBy, late.usable], [null, 0n, null, null, false]);
});

test("a pay-in account that is gone, or cannot hold the money, holds nothing, and one that could not be asked is not said to", async () => {
  for (const issuer of [null, G(50)]) {
    const { net, inv, payin } = await office(issuer);
    net.payIn(G(71), inv.address);
    net.payIn(G(72), inv.address);
    if (issuer) net.payIn(G(73), inv.address, { limit: null });
    net.send(G(10), G(71), 5n * UNIT);
    // Its owner can have closed it. Its route is still there, and so is what the gateway was once allowed.
    net.records.delete(at.account(G(72)).toXDR("base64"));
    net.close();
    for (const who of issuer ? [G(72), G(73)] : [G(72)]) {
      const { exists, route, allowance, balance, trust, held, usable } = await payin.read(who, inv);
      assert.deepEqual([exists, route.to, balance, trust, held], [who === G(73), inv.address, 0n, null, 0n]);
      assert.deepEqual([allowance > 0n, usable], [exists, exists]);
    }
    net.failing = (method, tx) => method === "simulateTransaction" && JSON.stringify(plain(tx.operations[0].func)).includes('"balance"');
    await assert.rejects(payin.read(G(71), inv), /not answering/);
  }
});

test("what an account must keep is worked out as the network does, from its entry as the network writes it", async () => {
  const { net, inv, payin } = await office();
  const kp = S.Keypair.random(), entry = (more = {}) => S.xdr.LedgerEntryData.account(new S.xdr.AccountEntry({
    accountId: kp.xdrAccountId(), balance: 90_000_000n, seqNum: 5n, numSubEntries: 0, inflationDest: null, flags: 0, homeDomain: "", thresholds: Buffer.from([0, 1, 1, 1]), signers: [], ext: S.xdr.AccountEntryExt.v0(), ...more,
  }));
  const read = async (more) => { net.put(at.account(kp.publicKey()), { amount: 90_000_000n }, () => entry(more)); net.close(); return payin.read(kp.publicKey(), inv); };
  const plainly = await read();
  assert.deepEqual([plainly.exists, plainly.locked, plainly.reserve], [true, true, 10_000_000n]);
  const signer = new S.xdr.Signer({ key: S.xdr.SignerKey.signerKeyTypePreAuthTx(Buffer.alloc(32, 1)), weight: 1 });
  const more = await read({ numSubEntries: 2, signers: [signer], ext: S.xdr.AccountEntryExt.v1(new S.xdr.AccountEntryExtensionV1({ liabilities: new S.xdr.Liabilities({ buying: 100n, selling: 7n }), ext:
    S.xdr.AccountEntryExtensionV1Ext.v2(new S.xdr.AccountEntryExtensionV2({ numSponsored: 1, numSponsoring: 3, signerSponsoringIDs: [null], ext: S.xdr.AccountEntryExtensionV2Ext.v0() })) })) });
  assert.deepEqual([more.locked, more.reserve], [false, 6n * 5_000_000n + 7n], "half an XLM for each of 2 + 2 + 3 - 1, and what is promised to an offer");
});

test("a public key is replaced wherever it appears, and nowhere else", () => {
  const [a, b] = [S.Keypair.random().rawPublicKey(), S.Keypair.random().rawPublicKey()];
  const bytes = Buffer.concat([Buffer.from([1, 2, 3]), a, Buffer.from([4]), a, Buffer.alloc(40, 0xee)]);
  const out = replaceKey(bytes, a, b);
  assert.equal(out.count, 2);
  assert.deepEqual(Buffer.from(out.bytes), Buffer.concat([Buffer.from([1, 2, 3]), b, Buffer.from([4]), b, Buffer.alloc(40, 0xee)]));
  assert.deepEqual(replaceKey(Buffer.concat([Buffer.from([9]), a]), a, b), { bytes: Uint8Array.from([9, ...b]), count: 1 }, "at the very end");
  assert.equal(replaceKey(Buffer.alloc(64, 1), a, b).count, 0);
});

test("amounts for a classic payment keep all seven decimals", () => {
  assert.equal(decimal(125_000_000n), "12.5000000");
  assert.equal(decimal(1n), "0.0000001");
  assert.equal(decimal(600_000_000n), "60.0000000");
});

test("the pay-in module and its page code build no markup from text", () => {
  for (const file of ["payin.js", "pay.html"]) {
    assert.ok(!readFileSync(new URL(`../docs/${file}`, import.meta.url), "utf8").includes("innerHTML"), file);
  }
});
