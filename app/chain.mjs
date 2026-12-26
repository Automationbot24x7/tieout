// Thin helpers over the Stellar SDK: send a transaction, call a contract,
// read a view, and expect a call to be rejected.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  Account, Address, BASE_FEE, Contract, Keypair, Networks, Operation, SorobanDataBuilder, TransactionBuilder,
  encodeMuxedContractAddress, humanizeEvents, nativeToScVal, rpc, scValToNative,
} from "@stellar/stellar-sdk";
import * as SDK from "@stellar/stellar-sdk";
import { createInvoiceDesk, makeRoom, signer } from "../docs/invoice.js";
import { ledgerKeys, readEntries } from "../docs/ledger.js";
import { ERRORS, UNIT, rpcServer } from "../docs/base.js";

export const RPC_URL = process.env.TIEOUT_RPC ?? "https://soroban-testnet.stellar.org";
export const PASSPHRASE = Networks.TESTNET;
/** A script waits about a minute for a server that does not answer, and says so once. */
let told = false;
const patience = { tries: 20, late: 60, waiting: (n) => {
  if (n < 5 || told) return;
  told = true;
  console.error("  (The testnet server is not answering just now. Asking again for up to a minute.)");
} };
export const server = rpcServer(SDK, RPC_URL, patience);

export const units = (n) => BigInt(n) * UNIT;
export const money = (n) => {
  const s = BigInt(n).toString().padStart(8, "0");
  return `${s.slice(0, -7)}.${s.slice(-7)}`.replace(/\.?0+$/, "");
};

export const addr = (s) => new Address(s).toScVal();
export const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
export const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
export const u32 = (n) => nativeToScVal(Number(n), { type: "u32" });
export const bytes = (b) => nativeToScVal(Buffer.from(b));
export const optionU64 = (n) => (n === null || n === undefined ? nativeToScVal(null) : u64(n));
/** One invoice in a list for `create_many`. `customer` may be a muxed address. */
export const termsOf = (invoice, amount, customer) =>
  nativeToScVal({ invoice: u64(invoice), amount: i128(amount), customer: addr(customer) },
    { type: { invoice: ["symbol", null], amount: ["symbol", null], customer: ["symbol", null] } });
/** A contract's `W` address for sub-account `id`. */
export const muxed = (contract, id) => encodeMuxedContractAddress(contract, BigInt(id).toString());
export const explorerTx = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const explorerContract = (id) => `https://stellar.expert/explorer/testnet/contract/${id}`;

/** A built contract from `wasm/`, where `npm run build` puts them. */
export const wasm = (name) => readFileSync(new URL(`../wasm/${name}.wasm`, import.meta.url));
/** The same, as the pages' modules ask for one. */
export const loadWasm = async (name) => wasm(name);
/** The module an invoice's page uses, for a script. Scripts pay with the faucet's money, so a dear network fee is paid and not asked about. */
export const invoiceDesk = (dear = async () => true) => createInvoiceDesk(SDK, { server, loadWasm, dear });
export const sha256 = (b) => createHash("sha256").update(b).digest();
/** JSON with big integers as strings and byte strings as hex. */
export const json = (v, space) =>
  JSON.stringify(v, (_, x) => {
    if (typeof x === "bigint") return x.toString();
    if (x && x.type === "Buffer" && Array.isArray(x.data)) return Buffer.from(x.data).toString("hex");
    if (x instanceof Uint8Array) return Buffer.from(x).toString("hex");
    return x;
  }, space);

function decodeEvents(res) {
  const raw = res.events?.contractEventsXdr ?? [];
  return humanizeEvents(raw.flat());
}

async function build(kp, ops) {
  const account = await server.getAccount(kp.publicKey());
  const b = new TransactionBuilder(account, { fee: "100000", networkPassphrase: PASSPHRASE });
  for (const op of [ops].flat()) b.addOperation(op);
  return b.setTimeout(180).build();
}

/** A contract call with everything it needs to be signed, prepared as the pages do it. */
async function prepared(tx) {
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  makeRoom(SDK, sim);
  return rpc.assembleTransaction(tx, sim).build();
}

async function submit(tx) {
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`rejected before inclusion: ${json(sent.errorResult ?? sent)}`);
  const res = await server.pollTransaction(sent.hash, { attempts: 90, sleepStrategy: () => 1000 });
  return { hash: sent.hash, res };
}

/**
 * Signs and submits one Soroban operation (or, with `classic`, any classic
 * operations) and waits for the result. `between` is something to do once it
 * is signed and before it is sent. It is then sent once, whatever comes of it.
 */
export async function send(kp, ops, { classic = false, between = null } = {}) {
  // If someone else's transaction lands first and changes more than there is
  // room for, this one fails with no effect. It is then simulated again
  // against the new state, which either refuses it for a real reason or lets
  // it through.
  let hash, res;
  for (let attempt = 1; ; attempt++) {
    let tx = await build(kp, ops);
    if (!classic) tx = await prepared(tx);
    tx.sign(kp);
    await between?.();
    ({ hash, res } = await submit(tx));
    if (res.status === "SUCCESS") break;
    if (classic || between || attempt === 3) throw new Error(`transaction ${hash} ended ${res.status}`);
  }
  return {
    hash,
    ledger: res.ledger,
    fee: BigInt(res.resultXdr?.feeCharged ?? 0),
    value: res.returnValue ? scValToNative(res.returnValue) : undefined,
    events: classic ? [] : decodeEvents(res),
  };
}

