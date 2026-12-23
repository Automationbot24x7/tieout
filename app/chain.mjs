// Thin helpers over the Stellar SDK: send a transaction, call a contract,
// read a view, and expect a call to be rejected.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  Address, BASE_FEE, Contract, Networks, Operation, SorobanDataBuilder, TransactionBuilder,
  encodeMuxedContractAddress, humanizeEvents, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { patient } from "../docs/playground.js";

export const RPC_URL = process.env.TIEOUT_RPC ?? "https://soroban-testnet.stellar.org";
export const PASSPHRASE = Networks.TESTNET;
export const server = patient(new rpc.Server(RPC_URL));

/** Seven decimals, like every Stellar asset. */
export const UNIT = 10_000_000n;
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
/** A contract's `W` address for sub-account `id`. */
export const muxed = (contract, id) => encodeMuxedContractAddress(contract, BigInt(id).toString());
export const explorerTx = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const explorerContract = (id) => `https://stellar.expert/explorer/testnet/contract/${id}`;

/** A built contract from `wasm/`, where `npm run build` puts them. */
export const wasm = (name) => readFileSync(new URL(`../wasm/${name}.wasm`, import.meta.url));
export const sha256 = (b) => createHash("sha256").update(b).digest();
/** JSON with big integers as strings and byte strings as hex. */
export const json = (v, space) =>
  JSON.stringify(v, (_, x) => {
    if (typeof x === "bigint") return x.toString();
    if (x && x.type === "Buffer" && Array.isArray(x.data)) return Buffer.from(x.data).toString("hex");
    if (x instanceof Uint8Array) return Buffer.from(x).toString("hex");
    return x;
  }, space);

/** The contract's error names, by code. Mirrors `Error` in contracts/tieout/src/types.rs. */
export const ERRORS = [
  null, "InvoiceExists", "InvoiceNotFound", "InvalidAmount", "InvalidAddress", "NothingToCollect",
  "NothingToSweep", "ReceiptNotFound", "NotAuthorized", "WrongRecipient", "NoCredit", "RequestUsed",
  "Shortfall", "ProposalExists", "ProposalNotFound", "EvidenceUsed", "ExceedsParked", "NothingDue",
  "ProposalsPending", "TooMany", "InvoiceNotOpen", "WrongToken", "NoShortfall",
  "ProposalChanged",
];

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

async function submit(tx) {
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`rejected before inclusion: ${json(sent.errorResult ?? sent)}`);
  const res = await server.pollTransaction(sent.hash, { attempts: 90, sleepStrategy: () => 1000 });
  return { hash: sent.hash, res };
}

/**
 * Signs and submits one Soroban operation (or, with `classic`, any classic
 * operations) and waits for the result.
 */
