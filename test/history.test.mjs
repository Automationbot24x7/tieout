// Offline checks of what is read from a history server (docs/history.js):
// which transaction created a contract, and with what code.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { NoAnswer, createHistory, deploymentIn } from "../docs/history.js";

const passphrase = S.Networks.TESTNET;
const seller = S.Keypair.random();
const published = "ab".repeat(32), other = "cd".repeat(32);

/** A signed deployment by `seller`, as an account would send it. */
function deployment({ code = published, salt = Buffer.alloc(32, 7), ops = 1 } = {}) {
  const b = new S.TransactionBuilder(new S.Account(seller.publicKey(), "1"), { fee: "100", networkPassphrase: passphrase });
  for (let i = 0; i < ops; i++) {
    b.addOperation(S.Operation.createCustomContract({ address: new S.Address(seller.publicKey()), wasmHash: Buffer.from(code, "hex"), salt, constructorArgs: [] }));
  }
  const tx = b.setTimeout(0).build();
  tx.sign(seller);
  return tx;
}

/** The address, worked out by the SDK rather than by the code under test. */
const addressOf = (salt) => S.StrKey.encodeContract(S.hash(S.xdr.HashIdPreimage.envelopeTypeContractId(new S.xdr.HashIdPreimageContractId({
  networkId: S.hash(Buffer.from(passphrase)),
  contractIdPreimage: S.xdr.ContractIdPreimage.contractIdPreimageFromAddress(new S.xdr.ContractIdPreimageFromAddress({
    address: new S.Address(seller.publicKey()).toScAddress(), salt,
  })),
})).toXDR()));

const hashOf = (tx) => Buffer.from(tx.hash()).toString("hex");

/** A history server holding these transactions, all of them the seller's. */
function historyOf(entries, { down = false } = {}) {
  const asked = [];
  const answer = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
  const fetch = async (url) => {
    const path = url.replace("https://history.example", "");
    asked.push(path);
    if (down) throw new Error("offline");
    const [, hash] = /^\/transactions\/([0-9a-f]+)$/.exec(path) ?? [];
    if (hash) {
      // One that somebody else paid the fee around is found by its own hash and by that of the whole.
      const e = entries.find((x) => (x.as ? [x.as] : [x.tx, x.tx.innerTransaction ?? x.tx].map(hashOf)).includes(hash));
      return e ? answer({ envelope_xdr: e.tx.toXDR(), successful: e.successful ?? true }) : answer({}, 404);
    }
    if (path.startsWith(`/accounts/${seller.publicKey()}/operations`)) {
      return answer({ _embedded: { records: entries.map((x, i) => ({
        type: "invoke_host_function", function: "HostFunctionTypeHostFunctionTypeCreateContractV2",
        transaction_successful: x.said ?? x.successful ?? true, transaction_hash: x.as ?? hashOf(x.tx), paging_token: String(i),
      })) } });
    }
    return answer({}, 404);
  };
  return { asked, past: createHistory(S, { passphrase, horizonUrl: "https://history.example", fetch, pause: 0 }) };
}

test("a deployment's address and code are read from the transaction itself", async () => {
  const salt = Buffer.alloc(32, 7);
  assert.deepEqual(await deploymentIn(S, deployment({ salt }), passphrase), { contract: addressOf(salt), code: published });
  const payment = new S.TransactionBuilder(new S.Account(seller.publicKey(), "1"), { fee: "100", networkPassphrase: passphrase })
    .addOperation(S.Operation.payment({ destination: seller.publicKey(), asset: S.Asset.native(), amount: "1" })).setTimeout(0).build();
  assert.equal(await deploymentIn(S, payment, passphrase), null);
  assert.equal(await deploymentIn(S, deployment({ ops: 2 }), passphrase), null);
  const doing = (func) => new S.TransactionBuilder(new S.Account(seller.publicKey(), "1"), { fee: "100", networkPassphrase: passphrase })
    .addOperation(S.Operation.invokeHostFunction({ func, auth: [] })).setTimeout(0).build();
  const contractIdPreimage = S.xdr.ContractIdPreimage.contractIdPreimageFromAddress(new S.xdr.ContractIdPreimageFromAddress({ address: new S.Address(seller.publicKey()).toScAddress(), salt }));
  // The older way of creating a contract, a contract that runs what another one points it to, and a call that creates nothing.
  const wasm = S.xdr.ContractExecutable.contractExecutableWasm(Buffer.from(published, "hex"));
  const borrowed = S.xdr.ContractExecutable.contractExecutableExternalRef(new S.xdr.ContractExecutableExternalRef({ executableOwner: new S.Address(addressOf(salt)).toScAddress(), tag: "code" }));
  for (const [executable, code] of [[wasm, published], [borrowed, null]]) {
    const func = S.xdr.HostFunction.hostFunctionTypeCreateContract(new S.xdr.CreateContractArgs({ contractIdPreimage, executable }));
    assert.deepEqual(await deploymentIn(S, doing(func), passphrase), { contract: addressOf(salt), code });
  }
  assert.equal(await deploymentIn(S, doing(new S.Contract(addressOf(salt)).call("sweep").body.value.hostFunction), passphrase), null);
});