export const call = (kp, contract, fn, ...args) => send(kp, new Contract(contract).call(fn, ...args));

/** Reads a contract function by simulation. Nothing is submitted. */
export async function view(source, contract, fn, ...args) {
  const tx = new TransactionBuilder(new Account(source.publicKey(), "0"), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(60).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return scValToNative(sim.result.retval);
}

/**
 * Attempts a call that must be rejected and reports how.
 *
 * Most rejections come from the contract and are caught when the network
 * simulates the call, so no transaction is submitted. A call that fails only
 * because a signature is missing passes simulation; that one is submitted and
 * fails on chain, leaving a transaction hash.
 */
export async function rejected(kp, op, errors = ERRORS) {
  const tx = await build(kp, op);
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    const code = /Error\(Contract, #(\d+)\)/.exec(sim.error)?.[1];
    return { how: "simulation", error: code ? errors[Number(code)] ?? `#${code}` : firstLine(sim.error) };
  }
  const unsigned = rpc.assembleTransaction(tx, sim).build();
  unsigned.sign(kp);
  let outcome;
  try {
    outcome = await submit(unsigned);
  } catch (e) {
    return { how: "submission", error: firstLine(String(e.message ?? e)) };
  }
  if (outcome.res.status === "SUCCESS") throw new Error(`expected a rejection, but ${outcome.hash} succeeded`);
  return { how: "on chain", error: "authorisation failed", hash: outcome.hash };
}

const firstLine = (s) => s.split("\n").find((l) => l.trim())?.trim().slice(0, 160) ?? s;

export const rejectedCall = (kp, contract, fn, ...args) => rejected(kp, new Contract(contract).call(fn, ...args));

/** A key as the pages' modules expect a wallet: an address and something that signs. */
export const walletOf = (kp) => signer(SDK, PASSPHRASE, kp);

/** Uploads a contract's code and returns its hash. */
export async function upload(kp, name) {
  const code = wasm(name);
  await send(kp, Operation.uploadContractWasm({ wasm: code }));
  return sha256(code);
}

/** The hash of a contract's code, uploading it only if the network does not have it. */
export async function codeOnNetwork(kp, name) {
  const hash = sha256(wasm(name));
  const [there] = await readEntries(server, [ledgerKey.code(hash.toString("hex"))]);
  return there ? hash : upload(kp, name);
}

/** The recorded gateway if it is still on testnet, otherwise a new one. */
export async function gatewayOnNetwork(kp, { gateway, gateway_code: code }) {
  const there = await readEntries(server, [ledgerKey.instance(gateway), ledgerKey.code(code)]);
  return there.every(Boolean) ? gateway : (await deploy(kp, await codeOnNetwork(kp, "gateway"))).address;
}

/** New accounts funded by the testnet faucet. */
export async function funded(count) {
  const made = Array.from({ length: count }, () => Keypair.random());
  await Promise.all(made.map((kp) => server.requestAirdrop(kp.publicKey())));
  return made;
}

/** Deploys a contract from uploaded code and returns its address. */
export async function deploy(kp, wasmHash, constructorArgs = []) {
  const r = await send(kp, Operation.createCustomContract({
    address: new Address(kp.publicKey()), wasmHash, constructorArgs,
  }));
  return { address: r.value, hash: r.hash, ledger: r.ledger };
}

// ---- storage lifetimes -----------------------------------------------------------

/** Ledger keys, for reading or extending the lifetime of stored state. */
export const ledgerKey = ledgerKeys(SDK);

/** The ledger each entry lives until, in the order asked; `null` if absent. */
export async function liveUntil(keys) {
  return (await readEntries(server, keys)).map((entry) => entry?.liveUntilLedgerSeq ?? null);
}

/**
 * What the network would charge, in stroops, to keep `keys` alive until
 * `ledgers` from now. Simulated for `source`; nothing is sent.
 */
export async function lifetimeQuote(source, keys, ledgers) {
  const tx = new TransactionBuilder(await server.getAccount(source), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.extendFootprintTtl({ extendTo: ledgers }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly(keys).build())
    .setTimeout(0).build();
  const sim = await server.simulateTransaction(tx);
  if (sim.error) throw new Error(`could not quote a lifetime extension: ${sim.error}`);
  return BigInt(sim.minResourceFee);
}

/** Extends the lifetime of `keys` so each lasts at least `ledgers` more. Anyone may pay for this. */
export async function extendLifetime(kp, keys, ledgers) {
  const account = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(account, { fee: "100000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.extendFootprintTtl({ extendTo: ledgers }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly(keys).build())
    .setTimeout(180).build();
  const ready = await server.prepareTransaction(tx);
  ready.sign(kp);
  const { hash, res } = await submit(ready);
  if (res.status !== "SUCCESS") throw new Error(`extension ${hash} ended ${res.status}`);
  return { hash, ledger: res.ledger, fee: BigInt(res.resultXdr?.feeCharged ?? 0) };
}
