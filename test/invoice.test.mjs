// Offline checks of the invoice page's module (docs/invoice.js). What it
// does on testnet is checked by `npm run invoice` and `npm run playground`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { USUAL_FEE, authorisesOnly, cleared, createInvoiceDesk, explain, isNumber, refused, standing, withNumber } from "../docs/invoice.js";
import { NoAnswer } from "../docs/history.js";
import { ledgerKeys } from "../docs/ledger.js";
import { C, G, Network } from "./model.mjs";

const [lockboxAt, tokenAt, gatewayAt] = [7, 8, 9].map((n) => S.StrKey.encodeContract(Buffer.alloc(32, n)));

// The same number means three things, and a contract passes on the refusals of those it calls.
test("a refusal is explained by whoever refused, not by whoever was called", () => {
  /** What the network's simulation says when `by` refuses with error `n`: an event for each contract the error went through, innermost first. */
  const refusal = (n, ...by) => ({
    error: `HostError: Error(Contract, #${n})\n\nEvent log (newest first): ...`,
    events: by.map((contract) => new S.xdr.DiagnosticEvent({
      inSuccessfulContractCall: false,
      event: new S.xdr.ContractEvent({
        ext: S.xdr.ExtensionPoint.v0(), contractId: new S.xdr.ContractId(S.StrKey.decodeContract(contract)), type: S.xdr.ContractEventType.diagnostic,
        body: S.xdr.ContractEventBody.v0(new S.xdr.ContractEventV0({
          topics: [S.xdr.ScVal.scvSymbol("error"), S.xdr.ScVal.scvError(S.xdr.ScError.sceContract(n))], data: S.xdr.ScVal.scvVoid(),
        })),
      }),
    })),
  });
  const said = (sim, called) => explain(refused(sim, called), { token: tokenAt, gateway: gatewayAt });
  assert.match(said(refusal(10, tokenAt), tokenAt), /too little of this token/);
  assert.match(said(refusal(10, lockboxAt), lockboxAt), /NoCredit/);
  assert.match(said(refusal(10, tokenAt, lockboxAt), lockboxAt), /too little of this token/, "raised in the token, passed on by the lockbox");
  assert.match(said(refusal(4, gatewayAt), gatewayAt), /Nothing has arrived/);
  assert.match(said(refusal(13, tokenAt, gatewayAt), gatewayAt), /trustline/);
  assert.match(said(refusal(5, lockboxAt), lockboxAt), /NothingToCollect/);
  // A server that sends no events leaves only the contract that was called to go by.
  assert.match(said(refusal(4), gatewayAt), /Nothing has arrived/);
  assert.equal(explain("HostError: Error(Contract, #99)"), "The lockbox refused with error 99.");
  assert.match(said(refusal(99, tokenAt), tokenAt), /The token refused the transfer \(error 99\)/);
  assert.match(said(refusal(99, gatewayAt), gatewayAt), /The gateway refused with error 99/);
  // A failure with no number is nobody's refusal, whoever was called.
  for (const contract of [tokenAt, gatewayAt, lockboxAt]) assert.equal(explain(Object.assign(new Error("Out of budget"), { contract }), { token: tokenAt, gateway: gatewayAt }), "Out of budget");
});

test("a call that is refused says by whom, also when the server sends nothing but the number", async () => {
  const me = S.Keypair.random().publicKey();
  const desk = offline({ getAccount: async () => new S.Account(me, "1"), simulateTransaction: async () => ({ _parsed: true, id: "1", latestLedger: 1, error: "HostError: Error(Contract, #5)" }) });
  const by = (contract) => (err) => err.contract === contract && /#5/.test(err.message);
  await assert.rejects(desk.view(tokenAt, "name"), by(tokenAt));
  await assert.rejects(desk.collection(me, { lockbox: lockboxAt, number: 1n }), by(lockboxAt));
});

test("an address is shown only when every check was made and passed", () => {
  const [same, differs, unchecked, read, you] = [[true, "same"], [false, "differs"], [null, "unchecked"], [null, "read"], [null, "you"]].map(([pass, mark]) => ({ pass, mark }));
  assert.equal(cleared([same, same, read, you]), true);
  assert.equal(cleared([same, differs, read, you]), false);
  assert.equal(cleared([same, unchecked, read, you]), false, "a check that could not be made is no better than one that failed");
  assert.equal(cleared([]), false);
});