export async function send(kp, ops, { classic = false } = {}) {
  // A contract call names the ledger entries it will touch when it is
  // simulated. If someone else's transaction lands first and changes which
  // entries those are (the next receipt number, for one), this one fails
  // with no effect. It is then simulated again against the new state, which
  // either refuses it for a real reason or lets it through.
  let hash, res;
  for (let attempt = 1; ; attempt++) {
    let tx = await build(kp, ops);
    if (!classic) tx = await server.prepareTransaction(tx);
    tx.sign(kp);
    ({ hash, res } = await submit(tx));
    if (res.status === "SUCCESS") break;
    if (classic || attempt === 3) throw new Error(`transaction ${hash} ended ${res.status}`);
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
  const account = await server.getAccount(source.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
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
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(kp);
  let outcome;
  try {
    outcome = await submit(prepared);
  } catch (e) {
    return { how: "submission", error: firstLine(String(e.message ?? e)) };
  }
  if (outcome.res.status === "SUCCESS") throw new Error(`expected a rejection, but ${outcome.hash} succeeded`);
  return { how: "on chain", error: "authorisation failed", hash: outcome.hash };
}

const firstLine = (s) => s.split("\n").find((l) => l.trim())?.trim().slice(0, 160) ?? s;

export const rejectedCall = (kp, contract, fn, ...args) => rejected(kp, new Contract(contract).call(fn, ...args));

/** A key as the pages' modules expect a wallet: an address and something that signs. */
export const walletOf = (kp) => ({
  address: kp.publicKey(),
  sign: async (envelope) => {
    const tx = TransactionBuilder.fromXDR(envelope, PASSPHRASE);
    tx.sign(kp);
    return tx.toXDR();
  },
});

/** Uploads a contract's code and returns its hash. */
export async function upload(kp, name) {
  const code = wasm(name);
  await send(kp, Operation.uploadContractWasm({ wasm: code }));
  return sha256(code);
}

/** Deploys a contract from uploaded code and returns its address. */
export async function deploy(kp, wasmHash, constructorArgs = []) {
  const r = await send(kp, Operation.createCustomContract({
    address: new Address(kp.publicKey()), wasmHash, constructorArgs,
  }));
  return { address: r.value, hash: r.hash, ledger: r.ledger };
}

/** Every event a contract emitted from `startLedger` on, decoded. */
export async function eventsOf(contract, startLedger) {
  const out = [];
  let request = { startLedger, filters: [{ type: "contract", contractIds: [contract] }], limit: 200 };
  for (;;) {
    const page = await server.getEvents(request);
    for (const ev of page.events) {
      out.push({
        id: ev.id,
        ledger: ev.ledger,
        tx: ev.txHash,
        topics: ev.topic.map((t) => scValToNative(t)),
        data: scValToNative(ev.value),
      });
    }
    if (page.events.length < 200) break;
    request = { cursor: page.cursor, filters: request.filters, limit: 200 };
  }
  // The same event can be served twice across pages; its ID is unique.
  return [...new Map(out.map((e) => [e.id, e])).values()];
}

// ---- storage lifetimes -----------------------------------------------------------

const persistent = () => xdr.ContractDataDurability.fromName("persistent");
const dataKey = (contract, key) =>
  xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(contract).toScAddress(), key, durability: persistent(),
  }));

/** Ledger keys, for reading or extending the lifetime of stored state. */
export const ledgerKey = {
  /** A contract's instance (and with it, its instance storage). */
  instance: (contract) => dataKey(contract, xdr.ScVal.scvLedgerKeyContractInstance()),
  /** Uploaded contract code, by hash. */
  code: (hash) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") })),
  /** One of the lockbox's records, e.g. `record(lockbox, "Invoice", u64(1))`. */
  record: (contract, name, ...parts) => dataKey(contract, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...parts])),
  /** A contract's balance of a Stellar asset. */
  balance: (token, holder) => dataKey(token, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), addr(holder)])),
};

/** The ledger each entry lives until, in the order asked; `null` if absent. */
export async function liveUntil(keys) {
  const found = new Map();
  for (let i = 0; i < keys.length; i += 100) {
    const res = await server.getLedgerEntries(...keys.slice(i, i + 100));
    for (const e of res.entries) found.set(e.key.toXDR("base64"), e.liveUntilLedgerSeq ?? null);
  }
  return keys.map((k) => found.get(k.toXDR("base64")) ?? null);
}

/** Extends the lifetime of `keys` so each lasts at least `ledgers` more. Anyone may pay for this. */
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

export async function extendLifetime(kp, keys, ledgers) {
  const account = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(account, { fee: "100000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.extendFootprintTtl({ extendTo: ledgers }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly(keys).build())
    .setTimeout(180).build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(kp);
  const { hash, res } = await submit(prepared);
  if (res.status !== "SUCCESS") throw new Error(`extension ${hash} ended ${res.status}`);
  return { hash, ledger: res.ledger, fee: BigInt(res.resultXdr?.feeCharged ?? 0) };
}
