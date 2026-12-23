// Offline: the parts of a pay-in account's checks that need no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as S from "@stellar/stellar-sdk";
import { createPayIn, decimal, onlySignerAfterCreation, opensThisRoute, replaceKey } from "../docs/payin.js";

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

test("anything else in the transaction that created it is turned down", () => {
  const bad = (title, created, asset = xlm) => assert.throws(() => onlySignerAfterCreation(S, created, account, asset), undefined, title);
  bad("created and nothing else: the key still works", tx(funder, create()));
  bad("the key was left with its weight", tx(funder, create(), lock({ masterWeight: 1 })));
  bad("the key's weight was not set at all", tx(funder, create(), S.Operation.setOptions({ source: account, signer: { preAuthTx: hash, weight: 1 } })));
  bad("no transaction hash was made a signer", tx(funder, create(), S.Operation.setOptions({ source: account, masterWeight: 0 })));
  bad("another key was made a signer", tx(funder, create(), S.Operation.setOptions({ source: account, masterWeight: 0, signer: { ed25519PublicKey: key(), weight: 1 } })));
  bad("the signer was added with no weight", tx(funder, create(), lock({ signer: { preAuthTx: hash, weight: 0 } })));
  bad("two signers were added", tx(funder, create(), S.Operation.setOptions({ source: account, signer: { ed25519PublicKey: key(), weight: 1 } }), lock()));
  bad("something came after the lock", tx(funder, create(), lock(), S.Operation.setOptions({ source: account, homeDomain: "example.com" })));
  bad("a different account was created", tx(funder, create(key()), lock()));
  bad("the lock is the funder's, not the account's", tx(funder, create(), S.Operation.setOptions({ masterWeight: 0, signer: { preAuthTx: hash, weight: 1 } })));
  bad("it trusts a different asset", tx(funder, create(), S.Operation.changeTrust({ source: account, asset: new S.Asset("TEUR", issuer) }), lock()), dollar);
  bad("an XLM account has no business trusting an asset", tx(funder, create(), S.Operation.changeTrust({ source: account, asset: dollar }), lock()));
  // Harmless to the money, but nothing a lock needs, so not accepted either.
  bad("it can hold almost none of the asset", tx(funder, create(), S.Operation.changeTrust({ source: account, asset: dollar, limit: "0.0000001" }), lock()), dollar);
  bad("it sets a threshold of zero", tx(funder, create(), lock({ medThreshold: 0 })));
  bad("it sets a home domain", tx(funder, create(), lock({ homeDomain: "example.com" })));
  bad("it sets a flag", tx(funder, create(), lock({ setFlags: S.AuthRequiredFlag })));
  bad("the signer has more weight than it needs", tx(funder, create(), lock({ signer: { preAuthTx: hash, weight: 2 } })));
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
const opening = ({ who = account, to = invoiceAddress, on = gateway, name = "open", source = account, until = 1000,
  inside = [approval()], auth, credentials = S.xdr.SorobanCredentials.sorobanCredentialsSourceAccount() } = {}) => {
  const args = [address(who), address(token), address(to), u32(until)];
  const func = S.xdr.HostFunction.hostFunctionTypeInvokeContract(new S.xdr.InvokeContractArgs({
    contractAddress: new S.Address(on).toScAddress(), functionName: name, args,
  }));
  const entry = new S.xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: invocation(on, name, args, inside) });
  return tx(source, S.Operation.invokeHostFunction({ func, auth: auth ?? [entry] }));
};
const route = { gateway, account, token, to: invoiceAddress };

test("the account's own call of open, authorising one approval of the gateway, opens the route", () => {
  assert.equal(opensThisRoute(S, opening(), route), 1000);
});

test("a call that is not this route's is turned down", () => {
  const bad = (title, t) => assert.equal(opensThisRoute(S, t, route), false, title);
  bad("it routes to the gateway itself", opening({ to: gateway }));
  bad("it opens a route for a different account", opening({ who: funder }));
  bad("it calls a different function", opening({ name: "forward" }));
  bad("it calls a different contract", opening({ on: invoiceAddress }));
  bad("it is not a contract call at all", tx(account, S.Operation.setOptions({ signer: { ed25519PublicKey: key(), weight: 1 } })));
  bad("it is somebody else's transaction", opening({ source: funder }));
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
  const desk = { server: {}, passphrase: PASSPHRASE, view: async () => null, codeAt: async () => published };
  const unreachable = async () => { throw new Error("offline"); };
  const second = async (inv, state) => (await createPayIn(S, desk, { gateway, loadWasm: async () => code, fetch: unreachable })
    .check(account, inv, state))[1];
  const soon = new Date(Date.now() + 86_400_000);
  const inXlm = { address: invoiceAddress, token: { contract: token, symbol: "XLM", builtIn: true } };
  const state = (changes = {}, route = {}) => ({
    account, exists: true, locked: true, native: true, allowance: 1n, balance: 15_000_000n, reserve: 10_000_000n, trust: null, landing: true,
    held: 0n, ledgersLeft: 1000, until: soon, payBy: soon, usable: true,
    route: { token, to: invoiceAddress, floor: 15_000_000n, expires: 1000, ...route }, ...changes,
  });
  assert.equal((await second(inXlm, state())).pass, true);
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
  const all = await createPayIn(S, desk, { gateway, loadWasm: async () => code, fetch: unreachable }).check(account, inXlm, state());
  assert.deepEqual(all.map((c) => c.pass), [true, true, true, null, true]);
});

test("a public key is replaced wherever it appears, and nowhere else", () => {
  const [a, b] = [S.Keypair.random().rawPublicKey(), S.Keypair.random().rawPublicKey()];
  const bytes = Buffer.concat([Buffer.from([1, 2, 3]), a, Buffer.from([4]), a, Buffer.alloc(40, 0xee)]);
  const out = replaceKey(bytes, a, b);
  assert.equal(out.count, 2);
  assert.deepEqual(Buffer.from(out.bytes), Buffer.concat([Buffer.from([1, 2, 3]), b, Buffer.from([4]), b, Buffer.alloc(40, 0xee)]));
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