/** An invoice desk whose server is made up here. */
const offline = (server, options) => {
  const desk = createInvoiceDesk(S, { rpcUrl: "https://offline.invalid", ...options });
  return Object.assign(desk, { server: Object.assign(desk.server, server) });
};

test("a dear network fee is never paid without asking", async () => {
  const me = S.Keypair.random().publicKey();
  const preparing = (fee, options) => {
    const desk = offline({
      getAccount: async () => new S.Account(me, "1"),
      simulateTransaction: async () => ({ _parsed: true, id: "1", latestLedger: 1, events: [], minResourceFee: String(fee), transactionData: new S.SorobanDataBuilder().setResourceFee(String(fee)), result: { auth: [], retval: S.xdr.ScVal.scvVoid() } }),
    }, options);
    return desk.collection(me, { lockbox: lockboxAt, number: 1n }).then(desk.feeOf);
  };
  assert.equal(await preparing(300_000), 400_000n, "the usual: the fee is what the network quotes and what the sender offers for a place in the ledger");
  await assert.rejects(preparing(90_000_000), /could cost up to 9\.01 XLM in network fees/);
  const asked = [];
  assert.equal(await preparing(90_000_000, { dear: async (...fees) => asked.push(fees) }), 90_100_000n);
  assert.deepEqual(asked, [[90_100_000n, USUAL_FEE]]);
});

test("a payment is said to have failed only when it can no longer go through", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const kp = S.Keypair.random();
  let looks;
  /** Sends a transaction good for `seconds` more, to a server that gives these answers in turn, the last one for ever, and takes `takes` seconds over each. */
  const sending = async (seconds, { send = ["PENDING"], get, takes = 0, errorResult }) => {
    const tx = new S.TransactionBuilder(new S.Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: S.Networks.TESTNET, timebounds: { minTime: 0, maxTime: seconds === null ? 0 : Math.floor(Date.now() / 1000) + seconds } })
      .addOperation(S.Operation.bumpSequence({ bumpTo: "5" })).build();
    tx.sign(kp);
    const sent = [];
    looks = 0;
    const answer = (list) => async () => {
      const status = list.length > 1 ? list.shift() : list[0];
      t.mock.timers.setTime(Date.now() + takes * 1000);
      if (status === "down") throw new Error("offline");
      return { status, ledger: 7, errorResult, resultXdr: { feeCharged: 300n } };
    };
    const [send1, get1] = [answer([...send]), answer([...get])];
    const desk = offline({ sendTransaction: (t) => { sent.push(Buffer.from(t.hash()).toString("hex")); return send1(); }, getTransaction: () => { looks += 1; return get1(); } });
    const result = await desk.submit(tx.toXDR(), { pause: 1 }).then((r) => `in ledger ${r.ledger} for ${r.fee}`, (err) => err.message);
    assert.deepEqual([...new Set(sent)], [Buffer.from(tx.hash()).toString("hex")], "whatever happens, only that one transaction is sent");
    return [result, sent.length];
  };
  assert.deepEqual(await sending(300, { get: ["NOT_FOUND", "NOT_FOUND", "SUCCESS"] }), ["in ledger 7 for 300", 1]);
  assert.deepEqual(await sending(5, { get: ["NOT_FOUND", "NOT_FOUND", "SUCCESS"] }), ["in ledger 7 for 300", 1], "close to its limit is not past it");
  assert.deepEqual(await sending(null, { get: ["NOT_FOUND", "NOT_FOUND", "SUCCESS"] }), ["in ledger 7 for 300", 1], "one that has no limit is waited for as well");
  assert.deepEqual(await sending(300, { send: ["TRY_AGAIN_LATER", "down", "PENDING"], get: ["NOT_FOUND", "down", "NOT_FOUND", "SUCCESS"] }), ["in ledger 7 for 300", 3]);
  assert.deepEqual(await sending(300, { send: ["down", "ERROR"], get: ["NOT_FOUND", "NOT_FOUND", "NOT_FOUND", "SUCCESS"] }), ["in ledger 7 for 300", 2],
    "the first try got through after all, and the second was turned away because of it");
  const [away, tries] = await sending(300, { send: ["ERROR"], get: ["NOT_FOUND"] });
  assert.match(away, /turned the transaction away/);
  assert.deepEqual([tries, looks], [1, 1], "nothing is left to wait for");
  assert.match((await sending(300, { send: ["down", "ERROR"], get: ["NOT_FOUND"] }))[0], /turned the transaction away before including it\.$/, "nor did the first try get through");
  assert.ok(looks > 10, "which is said only after a while");
  const errorResult = new S.xdr.TransactionResult({ feeCharged: 0n, result: S.xdr.TransactionResultResult.txBadSeq(), ext: S.xdr.TransactionResultExt.v0() });
  assert.match((await sending(300, { send: ["ERROR"], get: ["NOT_FOUND"], errorResult }))[0], /\(tx_bad_seq\)\.$/);
  assert.match((await sending(300, { get: ["NOT_FOUND", "FAILED"] }))[0], /failed, so nothing moved/);
  assert.match((await sending(-60, { get: ["NOT_FOUND"] }))[0], /can no longer go through/);
  assert.match((await sending(-60, { get: ["down"] }))[0], /could not be asked what became of the transaction/);
  // A server takes a moment to say what the last ledgers had in them, so it is asked for a little longer than the transaction had.
  const late = ["NOT_FOUND", "NOT_FOUND", "NOT_FOUND", "SUCCESS"];
  assert.deepEqual(await sending(50, { get: late, takes: 12 }), ["in ledger 7 for 300", 1]);
  assert.deepEqual(await sending(null, { get: late, takes: 15 }), ["in ledger 7 for 300", 1]);
  assert.match((await sending(null, { get: ["NOT_FOUND"], takes: 15 }))[0], /has not taken the transaction yet\. It may still go through/);
});