test("a deployment that somebody else paid the fee for is found by either of its hashes", async () => {
  const contract = addressOf(Buffer.alloc(32, 7)), inner = deployment();
  const whole = S.TransactionBuilder.buildFeeBumpTransaction(S.Keypair.random().publicKey(), "1000", inner, passphrase);
  for (const hint of [hashOf(whole), hashOf(inner)]) {
    assert.deepEqual(await historyOf([{ tx: whole }]).past.creationOf(contract, { hint }), { hash: hint, code: published });
  }
});

test("a server that is busy is asked again, one that refuses is not", async () => {
  const answering = (...statuses) => {
    let asked = 0;
    const fetch = async () => {
      const status = statuses[Math.min(asked++, statuses.length - 1)];
      if (status === "down") throw new Error("fetch failed");
      return { ok: [200, "not JSON"].includes(status), status, json: async () => (status === 200 ? { asked } : JSON.parse("<html>")) };
    };
    return createHistory(S, { passphrase, fetch, pause: 0 }).get("/ledgers?limit=1").then((r) => r.asked, (err) => `${asked}: ${err instanceof NoAnswer} ${err.message}`);
  };
  assert.equal(await answering(404, 429, 500, 503, "down", 200), 6);
  assert.equal(await answering(500), "6: true the history server answered 500 for /ledgers");
  assert.equal(await answering("down"), "6: true the history server could not be read (fetch failed)");
  assert.equal(await answering(400), "1: true the history server answered 400 for /ledgers");
  assert.match(await answering("not JSON"), /^1: true the history server could not be read \(/);
});

test("the transaction that created a contract is found by a hint, or among the seller's own", async () => {
  const contract = addressOf(Buffer.alloc(32, 7));
  const right = deployment(), unrelated = deployment({ salt: Buffer.alloc(32, 9) });
  const want = { hash: hashOf(right), code: published };
  const { past, asked } = historyOf([{ tx: unrelated }, { tx: right }]);
  assert.deepEqual(await past.creationOf(contract, { hint: hashOf(right) }), want);
  assert.equal(asked.length, 1, "a good hint needs one question");
  assert.deepEqual(await past.creationOf(contract, { deployer: seller.publicKey() }), want);
  // A hint is a place to look, not evidence: one for another contract, or for nothing, changes nothing.
  assert.deepEqual(await past.creationOf(contract, { hint: hashOf(unrelated), deployer: seller.publicKey() }), want);
  assert.deepEqual(await past.creationOf(contract, { hint: "00".repeat(32), deployer: seller.publicKey() }), want);
  assert.equal(await past.creationOf(contract, { hint: hashOf(unrelated) }), null);
  assert.equal(await past.creationOf(addressOf(Buffer.alloc(32, 1)), { deployer: seller.publicKey() }), null);
});

test("a deployment that failed proves nothing, so one naming better code cannot be passed off as the real one", async () => {
  const contract = addressOf(Buffer.alloc(32, 7));
  // The contract was created with other code. Sending the published code for
  // the same address afterwards fails, because an address is created once.
  const real = deployment({ code: other }), later = deployment({ code: published });
  const { past } = historyOf([{ tx: real }, { tx: later, successful: false }]);
  assert.deepEqual(await past.creationOf(contract, { hint: hashOf(later), deployer: seller.publicKey() }), { hash: hashOf(real), code: other });
  assert.equal(await past.creationOf(contract, { hint: hashOf(later) }), null);
  // Nor if the list of what the seller did has it that it went through.
  const listed = historyOf([{ tx: later, successful: false, said: true }]);
  assert.equal(await listed.past.creationOf(contract, { deployer: seller.publicKey() }), null);
});

test("a server that swaps one transaction for another is noticed, and one that cannot be asked is not an answer", async () => {
  const contract = addressOf(Buffer.alloc(32, 7));
  const swapped = historyOf([{ tx: deployment(), as: "11".repeat(32) }]);
  await assert.rejects(swapped.past.transaction("11".repeat(32)), /different transaction/);
  await assert.rejects(swapped.past.creationOf(contract, { hint: "11".repeat(32) }), NoAnswer);
  await assert.rejects(historyOf([], { down: true }).past.creationOf(contract, { deployer: seller.publicKey() }), NoAnswer);
});

test("a transaction that was named and could not be read is not passed over in silence", async () => {
  const contract = addressOf(Buffer.alloc(32, 7)), hint = "00".repeat(32);
  const right = deployment();
  // The seller's own transactions have the answer, so what happened to the hint does not matter.
  assert.equal((await historyOf([{ tx: right }]).past.creationOf(contract, { hint, deployer: seller.publicKey() })).hash, hashOf(right));
  // They do not: then this is not "there is no such transaction" but "it could not be read".
  await assert.rejects(historyOf([]).past.creationOf(contract, { hint, deployer: seller.publicKey() }), (err) => err instanceof NoAnswer && /answered 404/.test(err.message));
});

test("a server that is slow, or sends something else, gives no answer rather than a wrong one", async () => {
  const contract = addressOf(Buffer.alloc(32, 7));
  const asking = (fetch) => createHistory(S, { passphrase, horizonUrl: "https://history.example", fetch, pause: 0, patience: 30 })
    .creationOf(contract, { deployer: seller.publicKey() });
  const awake = setTimeout(() => {}, 10_000);
  await assert.rejects(asking((_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))), NoAnswer);
  clearTimeout(awake);
  await assert.rejects(asking(async () => ({ ok: true, json: async () => JSON.parse("<html>") })), NoAnswer);
  await assert.rejects(asking(async () => ({ ok: true, json: async () => ({}) })), NoAnswer);
  // Garbage where a transaction should be.
  const records = [{ type: "invoke_host_function", function: "HostFunctionTypeHostFunctionTypeCreateContractV2", transaction_successful: true, transaction_hash: "22".repeat(32), paging_token: "1" }];
  await assert.rejects(asking(async (url) => ({ ok: true, json: async () => (url.includes("/operations") ? { _embedded: { records } } : { envelope_xdr: "AAAA", successful: true }) })), NoAnswer);
});