test("anything else is passed on as its first line, cut short", () => {
  assert.match(explain(new Error(`Account not found: ${tokenAt}`)), /does not exist on testnet yet. Fund it/);
  assert.match(explain(new Error("timeout of 30000ms exceeded")), /did not answer in time. Try again/);
  assert.equal(explain(""), "");
  assert.equal(explain(new Error("The user rejected this request.\nstack")), "The user rejected this request.");
  assert.equal(explain("x".repeat(1000)), `${"x".repeat(500)}…`);
});

const pages = Object.fromEntries(["docs/pay.html", "docs/desk.html", "docs/ui.js", "docs/index.html"]
  .map((path) => [path, readFileSync(new URL(`../${path}`, import.meta.url), "utf8")]));

test("the pages load pinned versions of other people's scripts and never build markup from text", () => {
  for (const [path, text] of Object.entries(pages)) {
    for (const url of text.match(/https:\/\/cdn\.jsdelivr\.net\/[^"]+/g) ?? []) assert.match(url, /@\d+\.\d+\.\d+\//, `${path}: ${url}`);
    assert.doesNotMatch(text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/, path);
  }
  // Both pages load every script through ui.js, which gives each one's hash with its address.
  for (const path of ["docs/pay.html", "docs/desk.html"]) assert.doesNotMatch(pages[path], /<script[^>]+src=|https:\/\/cdn/, path);
  assert.equal(pages["docs/ui.js"].match(/\["https:\/\/cdn[^"]+", "sha384-[A-Za-z0-9+/=]{64}"\]/g).length, 3);
  assert.equal(pages["docs/ui.js"].match(/https:\/\/cdn/g).length, 3);
});

test("the Stellar SDK the pages load from the CDN is, byte for byte, the one in node_modules", async () => {
  const { createHash } = await import("node:crypto");
  const sdk = readFileSync(new URL("../node_modules/@stellar/stellar-sdk/dist/stellar-sdk.min.js", import.meta.url));
  const expected = `sha384-${createHash("sha384").update(sdk).digest("base64")}`;
  const version = JSON.parse(readFileSync(new URL("../node_modules/@stellar/stellar-sdk/package.json", import.meta.url))).version;
  for (const path of ["docs/ui.js", "docs/index.html"]) {
    assert.ok(pages[path].includes(`@stellar/stellar-sdk@${version}/dist/stellar-sdk.min.js`), `${path} loads version ${version}`);
    assert.ok(pages[path].includes(expected), `${path} pins that file's hash`);
  }
});

test("money at an invoice's address counts for whoever looks at it, but is not yet booked", () => {
  const invoice = (status, amount, paid, credited = 0n) => ({ status: [status], amount, paid, credited });
  assert.deepEqual(standing(invoice("Open", 100n, 0n), 0n), { status: "Open", due: 100n, outstanding: 100n, state: "Open" });
  assert.deepEqual(standing(invoice("Open", 100n, 0n), 40n), { status: "Open", due: 100n, outstanding: 60n, state: "Part paid" });
  assert.deepEqual(standing(invoice("Partial", 100n, 40n), 0n), { status: "Partial", due: 60n, outstanding: 60n, state: "Part paid" });
  assert.deepEqual(standing(invoice("Partial", 100n, 40n), 70n), { status: "Partial", due: 60n, outstanding: 0n, state: "Paid, waiting to be collected" });
  assert.equal(standing(invoice("Paid", 100n, 100n), 5n).state, "Paid");
  assert.deepEqual(standing(invoice("Partial", 100n, 40n, 25n), 5n), { status: "Partial", due: 35n, outstanding: 30n, state: "Part paid" }, "what was taken off it is not asked for");
  assert.deepEqual(standing(invoice("Cancelled", 100n, 40n), 5n), { status: "Cancelled", due: 0n, outstanding: 0n, state: "Cancelled" });
});

test("an invoice number is a whole number of 64 bits, and an address carries a customer's number or none", () => {
  for (const good of ["0", "7", "18446744073709551615"]) assert.equal(isNumber(good), true, good);
  for (const bad of ["", "-1", "0x10", "1.5", "18446744073709551616", "abc"]) assert.equal(isNumber(bad), false, bad);
  const me = S.Keypair.random().publicKey();
  for (const address of [me, lockboxAt]) {
    for (const nothing of [null, undefined]) assert.equal(withNumber(S, address, nothing), address);
    const [with0, with9] = [0n, 9n].map((id) => withNumber(S, address, id));
    assert.match(with9, address === me ? /^M\w{68}$/ : /^W\w+$/);
    assert.notEqual(with0, with9);
  }
});

test("an invoice is read in one look, with what its address holds and what runs there, and only a Stellar asset's word is taken for that", async () => {
  const issuer = G(50), net = new Network({ issuer }), desk = net.desk(), box = net.lockbox(C(1)), pool = withNumber(S, G(10), 77n);
  for (const n of [1, 2, 3, 10]) net.fund(G(n));
  net.call(C(1), "create_invoice", 1n, 500n, pool);
  net.close();
  let looks = 0;
  net.failing = (method, ...keys) => method === "getLedgerEntries" && keys.length === 3 && void (looks += 1);
  const inv = await desk.load(C(1), 1n);
  assert.deepEqual([inv.customer, inv.customerId, inv.derived === inv.address, inv.deployedCode, inv.token.symbol, looks], [G(10), 77n, true, null, "TUSD", 1]);
  net.send(G(10), inv.address, 200n);
  net.close();
  // Nothing has to be simulated for it, so it is as of one ledger.
  net.failing = (method) => method === "simulateTransaction";
  assert.deepEqual([(await desk.again(inv)).waiting, (await desk.again(inv)).state], [200n, "Part paid"]);
  net.failing = () => false;
  net.call(C(1), "collect", 1n);
  net.close();
  const collected = await desk.again(inv);
  assert.deepEqual([collected.paid, collected.waiting, collected.deployedCode === collected.collectorHash], [200n, 0n, true]);
  assert.equal(box.books.applied, 200n);
  // A token somebody wrote can claim any name, and write any balance.
  net.send(G(10), inv.address, 300n);
  net.runs(net.token, { wasm: "cd".repeat(32) });
  net.close();
  const doubtful = await desk.load(C(1), 1n);
  assert.deepEqual([doubtful.token.builtIn, doubtful.token.symbol, doubtful.waiting, doubtful.state], [false, "units of an unverified token", 0n, "Part paid"]);
  assert.throws(() => desk.payment(G(10), doubtful, 1n), /takes a token that is not a Stellar asset/);
  await assert.rejects(desk.load(C(1), 2n), /#2\)/);
});

test("a wallet that is not there, one that cannot hold the money and one that cannot be asked about are three different things", async () => {
  const issuer = G(50), net = new Network({ issuer }), desk = net.desk();
  net.lockbox(C(1));
  for (const n of [1, 2]) net.fund(G(n));
  net.fund(G(4), { limit: null });
  net.call(C(1), "create_invoice", 1n, 500n, G(1));
  net.send(G(1), G(2), 300n);
  net.close();
  const inv = await desk.load(C(1), 1n), [had, none] = [await desk.wallet(G(1), inv), await desk.wallet(G(4), inv)];
  assert.deepEqual([had.exists, (await desk.wallet(G(2), inv)).balance - had.balance], [true, 600n]);
  assert.deepEqual(none, { exists: true, balance: 0n }, "no trustline");
  assert.deepEqual(await desk.wallet(G(5), inv), { exists: false, balance: 0n });
  assert.deepEqual(await desk.missing([G(1), G(5), G(4)]), [G(5)]);
  for (const silent of ["getLedgerEntries", "simulateTransaction"]) {
    net.failing = (method) => method === silent;
    await assert.rejects(desk.wallet(G(1), inv), /fetch failed|not answering/);
  }
  net.failing = () => false;
  net.wiped();
  net.close();
  assert.deepEqual(await desk.wallet(G(1), inv), { exists: true, balance: 0n }, "a currency that has no contract yet");
});

test("a check says what it found, and one that could not be made says that", async () => {
  const net = new Network(), desk = net.desk(), other = "cd".repeat(32);
  net.fund(G(1));
  net.lockbox(C(1));
  net.call(C(1), "create_invoice", 1n, 500n, G(1));
  net.close();
  const inv = await desk.load(C(1), 1n), published = await desk.codeAt(C(1));
  let creation = async () => ({ hash: "ab".repeat(32), code: published });
  desk.past.creationOf = () => creation();
  /** The word beside each check of the invoice, changed like this, and whether it may be paid; then what is said about the one that did not pass. */
  const found = async (changed, by = desk) => {
    const checks = await by.check({ ...inv, ...changed });
    for (const { title, pass, mark } of checks) assert.ok(pass === null ? ["unchecked", "read", "you"].includes(mark) : mark === (pass ? "same" : "differs"), title);
    return [checks.map((c) => c.mark).join(" "), cleared(checks), checks.find((c) => ["differs", "unchecked"].includes(c.mark))?.detail ?? checks[3].detail];
  };
  const says = ([marks, may, detail], [wantMarks, wantMay, wantDetail]) => (assert.deepEqual([marks, may], [wantMarks, wantMay]), assert.match(detail, wantDetail));
  says(await found(), ["same same same same same read you", true, /; nothing was deployed there yet/]);
  const last = async (changed) => (await desk.check({ ...inv, ...changed })).slice(-3).map((c) => c.detail);
  assert.match((await last()).join(" | "), new RegExp(`^XLM, the network's own currency\\. \\| ${inv.treasury} \\| .*compare ${C(1)} with the address your seller gave you\\.$`));
  assert.match((await last({ token: { ...inv.token, symbol: "TUSD", issuer: G(50) } }))[0], new RegExp(`^TUSD, issued by ${G(50)}\\. Anyone can issue`));
  says(await found({ deployedCode: inv.collectorHash }), ["same same same same same read you", true, /; that is what runs there$/]);
  says(await found({ derived: C(5) }), ["differs same same same same read you", false, /compared with the lockbox's own answer/]);
  says(await found({ deployedCode: other }), ["same same same differs same read you", false, new RegExp(`^Something else already runs at this address: ${other}$`)]);
  says(await found({ collectorHash: other }), ["same same same differs same read you", false, new RegExp(`^sha256 ${other}`)]);
  says(await found({ token: { ...inv.token, builtIn: false } }), ["same same same same differs read you", false, /runs code of its own/]);
  creation = async () => ({ hash: "ab".repeat(32), code: other });
  says(await found(), ["same same differs same same read you", false, new RegExp(`created with other code \\(${other}\\) in (ab){32}`)]);
  creation = async () => ({ hash: "ab".repeat(32), code: null });
  says(await found(), ["same same differs same same read you", false, /created with other code \(none of its own\)/]);
  creation = async () => null;
  says(await found(), ["same same unchecked same same read you", false, /was not found/]);
  creation = async () => { throw new NoAnswer("the history server is down"); };
  says(await found(), ["same same unchecked same same read you", false, /^Not checked: the history server is down\.$/]);
  creation = async () => { throw new TypeError("a mistake of mine"); };
  await assert.rejects(found(), /a mistake of mine/, "which is not the same as a server that does not answer");
  // Without the published files there is nothing to compare with.
  const bare = createInvoiceDesk(S, { rpcUrl: "https://offline.invalid" });
  Object.assign(bare.server, net.server);
  says(await found({}, bare), ["same unchecked same read you", false, new RegExp(`runs sha256 ${published}$`)]);
  // Of a lockbox that runs something else now, what it was created with is not asked.
  net.runs(C(1), { wasm: other });
  net.close();
  says(await found(), ["same differs same same read you", false, new RegExp(`^on chain ${other}, published ${published}$`)]);
});

test("what is owed back on an invoice is found among the lockbox's receipts, and no further back than needed", async () => {
  const lockbox = lockboxAt, customer = S.Keypair.random().publicKey();
  const key = ledgerKeys(S), u64 = (n) => S.nativeToScVal(n, { type: "u64" });
  const record = (fields) => S.nativeToScVal(fields, { type: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, ["symbol", typeof v === "bigint" ? (k === "credit" || k === "credits" ? "i128" : "u64") : "address"]])) });
  // Five hundred receipts, three of them with something left to give back.
  const credit = new Map([[490, [8n, 3n]], [301, [7n, 20n]], [40, [7n, 5n]]]);
  const entries = new Map(Array.from({ length: 500 }, (_, i) => i + 1).map((n) => {
    const [invoice, left] = credit.get(n) ?? [7n, 0n];
    return [key.record(lockbox, "Receipt", u64(BigInt(n))).toXDR("base64"), record({ invoice, credit: left, refund_to: customer })];
  }));
  const read = async (books) => {
    const desk = createInvoiceDesk(S, { rpcUrl: "https://offline.invalid" });
    let asked = 0;
    desk.server.getLedgerEntries = async (...keys) => {
      const instance = key.instance(lockbox).toXDR("base64");
      if (keys[0].toXDR("base64") === instance) {
        return { entries: [{ key: keys[0], val: { value: { val: { instance: { storage: [{ key: S.xdr.ScVal.scvVec([S.xdr.ScVal.scvSymbol("Books")]), val: record(books) }] } } } } }] };
      }
      asked += keys.length;
      return { entries: keys.map((k) => ({ key: k, val: { value: { val: entries.get(k.toXDR("base64")) } } })).filter((entry) => entry.val.value.val) };
    };
    return [(await desk.credits({ lockbox, number: 7n })).credits.map((r) => [r.receipt, r.credit]), asked];
  };
  assert.deepEqual(await read({ credits: 28n, receipts: 500n }), [[[301, 20n], [40, 5n]], 500]);
  // Once every unit owed to anyone has been seen, older receipts are not read.
  assert.deepEqual(await read({ credits: 23n, receipts: 500n }), [[[301, 20n]], 200]);
  assert.deepEqual(await read({ credits: 0n, receipts: 500n }), [[], 0]);
  // Nor is there an end to wait for if the network has archived one of them.
  entries.delete(key.record(lockbox, "Receipt", u64(40n)).toXDR("base64"));
  assert.deepEqual(await read({ credits: 28n, receipts: 500n }), [[[301, 20n]], 500]);
});

// A wallet is asked to sign only what `authorisesOnly` has looked at.
test("a transaction that asks its signer for anything beyond the one call is refused", () => {
  const [me, other] = [S.Keypair.random().publicKey(), S.Keypair.random().publicKey()];
  const token = S.Asset.native().contractId(S.Networks.TESTNET), lockbox = S.StrKey.encodeContract(Buffer.alloc(32, 7));
  const addr = (a) => new S.Address(a).toScVal();
  const i128 = (n) => S.nativeToScVal(BigInt(n), { type: "i128" });
  const node = ({ contract, fn, args, inside = [] }) => new S.xdr.SorobanAuthorizedInvocation({
    function: S.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new S.xdr.InvokeContractArgs({
      contractAddress: new S.Address(contract).toScAddress(), functionName: fn, args,
    })),
    subInvocations: inside.map(node),
  });
  const asksFor = (rootInvocation, credentials = S.xdr.SorobanCredentials.sorobanCredentialsSourceAccount()) => new S.xdr.SorobanAuthorizationEntry({ credentials, rootInvocation });
  const asks = (...calls) => ({ result: { auth: calls.map((c) => asksFor(node(c))) } });
  const pay = (to, amount) => ({ contract: token, fn: "transfer", args: [addr(me), addr(to), i128(amount)] });
  const wrong = /something other than what it is for/;

  assert.doesNotThrow(() => authorisesOnly(asks(pay(lockbox, 5)), pay(lockbox, 5)));
  assert.throws(() => authorisesOnly(asks(pay(other, 5)), pay(lockbox, 5)), wrong, "to someone else");
  assert.throws(() => authorisesOnly(asks(pay(lockbox, 6)), pay(lockbox, 5)), wrong, "for more");
  assert.throws(() => authorisesOnly(asks({ ...pay(lockbox, 5), fn: "approve" }), pay(lockbox, 5)), wrong, "another function");
  assert.throws(() => authorisesOnly(asks({ ...pay(lockbox, 5), contract: S.StrKey.encodeContract(Buffer.alloc(32, 8)) }), pay(lockbox, 5)), wrong, "of another token");
  assert.throws(() => authorisesOnly(asks(pay(lockbox, 5), pay(lockbox, 5)), pay(lockbox, 5)), wrong, "twice");
  assert.throws(() => authorisesOnly(asks({ ...pay(lockbox, 5), inside: [pay(other, 1)] }), pay(lockbox, 5)), wrong, "with another inside it");
  assert.throws(() => authorisesOnly(asks(), pay(lockbox, 5)), wrong, "nothing where something was expected");
  // A call that anyone may make asks its signer for nothing at all.
  assert.doesNotThrow(() => authorisesOnly(asks(), null));
  assert.throws(() => authorisesOnly(asks(pay(other, 1)), null), wrong);
  // `cover` pulls its payer's money, so that transfer belongs inside it, and must be there.
  const cover = { contract: lockbox, fn: "cover", args: [addr(me), i128(5)], inside: [pay(lockbox, 5)] };
  assert.doesNotThrow(() => authorisesOnly(asks(cover), cover));
  assert.throws(() => authorisesOnly(asks({ ...cover, inside: [] }), cover), wrong);
  assert.throws(() => authorisesOnly(asks({ ...cover, inside: [pay(other, 5)] }), cover), wrong);

  // The right call, and somebody else has to agree to it: the person is told who, rather than being sent off to sign in vain.
  const theirs = S.xdr.SorobanCredentials.sorobanCredentialsAddress(new S.xdr.SorobanAddressCredentials({
    address: new S.Address(other).toScAddress(), nonce: 1n, signatureExpirationLedger: 100, signature: S.xdr.ScVal.scvVoid(),
  }));
  assert.throws(() => authorisesOnly({ result: { auth: [asksFor(node(pay(lockbox, 5)), theirs)] } }, pay(lockbox, 5)), new RegExp(`Only ${other} can do this`));

  // A new lockbox: the creation of exactly that contract, with nothing in its place and nothing besides.
  const creation = (code, treasury) => new S.TransactionBuilder(new S.Account(me, "0"), { fee: "100", networkPassphrase: S.Networks.TESTNET })
    .addOperation(S.Operation.createCustomContract({ address: new S.Address(me), wasmHash: Buffer.alloc(32, code), salt: Buffer.alloc(32, 1), constructorArgs: [addr(me), addr(treasury)] }))
    .setTimeout(0).build().operations[0].func;
  const asksToCreate = (func) => ({ result: { auth: [asksFor(new S.xdr.SorobanAuthorizedInvocation({
    function: S.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(func.value), subInvocations: [],
  }))] } });
  const creates = creation(1, me);
  assert.doesNotThrow(() => authorisesOnly(asksToCreate(creation(1, me)), { creates }));
  assert.throws(() => authorisesOnly(asksToCreate(creation(2, me)), { creates }), wrong, "with other code");
  assert.throws(() => authorisesOnly(asksToCreate(creation(1, other)), { creates }), wrong, "with another treasury");
  assert.throws(() => authorisesOnly(asks(pay(other, 5)), { creates }), wrong, "a call in its place");
  assert.throws(() => authorisesOnly(asksToCreate(creates), pay(lockbox, 5)), wrong, "and the other way round");
  const call = new S.Contract(lockbox).call("sweep").body.value.hostFunction;
  assert.throws(() => authorisesOnly(asks(pay(other, 5)), { creates: call }), wrong, "what creates nothing is no licence for anything");
});