test("a seller's first thousand operations are searched, and one with more is told so rather than that there is nothing to find", async () => {
  const contract = addressOf(Buffer.alloc(32, 7)), created = deployment(), asked = [];
  const op = (more) => ({ type: "invoke_host_function", function: "HostFunctionTypeHostFunctionTypeCreateContractV2", transaction_successful: true, transaction_hash: "33".repeat(32), ...more });
  /** What somebody does before opening a lockbox: payments, calls, deployments that failed. */
  const usual = [op({ type: "payment", function: undefined }), op({ function: "HostFunctionTypeHostFunctionTypeInvokeContract" }), op({ function: undefined }), op({ transaction_successful: false })];
  const searching = (total, at) => {
    asked.length = 0;
    const all = Array.from({ length: total }, (_, i) => ({ ...(i === at ? op({ transaction_hash: hashOf(created) }) : usual[i % usual.length]), paging_token: String(i) }));
    const fetch = async (url) => {
      asked.push(url.replace("https://horizon-testnet.stellar.org", "").replace(seller.publicKey(), "G"));
      const { searchParams } = new URL(url), from = searchParams.has("cursor") ? Number(searchParams.get("cursor")) + 1 : 0;
      return { ok: true, json: async () => (url.includes("/transactions/") ? { envelope_xdr: created.toXDR(), successful: true } : { _embedded: { records: all.slice(from, from + 200) } }) };
    };
    return createHistory(S, { passphrase, fetch, pause: 0 }).creationOf(contract, { deployer: seller.publicKey() });
  };
  const page = (cursor = "") => `/accounts/G/operations?order=asc&limit=200${cursor}`;
  assert.deepEqual(await searching(450, 401), { hash: hashOf(created), code: published });
  assert.deepEqual(asked, [page(), page("&cursor=199"), page("&cursor=399"), `/transactions/${hashOf(created)}`], "only what can be it is read");
  assert.equal((await searching(1000, 999)).code, published);
  assert.equal(await searching(999), null);
  await assert.rejects(searching(5000), /more than a thousand things/);
  assert.equal(asked.length, 5);
  // A seller can be a contract, which sends no transactions of its own.
  asked.length = 0;
  assert.equal(await createHistory(S, { passphrase, fetch: async (url) => asked.push(url), pause: 0 }).creationOf(contract, { deployer: contract }), null);
  assert.deepEqual(asked, []);
});

// What makes the first deployment settle everything after it: a contract
// replaces its own code by asking the network to, and these never can.
test("no published contract is able to replace its own code", () => {
  const importsOf = (name) => WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(new URL(`../wasm/${name}.wasm`, import.meta.url))))
    .map((i) => `${i.module}.${i.name}`);
  // In the network's interface, soroban-env-common's env.json: update_current_contract_wasm
  // is l.6 and update_current_contract_executable_ref is l.j. There is no third.
  const replaces = ["l.6", "l.j"];
  for (const name of ["tieout", "collector", "gateway", "pooled_payer"]) {
    assert.deepEqual(importsOf(name).filter((i) => replaces.includes(i)), [], name);
  }
  assert.ok(importsOf("lookalike").includes("l.6"), "the look-alike can, which shows the names are right");
});
