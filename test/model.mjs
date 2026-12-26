// A network in memory, for running the seller's desk and its page with nothing
// to connect to: Stellar assets, lockboxes, and the gateway.
//
// It stands in for the RPC server and the history server, and for nothing
// else. Transactions are prepared, vetted, signed, sent and read back by the
// code that does it on testnet. The lockbox here is contracts/tieout/src/lib.rs written a second
// time, in JavaScript; `npm run seller` compares the desk with the real one.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as S from "@stellar/stellar-sdk";
import { contractAddress, invoiceAddress, i128 as bytesOf16, u64 as bytesOf8 } from "../app/address.mjs";
import { createHistory } from "../docs/history.js";
import { createInvoiceDesk } from "../docs/invoice.js";
import { fromHex, hex, ledgerKeys, plain } from "../docs/ledger.js";
import { GATEWAY_ERRORS } from "../docs/payin.js";
import { ERRORS, UNIT, rpcServer } from "../docs/base.js";

const passphrase = S.Networks.TESTNET;
/** Keys, accounts and contract addresses by number. */
export const keyOf = (n) => S.Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
export const G = (n) => keyOf(n).publicKey();
export const C = (n) => S.StrKey.encodeContract(Buffer.alloc(32, n));

export const loadWasm = async (name) => new Uint8Array(readFileSync(new URL(`../wasm/${name}.wasm`, import.meta.url)));
const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest("hex");
export const [LOCKBOX_CODE, COLLECTOR_CODE, GATEWAY_CODE] = ["tieout", "collector", "gateway"].map((name) => sha256(readFileSync(new URL(`../wasm/${name}.wasm`, import.meta.url))));

// ---- values, as contracts write them ---------------------------------------------------

const at = ledgerKeys(S);
const symbol = (text) => S.nativeToScVal(text, { type: "symbol" });
const [u32, u64, i128] = [["u32", Number], ["u64", BigInt], ["i128", BigInt]].map(([type, as]) => (n) => S.nativeToScVal(as(n), { type }));
const addr = (address) => new S.Address(address).toScVal();
const bytes = (text) => S.nativeToScVal(fromHex(text));
const list = (items) => S.xdr.ScVal.scvVec(items);
const none = S.xdr.ScVal.scvVoid();
const option = (value, as) => (value === null || value === undefined ? none : as(value));
const variant = (name, ...more) => list([symbol(name), ...more]);
/** How a receipt came about, as the contract writes it: `[name]`, or for released money the transfer it came by as well. */
const railOf = ([name, tx, index]) => (name === "Released" ? variant(name, bytes(tx), u32(index)) : variant(name));
const struct = (fields) => S.xdr.ScVal.scvMap(Object.keys(fields).sort().map((name) => new S.xdr.ScMapEntry({ key: symbol(name), val: fields[name] })));

/** An address that can carry a customer number, as the contract takes it apart. */
function parts(address) {
  if (S.StrKey.isValidMuxedContract(address)) {
    const raw = Buffer.from(S.StrKey.decodeMuxedContract(address));
    return { address: S.StrKey.encodeContract(raw.subarray(0, 32)), id: raw.readBigUInt64BE(32) };
  }
  if (!S.StrKey.isValidMed25519PublicKey(address)) return { address, id: null };
  const muxed = S.MuxedAccount.fromAddress(address, "0");
  return { address: muxed.baseAccount().accountId(), id: BigInt(muxed.id()) };
}

/** What a record is found under, and how it is written there. */
const RECORDS = {
  Invoice: { by: [u64], as: (v) => struct({
    amount: i128(v.amount), paid: i128(v.paid), credited: i128(v.credited), customer: addr(v.customer), customer_id: option(v.customer_id, u64), status: variant(v.status), collector: S.nativeToScVal(v.collector === true),
  }) },
  Invoices: { by: [u32], as: (page) => list(page.map(u64)) },
  Receipt: { by: [u64], as: (v) => struct({
    invoice: u64(v.invoice), rail: railOf(v.rail), amount: i128(v.amount), applied: i128(v.applied), credit: i128(v.credit), refund_to: addr(v.refund_to), refund_id: option(v.refund_id, u64),
  }) },
  Snapshot: { by: [u32], as: (v) => struct({
    period: u32(v.period), ledger: u32(v.ledger), timestamp: u64(v.timestamp), applied: i128(v.applied), credits: i128(v.credits), parked: i128(v.parked), swept: i128(v.swept), given_back: i128(v.given_back),
    entries: u64(v.entries), receipts: u64(v.receipts), invoices: u64(v.invoices), journal: bytes(v.journal),
  }) },
  Journal: { by: [u32], as: bytes },
  Proposals: { by: [], as: (waiting) => list(waiting.map((p) => struct({ tx: bytes(p.tx), index: u32(p.index), invoice: u64(p.invoice), amount: i128(p.amount) }))) },
  Released: { by: [bytes, u32], as: i128 },
  Request: { by: [u64, addr, u64], as: S.nativeToScVal },
};
const asBooks = ({ journal, period, entries, receipts, invoices, ...sums }) => struct({
  ...Object.fromEntries(Object.entries(sums).map(([name, n]) => [name, i128(n)])),
  entries: u64(entries), receipts: u64(receipts), invoices: u64(invoices), journal: bytes(journal), period: u32(period),
});
const data = (val) => ({ value: { val } });
/** A contract that keeps nothing in its instance has no list there, not an empty one. */
const instance = (executable, storage) => data({ instance: { executable, storage: Object.keys(storage).length === 0 ? null : Object.entries(storage).map(([name, val]) => ({ key: list([symbol(name)]), val })) } });
const holding = (v) => data(struct({ amount: i128(v.amount), authorized: S.nativeToScVal(v.authorized), clawback: S.nativeToScVal(true) }));
const asRoute = (r) => struct({ token: addr(r.token), to: addr(r.to), floor: i128(r.floor), expires: u32(r.expires) });
const account = (v) => ({ account: { balance: String(v.amount), seq_num: String(v.sequence), thresholds: v.thresholds, signers: v.signers, flags: v.flags } });
/** How many bytes an entry takes, as the network counts them. What is around a contract's own data is about a hundred, and so is any other entry. */
const sizeOf = ({ value }) => {
  const kept = value?.val.instance ? (value.val.instance.storage ?? []).flatMap(({ key, val }) => [key, val]) : [value?.val ?? []].flat();
  return kept.reduce((sum, val) => sum + val.toXDR().length, 100);
};
/** The largest approval, and how many ledgers one can live. */
const [WHOLE, LONGEST] = [(1n << 127n) - 1n, 3_110_400];
const trustline = (v) => ({ trustline: { balance: String(v.amount), limit: String(v.limit), flags: v.authorized ? 1 : 0 } });

/** An error a contract ends a call with. Without a number: there is no such contract. */
class Refusal extends Error {
  constructor(contract, number) {
    super(`HostError: Error(${number === null ? "Storage, MissingValue" : `Contract, #${number}`})`);
    Object.assign(this, { contract, number });
  }
}
export const invocation = (contract, name, args, inside = []) => new S.xdr.SorobanAuthorizedInvocation({
  function: S.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new S.xdr.InvokeContractArgs({
    contractAddress: new S.Address(contract).toScAddress(), functionName: name, args,
  })),
  subInvocations: inside,
});

// ---- the network -----------------------------------------------------------------------

export class Network {
  /** With an `issuer` the lockboxes' currency is an asset of theirs, TUSD. Without one it is XLM. */
  constructor({ issuer = null, ledger = 1_000_000 } = {}) {
    /** Transactions go into this ledger until it is closed. What servers know of is the one before. */
    this.ledger = ledger;
    this.issuer = issuer;
    this.asset = issuer ? new S.Asset("TUSD", issuer) : S.Asset.native();
    this.token = this.asset.contractId(passphrase);
    /** Assets by the address of their contract. What moves or holds one is told which; if it is not, it is the lockboxes' own. */
    this.assets = new Map([[this.token, this.asset]]);
    this.gateway = C(201);
    this.lockboxes = new Map();
    this.records = new Map();
    this.events = [];
    /** Every transfer into a lockbox and what it was: what the desk has to find out. */
    this.inbound = [];
    /** The transactions that got into a ledger, by hash, and which of them another one paid the fee for. */
    [this.results, this.wrapped] = [new Map(), new Map()];
    /** The entries a contract call has looked at and written so far. */
    this.touched = null;
    [this.count, this.order, this.asked] = [0, 0, 0];
    // What a test can make go wrong: a question that is not answered, a server that is some ledgers behind, one that gives up on a search this wide, an answer that takes until this is done.
    [this.failing, this.behind, this.widest, this.holding] = [() => false, () => 0, Infinity, () => {}];

    this.put(at.instance(this.token), {}, () => instance("stellar_asset", {}));
    this.put(at.instance(this.gateway), {}, () => instance({ wasm: GATEWAY_CODE }, {}));
    // Kept for as long as the contract pays for: 120 days.
    for (const code of [LOCKBOX_CODE, COLLECTOR_CODE]) this.put(at.code(code), {}, () => ({}), this.ledger + 2_073_600);
    this.setting("configSettingScpTiming", { scp_timing: { ledger_target_close_time_milliseconds: 5000 } });
    this.setting("configSettingStateArchival", { state_archival: { max_entry_ttl: LONGEST } });
    if (issuer) this.fund(issuer);
    this.close();
  }
  /** The same network after a reset: it has never seen the contracts' code, and nobody has used the currency from a contract. */
  wiped() {
    for (const key of [at.code(LOCKBOX_CODE), at.code(COLLECTOR_CODE), at.instance(this.token)]) this.records.delete(key.toXDR("base64"));
    return this;
  }
  close(ledgers = 1) {
    this.ledger += ledgers;
    this.order = 0;
  }

  setting(name, value) { this.put(S.xdr.LedgerKey.configSetting(new S.xdr.LedgerKeyConfigSetting({ configSettingId: S.xdr.ConfigSettingId[name] })), value, (config_setting) => ({ config_setting })); }

  // ---- what is stored, and what was
  get(key) {
    const id = key.toXDR("base64"), { value, until } = this.records.get(id) ?? {};
    this.touched?.read.set(id, key);
    return until >= this.ledger ? value : undefined;
  }
  put(key, value, as, until = Infinity) {
    const id = key.toXDR("base64"), last = this.records.get(id);
    if (this.touched && !this.touched.written.has(id)) this.touched.written.set(id, { key, type: last ? "updated" : "created" });
    this.records.set(id, { value, as, until, since: this.ledger, before: last?.since === this.ledger ? last.before : last });
  }
  /** What a server that has got to `ledger` finds under a key. */
  entry(key, ledger) {
    let record = this.records.get(key.toXDR("base64"));
    while (record?.since > ledger) record = record.before;
    return record && record.value !== undefined && record.until >= ledger ? [{ key, val: record.as(record.value), lastModifiedLedgerSeq: record.since, liveUntilLedgerSeq: record.until }] : [];
  }

  /** Does all of `work` in one transaction, or none of it. */
  transaction(work, hash = sha256(`transaction ${++this.count}`), { keep = true } = {}) {
    const before = { records: new Map(this.records), lockboxes: new Map(this.lockboxes), tx: this.tx }, [events, inbound] = [this.events.length, this.inbound.length];
    this.tx = { hash, order: ++this.order, published: 0 };
    let done = false;
    try {
      const value = work();
      done = keep;
      return { hash, value };
    } finally {
      if (!done) {
        Object.assign(this, before);
        [this.events.length, this.inbound.length] = [events, inbound];
      }
    }
  }
  publish(contract, topics, value) {
    const id = `${((BigInt(this.ledger) << 32n) | (BigInt(this.tx.order) << 12n) | 1n).toString().padStart(19, "0")}-${String(this.tx.published++).padStart(10, "0")}`;
    this.events.push({ id, ledger: this.ledger, txHash: this.tx.hash, contract, topic: topics, value });
  }

  // ---- the asset and its contract
  /** Has a contract run something else from now on, as its own code can have it do, or something run where there was nothing. */
  runs(contract, executable) {
    const { value, as } = this.records.get(at.instance(contract).toXDR("base64")) ?? { value: {}, as: () => instance(executable, {}) };
    this.put(at.instance(contract), value, (v) => { const entry = as(v); entry.value.val.instance.executable = executable; return entry; });
  }
  /** Puts the contract of another asset on the network, and returns its address. */
  another(asset) {
    const token = asset.contractId(passphrase);
    this.assets.set(token, asset);
    this.put(at.instance(token), {}, () => instance("stellar_asset", {}));
    return token;
  }
  /** Where what an address holds is written: a contract's with the token, an account's in its own entry, or in its trustline. */
  place(who, token = this.token) {
    const asset = this.assets.get(token);
    return who.startsWith("C") ? at.balance(token, who) : asset.isNative() ? at.account(who) : at.trustline(who, asset);
  }
  held(who, token = this.token) { return who === this.assets.get(token).getIssuer() ? (1n << 63n) - 1n : this.get(this.place(who, token))?.amount ?? 0n; }
  /** What the token says somebody holds. It does not say zero for an account that is not there, or cannot hold the asset: it refuses. */
  balance(who) {
    if (!who.startsWith("C") && who !== this.issuer && !this.get(this.place(who))) throw new Refusal(this.token, this.issuer ? 13 : 6);
    return this.held(who);
  }
  hold(who, change, token) {
    const place = this.place(who, token), native = this.assets.get(token).isNative(), is = this.get(place), contract = who.startsWith("C"), refuse = (n) => { throw new Refusal(token, n); };
    if (!is && !contract) refuse(native ? 6 : 13);
    if (is?.authorized === false) refuse(11);
    const amount = (is?.amount ?? 0n) + change;
    if (amount < 0n) refuse(10);
    this.put(place, { authorized: true, ...is, amount }, contract ? holding : native ? account : trustline);
  }
  /** `kind` is what a transfer into a lockbox is for, which nothing on the network says. */
  transfer(from, to, amount, { id = null, kind = "stray", token = this.token } = {}) {
    const issuer = this.assets.get(token).getIssuer(), asset = S.nativeToScVal(this.assets.get(token).toString());
    if (from !== issuer) this.hold(from, -amount, token);
    if (to !== issuer) this.hold(to, amount, token);
    this.publish(token, from === issuer ? [symbol("mint"), addr(to), asset] : [symbol("transfer"), addr(from), addr(to), asset],
      id === null ? i128(amount) : struct({ amount: i128(amount), to_muxed_id: u64(id) }));
    if (token === this.token && this.lockboxes.has(to)) {
      this.inbound.push({ ledger: this.ledger, tx: this.tx.hash, index: this.inbound.filter((t) => t.tx === this.tx.hash && t.to === to).length, to, from, amount, reference: id === null ? null : String(id), kind });
    }
  }
  send(from, to, amount, options) { return this.transaction(() => this.transfer(from, to, amount, options)); }
  clawback(from, amount) {
    return this.transaction(() => {
      this.hold(from, -amount, this.token);
      this.publish(this.token, [symbol("clawback"), addr(from), S.nativeToScVal("asset")], i128(amount));
    });
  }
  /** Somebody gives up their trustline and, to `merge` it into another, their account. */
  leave(who, { merge = false } = {}) {
    if (this.issuer) this.put(at.trustline(who, this.asset), undefined, trustline);
    if (merge) this.put(at.account(who), undefined, account);
  }
  authorise(who, authorized) { this.put(this.place(who), { amount: 0n, ...this.get(this.place(who)), authorized }, who.startsWith("C") ? holding : trustline); }

  /** Whether an account's own key signed a transaction, or the account names that very transaction as a signer. */
  signs(who, tx) {
    const { thresholds = "01", signers = [] } = this.get(at.account(who)) ?? {};
    return signers.some((s) => s.key === S.StrKey.encodePreAuthTx(tx.hash()))
      || (thresholds.slice(0, 2) !== "00" && tx.signatures.some((s) => S.Keypair.fromPublicKey(who).verify(tx.hash(), s.signature)));
  }
  /** An account with money in it. `signers` and `weight` say who can sign for it: by default its own key. */
  fund(address, { amount = 1_000_000n * UNIT, limit = (1n << 63n) - 1n, signers = [], weight = 1, flags = 0 } = {}) {
    const { sequence = 0n } = this.get(at.account(address)) ?? {};
    this.put(at.account(address), { amount: this.issuer ? 10_000n * UNIT : amount, sequence, thresholds: `0${weight}000000`, signers, flags }, account);
    if (this.issuer && address !== this.issuer && limit !== null) this.put(at.trustline(address, this.asset), { amount, limit, authorized: true }, trustline);
  }

  /** Has an account ask for a memo with every payment, which is by saying "1", or say something else there, or nothing. */
  wantsMemo(who, said = "1") { this.put(at.memoRequired(who), said ? hex(Buffer.from(said)) : undefined, (data_value) => ({ data: { data_value } })); }

  // ---- pay-in accounts, and the gateway
  /** A pay-in account for an invoice's address, there all at once. Those docs/payin.js makes have no signer and let the gateway move whatever is in them; one made to deceive may differ. */
  payIn(address, to, { life = 1_500_000, approved = true, token = this.token, ...who } = {}) {
    return this.transaction(() => {
      this.fund(address, { amount: this.issuer ? 0n : 2n * UNIT, weight: 0, ...who });
      this.route(address, to, this.ledger + life, approved, token);
    });
  }
  route(address, to, expires, approved = true, token = this.token) {
    const allowance = at.temporary(this.token, "Allowance", struct({ from: addr(address), spender: addr(this.gateway) }));
    if (approved) this.put(allowance, approved === true ? WHOLE : approved, (n) => data(struct({ amount: i128(n), live_until_ledger: u32(expires) })), expires);
    const route = { token, to, floor: this.held(address), expires };
    this.put(at.temporary(this.gateway, "Route", addr(address)), route, (r) => data(asRoute(r)), expires);
    this.put(at.temporary(this.gateway, "Latest", addr(to)), address, (a) => data(addr(a)), expires);
    this.publish(this.gateway, [symbol("opened"), addr(address), addr(to)], struct({ token: addr(token), expires: u32(expires) }));
    return asRoute(route);
  }
  open(address, token, to, expires) {
    if ([address, this.gateway].includes(to)) throw new Refusal(this.gateway, GATEWAY_ERRORS.indexOf("InvalidDestination"));
    if (this.get(at.temporary(this.gateway, "Route", addr(address)))) throw new Refusal(this.gateway, GATEWAY_ERRORS.indexOf("RouteExists"));
    if (token !== this.token) throw new Error("the model has one token");
    if (expires < this.ledger || expires >= this.ledger + LONGEST) throw new Refusal(this.token, 9);
    this.balance(address);
    return this.route(address, to, expires);
  }
  forward(address) {
    const refuse = (name) => { throw new Refusal(this.gateway, GATEWAY_ERRORS.indexOf(name)); };
    const route = this.get(at.temporary(this.gateway, "Route", addr(address)));
    if (!route) refuse("NoRoute");
    if (this.ledger > route.expires) refuse("Expired");
    const amount = this.held(address) - route.floor;
    if (amount <= 0n) refuse("NothingToForward");
    this.transfer(address, route.to, amount);
    this.publish(this.gateway, [symbol("forwarded"), addr(address), addr(route.to)], i128(amount));
    return i128(amount);
  }

  // ---- calls
  /** One call, in a transaction of its own. */
  call(contract, name, ...args) { return this.transaction(() => this.run(contract, name, args)); }
  run(contract, name, args) {
    if (this.lockboxes.has(contract)) return this.lockboxes.get(contract)[name](...args);
    if (!this.get(at.instance(contract))) throw new Refusal(contract, null);
    const answer = contract === this.gateway ? {
      open: (...it) => this.open(...it),
      forward: (who) => this.forward(who),
      route: (who) => option(this.get(at.temporary(this.gateway, "Route", addr(who))), asRoute),
      latest: (to) => option(this.get(at.temporary(this.gateway, "Latest", addr(to))), addr),
    }[name] : contract === this.token && {
      transfer: (...it) => this.transfer(...it) ?? none,
      name: () => S.nativeToScVal(this.asset.toString()),
      balance: (who) => i128(this.balance(who)),
      authorized: (who) => S.nativeToScVal(this.get(this.place(who))?.authorized ?? true),
      allowance: (from, spender) => i128(this.get(at.temporary(this.token, "Allowance", struct({ from: addr(from), spender: addr(spender) }))) ?? 0n),
    }[name];
    if (!answer) throw new Error(`the model has no ${name} at ${contract}`);
    return answer(...args);
  }
  /** What an operation other than a contract call does, for `who`. */
  classic(op, who) {
    const refuse = (why) => { throw new Refusal(this.token, why); }, units = (text) => BigInt(text.replace(".", "")), is = this.get(at.account(who));
    return {
      createAccount: () => {
        if (this.get(at.account(op.destination))) refuse("the account exists");
        this.put(at.account(who), { ...is, amount: is.amount - units(op.startingBalance) }, account);
        this.put(at.account(op.destination), { amount: units(op.startingBalance), sequence: BigInt(this.ledger) << 32n, thresholds: "01000000", signers: [], flags: 0 }, account);
      },
      changeTrust: () => this.put(at.trustline(who, op.line), { amount: 0n, limit: units(op.limit), authorized: true }, trustline),
      setOptions: () => {
        const thresholds = [op.masterWeight, op.lowThreshold, op.medThreshold, op.highThreshold].map((n, i) => (n === undefined ? is.thresholds.slice(2 * i, 2 * i + 2) : `0${n}`)).join("");
        this.put(at.account(who), { ...is, thresholds, signers: [...is.signers, { key: S.StrKey.encodePreAuthTx(op.signer.preAuthTx), weight: op.signer.weight }] }, account);
      },
      payment: () => {
        if (!op.asset.equals(this.asset) || !this.get(at.account(op.destination))) refuse("nothing there can take it");
        this.transfer(who, op.destination, units(op.amount));
      },
    }[op.type]();
  }
  /** What a transaction does, who has to agree to it, and what that covers. */
  act(tx) {
    const [op] = tx.operations;
    if (op.type !== "invokeHostFunction") return { work: () => tx.operations.forEach((o) => this.classic(o, o.source ?? tx.source)) };
    const { invoke_contract: call, create_contract: ofAsset, create_contract_v2: creation, upload_contract_wasm: uploaded } = plain(op.func);
    if (ofAsset) return { work: () => (this.put(at.instance(this.token), {}, () => instance("stellar_asset", {})), addr(this.token)) };
    if (uploaded) return { work: () => (this.put(at.code(sha256(fromHex(uploaded))), {}, () => ({}), this.ledger + 2_073_600), bytes(sha256(fromHex(uploaded)))) };
    if (creation) {
      const { address: { address: deployer, salt } } = creation.contract_id_preimage;
      const [seller, treasury, token, maker, checker] = creation.constructor_args.map((a) => a.address), address = contractAddress(passphrase, deployer, fromHex(salt));
      const create = S.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(op.func.value);
      return { by: deployer, covers: new S.xdr.SorobanAuthorizedInvocation({ function: create, subInvocations: [] }), months: 4, work: () => {
        if (token !== this.token) throw new Error("the model has one token");
        if (!this.get(at.instance(token))) throw new Refusal(token, null);
        this.lockbox(address, { seller, treasury, maker, checker });
        return addr(address);
      } };
    }
    const { contract_address: contract, function_name: name } = call, xdr = op.func.value.args, args = xdr.map((a) => S.scValToNative(a));
    const parties = this.lockboxes.get(contract)?.parties;
    const by = { create_invoice: parties?.seller, create_many: parties?.seller, cancel_invoice: parties?.seller, credit_note: parties?.seller, close: parties?.seller,
      propose: parties?.maker, withdraw: parties?.maker, approve: parties?.checker, reject: parties?.checker,
      pay: args[0], cover: args[0], refund: args[0], transfer: args[0], open: args[0] }[name];
    const inside = name === "cover" ? [invocation(this.token, "transfer", [xdr[0], addr(contract), xdr[1]])]
      : name === "credit_note" && this.lockboxes.get(contract).gives(args[0], args[1]) > 0n ? [invocation(this.token, "transfer", [addr(by), addr(contract), xdr[2]])]
      : name === "open" ? [invocation(args[1], "approve", [xdr[0], addr(contract), i128(WHOLE), xdr[3]])] : [];
    return { by, covers: invocation(contract, name, xdr, inside), work: () => this.run(contract, name, args) };
  }

  // ---- the RPC server
  get server() {
    const answers = (method, answer) => async (...asked) => {
      this.asked += 1;
      if (this.failing(method, ...asked)) throw new Error("fetch failed");
      await this.holding(method, ...asked);
      return answer(this.ledger - 1 - this.behind(method, ...asked), ...asked);
    };
    return {
      getHealth: answers("getHealth", (now) => ({ latestLedger: now, oldestLedger: this.oldest(now) })),
      getLatestLedger: answers("getLatestLedger", (now) => ({ sequence: now })),
      getLedgerEntries: answers("getLedgerEntries", (now, ...keys) => {
        // Nor does the real one take more than two hundred, or say what is wrong when an entry is named twice.
        if (keys.length > 200 || new Set(keys.map((key) => key.toXDR("base64"))).size < keys.length) throw Object.assign(new Error("could not query captive core"), { code: -32603 });
        return { latestLedger: now, entries: keys.flatMap((key) => this.entry(key, now)) };
      }),
      getEvents: answers("getEvents", (now, query) => this.published(now, query)),
      requestAirdrop: answers("requestAirdrop", (_now, address) => {
        if (this.get(at.account(address))) throw new Error("Request failed with status code 400: account already funded");
        this.fund(address, { amount: 10_000n * UNIT, limit: null });
        this.close();
      }),
      simulateTransaction: answers("simulateTransaction", (now, tx) => this.simulate(now, tx)),
      sendTransaction: answers("sendTransaction", (_now, tx) => this.include(tx)),
      getTransaction: answers("getTransaction", (_now, hash) => this.results.get(hash) ?? { status: "NOT_FOUND" }),
    };
  }
  /** Servers keep a week of events. */
  oldest(now) { return Math.max(1, now - 120_959); }
  published(now, { startLedger, endLedger = Infinity, cursor, filters: [{ contractIds: [contract], topics }], limit }) {
    const [ledger, place] = cursor?.split("-") ?? [], reached = cursor && Number(BigInt(ledger) >> 32n) + (place === "4294967295" ? 1 : 0);
    const from = reached ?? startLedger, before = Math.min(from + 10_000, now + 1, endLedger);
    if (from < this.oldest(now) || from > now + 1) throw new Error(`startLedger must be within the ledger range: ${this.oldest(now)} - ${now}`);
    if (contract === this.token && before - from > this.widest) throw new Error("[-32001] request exceeded processing limit threshold");
    const wanted = (topic) => !topics || topics.some((want) => want.length === topic.length && want.every((part, i) => part === "*" || part === topic[i].toXDR("base64")));
    const events = this.events.filter((e) => e.contract === contract && e.ledger >= from && e.ledger < before && !(cursor && e.id <= cursor) && wanted(e.topic)).slice(0, limit)
      .map((e) => ({ ...e, ledgerClosedAt: new Date(1.8e12 + e.ledger * 5000).toISOString() }));
    const end = `${((BigInt(before - 1) << 32n) + 0xffff_ffffn).toString().padStart(19, "0")}-4294967295`;
    return { events, latestLedger: now, oldestLedger: this.oldest(now), cursor: events.length === limit ? events.at(-1).id : end };
  }
  /**
   * What `work` comes to, and what a transaction has to name for it: the
   * entries it touches, how much it does, and the fee for that, most of which
   * is for keeping what is new. Entries that were `named` for writing count as
   * written if they are there, whether it writes them or not. What is new is
   * kept for a month, or for `months`.
   */
  measured({ work, months = 1 }, named = []) {
    this.touched = { read: new Map(), written: new Map() };
    const before = this.events.length;
    try {
      const value = work(), { read, written } = this.touched, data = (id) => { const { value: kept, as } = this.records.get(id); return as(kept); };
      const changes = [...written].map(([id, { key, type }]) => ({ type, key, after: { data: data(id) } }));
      const size = (entries) => entries.reduce((sum, entry) => sum + sizeOf(entry), 0), kept = named.filter((id) => !written.has(id)), after = (type) => changes.filter((c) => c.type === type).map((c) => c.after.data);
      const [anew, more] = [size(after("created")), size([...after("updated"), ...kept.filter((id) => this.records.has(id)).map(data)])];
      return {
        value, changes, written: changes.map((c) => c.key), read: [...read].filter(([id]) => !written.has(id)).map(([, key]) => key),
        costs: [1e5 * (read.size + written.size + this.events.length - before), 100 * read.size, anew + more, 1500 * anew * months + 1250 * (written.size + kept.length)],
      };
    } finally {
      this.touched = null;
    }
  }
  /** What a transaction would do, and whose agreement it asks for. Nothing comes of it. */
  simulate(now, tx) {
    const answer = { _parsed: true, id: "1", latestLedger: now, events: [] };
    try {
      const act = this.act(tx), { by, covers } = act, { value, changes, read, written, costs } = this.transaction(() => this.measured(act), "", { keep: false }).value;
      const mine = S.xdr.SorobanCredentials.sorobanCredentialsSourceAccount();
      const theirs = () => S.xdr.SorobanCredentials.sorobanCredentialsAddress(new S.xdr.SorobanAddressCredentials({
        address: new S.Address(by).toScAddress(), nonce: 1n, signatureExpirationLedger: now + 100, signature: none,
      }));
      const auth = by ? [new S.xdr.SorobanAuthorizationEntry({ credentials: by === tx.source ? mine : theirs(), rootInvocation: covers })] : [];
      return { ...answer, stateChanges: changes, minResourceFee: String(costs[3]), transactionData: new S.SorobanDataBuilder().setFootprint(read, written).setResources(...costs.slice(0, 3)).setResourceFee(String(costs[3])), result: { auth, retval: value } };
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      const event = new S.xdr.DiagnosticEvent({ inSuccessfulContractCall: false, event: new S.xdr.ContractEvent({
        ext: S.xdr.ExtensionPoint.v0(), contractId: new S.xdr.ContractId(S.StrKey.decodeContract(err.contract)), type: S.xdr.ContractEventType.diagnostic,
        body: S.xdr.ContractEventBody.v0(new S.xdr.ContractEventV0({ topics: [symbol("error"), S.xdr.ScVal.scvError(err.number === null ? S.xdr.ScError.sceStorage(S.xdr.ScErrorCode.scecMissingValue) : S.xdr.ScError.sceContract(err.number))], data: none })),
      }) });
      return { ...answer, events: [event], error: err.message };
    }
  }
  /** Does what a transaction says. A contract call may touch no entry, and do no more, than the transaction has named. */
  carryOut(tx, hash) {
    const act = this.act(tx);
    if (tx.operations[0].type !== "invokeHostFunction") return this.transaction(act.work, hash).value;
    const { resources, resourceFee } = tx.toEnvelope().value.tx.ext.value, ids = (keys) => keys.map((key) => key.toXDR("base64"));
    const [readOnly, readWrite] = ["readOnly", "readWrite"].map((kind) => ids(resources.footprint[kind]));
    return this.transaction(() => {
      const { value, read, written, costs } = this.measured(act, readWrite);
      const over = !ids(written).every((id) => readWrite.includes(id)) || !ids(read).every((id) => readOnly.includes(id) || readWrite.includes(id))
        || [resources.instructions, resources.diskReadBytes, resources.writeBytes, resourceFee].some((most, i) => most < costs[i]);
      if (over) throw new Refusal(this.token, "more than the transaction named");
      return value;
    }, hash).value;
  }
  /** Takes a signed transaction, once, if it comes next for its account, and closes the ledger. Somebody else may pay the fee around it. */
  include(tx) {
    const inner = tx.innerTransaction ?? tx, hash = hex(tx.hash()), source = at.account(inner.source), who = this.get(source), sequence = BigInt(inner.sequence);
    if (this.results.has(hash)) return { status: "DUPLICATE", hash };
    const least = plain(inner.toEnvelope()).tx.tx.cond.v2?.min_seq_num ?? null;
    const next = who && (least === null ? sequence === who.sequence + 1n : BigInt(least) <= who.sequence && who.sequence < sequence);
    const signed = (tx === inner || this.signs(tx.feeSource, tx)) && [inner, ...inner.operations].every(({ source: by }) => !by || this.signs(by, inner));
    // Of the entries a contract call names, none may be named twice, and XLM has no trustlines.
    const { readOnly = [], readWrite = [] } = inner.toEnvelope().value.tx.ext.value?.resources?.footprint ?? {}, named = [...readOnly, ...readWrite];
    const sound = new Set(named.map((k) => k.toXDR("base64"))).size === named.length && !named.some((k) => plain(k).trustline?.asset === "native");
    if (!next || !signed || !sound) return { status: "ERROR", hash };
    // A transaction that was named as a signer has done that once it is in a ledger, whatever comes of it.
    this.put(source, { ...who, sequence, signers: who.signers.filter((s) => s.key !== S.StrKey.encodePreAuthTx(inner.hash())) }, account);
    const result = { ledger: this.ledger, tx };
    if (inner !== tx) this.wrapped.set(hex(inner.hash()), hash);
    try {
      result.returnValue = this.carryOut(inner, hash);
      result.status = "SUCCESS";
    } catch (err) {
      if (!(err instanceof Refusal)) console.error(err);
      result.status = "FAILED";
    }
    this.results.set(hash, result);
    this.close();
    return { status: "PENDING", hash };
  }

  // ---- the history server
  /** Its answers about the transactions sent to `include`: one of them, what an account has done, or the first that names it. */
  get fetch() {
    return async (url) => {
      this.asked += 1;
      if (this.failing("history", url)) throw new Error("fetch failed");
      await this.holding("history", url);
      const [, hash, who, what] = /\/(?:transactions\/(\w+)|accounts\/(\w+)\/(\w+)\?)/.exec(url) ?? [], found = this.results.get(this.wrapped.get(hash) ?? hash);
      const record = ({ tx, status }) => ({ envelope_xdr: tx.toXDR(), successful: status === "SUCCESS" });
      const names = ({ tx }) => (tx.innerTransaction ?? tx).operations.some((op) => [op.source, op.destination].includes(who));
      const body = found ? record(found) : !who ? { history_elder_ledger: 1 } : what === "transactions" ? { _embedded: { records: [...this.results.values()].filter(names).slice(0, 1).map(record) } }
        : { _embedded: { records: [...this.results].filter(([, r]) => r.tx.source === who).map(([transaction_hash, { tx, status }], i) => ({
          type: "invoke_host_function", function: `HostFunctionTypeHostFunctionType${tx.operations[0].func?.type === "hostFunctionTypeInvokeContract" ? "InvokeContract" : "CreateContractV2"}`,
          transaction_successful: status === "SUCCESS", transaction_hash, paging_token: String(i) })) } };
      const ok = Boolean(found) || !hash;
      return { ok, status: ok ? 200 : 404, json: async () => body };
    };
  }

  /** An invoice desk that asks this network and no other. */
  desk() {
    const server = rpcServer(this.sdk, "https://offline.invalid", { tries: 1, moment: async () => {} });
    return createInvoiceDesk(S, { server, loadWasm, past: createHistory(S, { passphrase, fetch: this.fetch, pause: 0 }) });
  }
  /** The Stellar SDK as a page loads it, with this network at the other end. */
  get sdk() {
    const network = this;
    return { ...S, rpc: { ...S.rpc, Server: function Server() { return network.server; } } };
  }
  /** A lockbox, by default for four accounts that are there. */
  lockbox(address, { seller = G(1), treasury = G(2), maker = seller, checker = G(3) } = {}) {
    const box = new Lockbox(this, address, { seller, treasury, maker, checker });
    this.lockboxes.set(address, box);
    return box;
  }
}

// ---- the lockbox -------------------------------------------------------------------------

/** How many invoice numbers, and journal entries, one record holds; and a page of the journal with nothing on it, in hex. */
const PAGE = 50n;
const BLANK = "00".repeat(50 * 49);

/** Its calls have the contract's names and arguments, and refuse what it refuses, with one difference: who signed is looked at by `Network.act`. */
class Lockbox {
  constructor(net, address, parties) {
    Object.assign(this, { net, address, parties });
    this.save({ applied: 0n, credits: 0n, parked: 0n, reserved: 0n, shortfall: 0n, swept: 0n, given_back: 0n, entries: 0n, receipts: 0n, invoices: 0n, journal: "00".repeat(32), period: 1 }, BLANK);
  }
  key(name, ids) { return at.record(this.address, name, ...ids.map((id, i) => RECORDS[name].by[i](id instanceof Uint8Array ? hex(id) : id))); }
  get(name, ...ids) { return this.net.get(this.key(name, ids)); }
  put(name, ids, value) { this.net.put(this.key(name, ids), value, (v) => data(RECORDS[name].as(v))); }
  need(ok, name) { if (!ok) throw new Refusal(this.address, ERRORS.indexOf(name)); }
  publish(name, topics, fields = {}) { this.net.publish(this.address, [symbol(name), ...topics], struct(fields)); }

  // What is asked of it by calling it. Everything else is read from its records.
  config() {
    const { seller, treasury, maker, checker } = this.parties;
    return struct({ seller: addr(seller), treasury: addr(treasury), token: addr(this.net.token), maker: addr(maker), checker: addr(checker), collector_hash: bytes(COLLECTOR_CODE) });
  }
  invoice(number) { return RECORDS.Invoice.as(this.invoiceAt(number)); }
  invoice_address(number) { return addr(this.addressFor(number)); }
  receipt(number) { return RECORDS.Receipt.as(this.get("Receipt", number) ?? this.need(false, "ReceiptNotFound")); }
  status() {
    const { books } = this, balance = this.net.held(this.address), over = balance - (books.applied + books.credits + books.parked + books.reserved - books.shortfall);
    return struct({ balance: i128(balance), books: asBooks(books), unbooked: i128(over > 0n ? over : 0n), shortfall: i128(books.shortfall + (over < 0n ? -over : 0n)) });
  }

  get books() { return { ...this.net.get(at.instance(this.address)).books }; }
  /** The journal's last page, as long as a full one. */
  get page() { return this.net.get(at.instance(this.address)).page; }
  save(books, page = this.page) {
    this.net.put(at.instance(this.address), { books, page }, (kept) => instance({ wasm: LOCKBOX_CODE }, { Books: asBooks(kept.books), Config: this.config(), Page: bytes(kept.page) }));
  }
  /** The time in the ledger a transaction goes into, in seconds. */
  get time() { return BigInt(1.8e9 + this.net.ledger * 5); }
  post(books, kind, reference, amount, applied = 0n) {
    const entry = Buffer.concat([Buffer.from([kind]), bytesOf8(reference), bytesOf16(amount), bytesOf16(applied), bytesOf8(this.time)]);
    const from = Number(books.entries % PAGE) * 98, page = this.page.slice(0, from) + hex(entry) + this.page.slice(from + 98);
    books.entries += 1n;
    const full = books.entries % PAGE === 0n;
    if (full) this.put("Journal", [books.entries / PAGE - 1n], page);
    this.save({ ...books }, full ? BLANK : page);
    books.journal = sha256(fromHex(books.journal), bytesOf8(books.entries), entry);
    return u64(books.entries);
  }
  /** Every call starts here: what has changed since the last one is booked before anything else. */
  open() {
    const books = this.books, change = this.net.held(this.address) - (books.applied + books.credits + books.parked + books.reserved - books.shortfall);
    if (change > 0n) {
      books.parked += change;
      this.publish("parked", [], { amount: i128(change), entry: this.post(books, 6, 0n, change) });
    } else if (change < 0n) {
      books.shortfall -= change;
      this.publish("shortfall_booked", [], { amount: i128(-change), entry: this.post(books, 7, 0n, -change) });
    }
    return books;
  }
  /** Ends a call: what it changed is kept, and this is what it returns. */
  done(books, value = none) {
    this.save(books);
    return value;
  }

  addressOf(invoice, { amount, customer, customer_id }) { return invoiceAddress(passphrase, this.address, { invoice, amount, customer, customerId: customer_id }); }
  invoiceAt(invoice) {
    const inv = this.get("Invoice", invoice);
    this.need(inv, "InvoiceNotFound");
    return { ...inv };
  }
  due(inv) { return inv.status === "Cancelled" ? 0n : inv.amount - inv.credited - inv.paid; }
  /** Its status, going by its amounts. One that was cancelled stays so. */
  stands(inv) {
    return inv.status === "Cancelled" || inv.credited === inv.amount ? "Cancelled" : this.due(inv) === 0n ? "Paid" : inv.paid > 0n ? "Partial" : "Open";
  }
  /** The address an invoice has, or would have. */
  addressFor(invoice) { return this.addressOf(invoice, this.invoiceAt(invoice)); }

  record(books, { invoice, amount, customer }) {
    this.need(amount > 0n, "InvalidAmount");
    this.need(!this.get("Invoice", invoice), "InvoiceExists");
    const { address, id } = parts(customer), inv = { amount, paid: 0n, credited: 0n, customer: address, customer_id: id, status: "Open" }, page = books.invoices / PAGE;
    this.put("Invoice", [invoice], inv);
    this.put("Invoices", [page], [...(this.get("Invoices", page) ?? []), BigInt(invoice)]);
    books.invoices += 1n;
    const to = addr(this.addressOf(invoice, inv));
    this.publish("invoice_created", [u64(invoice)], { amount: i128(amount), customer: addr(address), customer_id: option(id, u64), address: to });
    return to;
  }
  create_invoice(invoice, amount, customer) {
    const books = this.open();
    return this.done(books, this.record(books, { invoice, amount, customer }));
  }
  create_many(invoices) {
    this.need(invoices.length <= 20, "TooMany");
    const books = this.open();
    return this.done(books, list(invoices.map((terms) => this.record(books, terms))));
  }
  cancel_invoice(invoice) {
    const books = this.open();
    this.gather(books, invoice);
    const inv = this.invoiceAt(invoice);
    this.need(["Open", "Partial"].includes(inv.status), "InvoiceNotOpen");
    this.put("Invoice", [invoice], { ...inv, status: "Cancelled" });
    this.publish("invoice_cancelled", [u64(invoice)]);
    return this.done(books);
  }
  /** How much of what an invoice was paid a credit note gives back, if its notes come to `total` with it. */
  gives(invoice, total) {
    const inv = this.get("Invoice", invoice), left = inv ? total - inv.credited - this.due(inv) : 0n;
    return left > 0n ? left : 0n;
  }
  credit_note(invoice, total, limit) {
    const books = this.open(), inv = this.invoiceAt(invoice), credit = this.gives(invoice, total);
    this.need(total > inv.credited && total <= inv.amount && credit <= inv.paid, "InvalidAmount");
    this.need(credit <= limit, "LimitExceeded");
    let receipt = none, entry = none;
    if (credit > 0n) {
      this.net.transfer(this.parties.seller, this.address, limit, { kind: "credit note" });
      if (limit > credit) this.net.transfer(this.address, this.parties.seller, limit - credit);
      books.credits += credit;
      books.given_back += credit;
      receipt = u64(this.give(books, { invoice, rail: ["CreditNote"], amount: credit, applied: 0n, credit, refund_to: inv.customer, refund_id: inv.customer_id }));
      entry = this.post(books, 9, invoice, credit);
    }
    inv.credited = total;
    inv.paid -= credit;
    inv.status = this.stands(inv);
    this.put("Invoice", [invoice], inv);
    this.publish("credit_note", [u64(invoice)], { total: i128(total), credit: i128(credit), receipt, entry });
    return this.done(books, i128(credit));
  }

  give(books, receipt) {
    books.receipts += 1n;
    this.put("Receipt", [books.receipts], receipt);
    return books.receipts;
  }
  /** Ties money to an invoice: what is due is applied, and the rest is owed back. */
  apply(books, invoice, rail, amount, refund_to, refund_id) {
    const inv = this.invoiceAt(invoice), due = this.due(inv), applied = amount < due ? amount : due, credit = amount - applied;
    inv.paid += applied;
    inv.status = this.stands(inv);
    this.put("Invoice", [invoice], inv);
    books.applied += applied;
    books.credits += credit;
    const receipt = this.give(books, { invoice, rail, amount, applied, credit, refund_to, refund_id });
    const entry = this.post(books, ["PayLink", "InvoiceAddress", "Released"].indexOf(rail[0]) + 1, invoice, amount, applied);
    this.publish("received", [u64(invoice)], { receipt: u64(receipt), rail: railOf(rail), amount: i128(amount), applied: i128(applied), credit: i128(credit), entry });
    return u64(receipt);
  }
  pay(payer, invoice, amount, return_id = null) {
    this.need(amount > 0n, "InvalidAmount");
    const books = this.open();
    this.invoiceAt(invoice);
    this.net.transfer(payer, this.address, amount, { kind: "pay" });
    return this.done(books, this.apply(books, invoice, ["PayLink"], amount, payer, return_id));
  }
  gather(books, invoice) {
    const inv = this.invoiceAt(invoice), address = this.addressOf(invoice, inv), waiting = this.net.held(address);
    if (waiting > 0n) {
      this.net.put(at.instance(address), {}, () => instance({ wasm: COLLECTOR_CODE }, {}));
      inv.collector = true;
      this.net.transfer(address, this.address, waiting, { kind: "collect" });
      this.apply(books, invoice, ["InvoiceAddress"], waiting, inv.customer, inv.customer_id);
    }
    return waiting;
  }
  collect(invoice) {
    const books = this.open(), got = this.gather(books, invoice);
    this.need(got > 0n, "NothingToCollect");
    return this.done(books, i128(got));
  }
  collect_many(invoices) {
    this.need(invoices.length <= 10, "TooMany");
    const books = this.open();
    return this.done(books, i128(invoices.reduce((total, invoice) => total + this.gather(books, invoice), 0n)));
  }
  park() {
    const books = this.open();
    return this.done(books, i128(books.parked));
  }
  cover(from, amount) {
    this.need(amount > 0n, "InvalidAmount");
    const books = this.open();
    this.need(books.shortfall > 0n, "NoShortfall");
    this.net.transfer(from, this.address, amount, { kind: "cover" });
    const covered = amount < books.shortfall ? amount : books.shortfall;
    if (amount > covered) this.net.transfer(this.address, from, amount - covered);
    books.shortfall -= covered;
    this.publish("covered", [addr(from)], { amount: i128(covered), entry: this.post(books, 8, 0n, covered) });
    return this.done(books, i128(covered));
  }
  rescue(invoice, amount, customer, token) {
    const books = this.open(), { address: to, id } = parts(customer), terms = { amount, customer: to, customer_id: id }, inv = this.get("Invoice", invoice);
    const recorded = inv && Object.entries(terms).every(([name, value]) => inv[name] === value), address = this.addressOf(invoice, terms);
    this.need(!recorded || token !== this.net.token, "WrongToken");
    const held = this.net.held(address, token);
    this.need(held > 0n, "NothingToCollect");
    this.net.put(at.instance(address), {}, () => instance({ wasm: COLLECTOR_CODE }, {}));
    if (recorded) this.put("Invoice", [invoice], { ...inv, collector: true });
    this.net.transfer(address, this.address, held, { kind: "rescue", token });
    this.net.transfer(this.address, to, held, { id, token });
    this.publish("rescued", [u64(invoice)], { token: addr(token), amount: i128(held), to: addr(to), to_id: option(id, u64) });
    return this.done(books, i128(held));
  }
  sweep_other(token) {
    const books = this.open();
    this.need(token !== this.net.token, "WrongToken");
    const held = this.net.held(this.address, token);
    this.need(held > 0n, "NothingToSweep");
    this.net.transfer(this.address, this.parties.treasury, held, { token });
    this.publish("other_swept", [], { token: addr(token), amount: i128(held) });
    return this.done(books, i128(held));
  }

  sweep() {
    const books = this.open(), amount = books.applied;
    this.need(books.shortfall === 0n, "Shortfall");
    this.need(amount > 0n, "NothingToSweep");
    books.applied = 0n;
    books.swept += amount;
    this.net.transfer(this.address, this.parties.treasury, amount);
    this.publish("swept", [], { amount: i128(amount), entry: this.post(books, 5, 0n, amount) });
    return this.done(books, i128(amount));
  }
  refund(caller, receipt, request, amount, to) {
    const books = this.open(), rec = { ...this.get("Receipt", receipt) }, { address, id } = parts(to);
    this.need(rec.invoice, "ReceiptNotFound");
    this.need([this.parties.seller, rec.refund_to].includes(caller), "NotAuthorized");
    this.need(!this.get("Request", receipt, caller, request), "RequestUsed");
    this.need(books.shortfall === 0n, "Shortfall");
    this.need(address === rec.refund_to && id === rec.refund_id, "WrongRecipient");
    this.need(rec.credit > 0n, "NoCredit");
    const back = amount < rec.credit ? amount : rec.credit;
    rec.credit -= back;
    books.credits -= back;
    this.put("Receipt", [receipt], rec);
    this.put("Request", [receipt, caller, request], true);
    this.net.transfer(this.address, address, back, { id });
    this.publish("refunded", [u64(receipt)], { request: u64(request), amount: i128(back), to: addr(address), to_id: option(id, u64), entry: this.post(books, 4, receipt, back) });
    return this.done(books, i128(back));
  }

  /** The proposals that wait, oldest first; one of them; and the list without it. */
  get waiting() { return this.get("Proposals") ?? []; }
  proposal(tx, index) { return this.waiting.find((p) => p.tx === hex(tx) && p.index === Number(index)); }
  settle(proposal) { this.put("Proposals", [], this.waiting.filter((p) => p !== proposal)); }
  propose(tx, index, invoice, amount) {
    const books = this.open(), left = this.get("Released", tx, index);
    this.need(amount > 0n, "InvalidAmount");
    this.invoiceAt(invoice);
    this.need(left === undefined || amount <= left, "EvidenceUsed");
    this.need(!this.proposal(tx, index), "ProposalExists");
    this.need(this.waiting.length < 20, "TooMany");
    this.need(amount <= books.parked, "ExceedsParked");
    books.parked -= amount;
    books.reserved += amount;
    this.put("Proposals", [], [...this.waiting, { tx: hex(tx), index: Number(index), invoice: BigInt(invoice), amount }]);
    this.publish("proposed", [u64(invoice)], { tx: S.nativeToScVal(tx), index: u32(index), amount: i128(amount) });
    return this.done(books);
  }
  approve(tx, index, invoice, amount) {
    const books = this.open(), proposal = this.proposal(tx, index);
    this.need(proposal, "ProposalNotFound");
    this.need(proposal.invoice === invoice && proposal.amount === amount, "ProposalChanged");
    const inv = this.invoiceAt(invoice), due = this.due(inv), applied = amount < due ? amount : due;
    this.need(applied > 0n, "NothingDue");
    books.reserved -= amount;
    books.parked += amount - applied;
    const receipt = this.apply(books, invoice, ["Released", hex(tx), index], applied, inv.customer, inv.customer_id);
    this.settle(proposal);
    this.put("Released", [tx, index], (this.get("Released", tx, index) ?? amount) - applied);
    this.publish("approved", [u64(invoice)], { tx: S.nativeToScVal(tx), index: u32(index), receipt, amount: i128(applied), returned: i128(amount - applied) });
    return this.done(books, receipt);
  }
  putBack(tx, index, by) {
    const books = this.open(), proposal = this.proposal(tx, index);
    this.need(proposal, "ProposalNotFound");
    books.reserved -= proposal.amount;
    books.parked += proposal.amount;
    this.settle(proposal);
    this.publish("rejected", [u64(proposal.invoice)], { tx: S.nativeToScVal(tx), index: u32(index), amount: i128(proposal.amount), by: addr(by) });
    return this.done(books);
  }
  reject(tx, index) { return this.putBack(tx, index, this.parties.checker); }
  withdraw(tx, index) { return this.putBack(tx, index, this.parties.maker); }

  close() {
    const books = this.open();
    this.need(books.shortfall === 0n, "Shortfall");
    this.need(books.reserved === 0n, "ProposalsPending");
    const snapshot = { ...books, ledger: this.net.ledger, timestamp: this.time };
    this.put("Snapshot", [books.period], snapshot);
    this.publish("closed", [u32(books.period)], { entries: u64(books.entries), journal: bytes(books.journal) });
    books.period += 1;
    return this.done(books, RECORDS.Snapshot.as(snapshot));
  }
}

/** What a browser keeps. */
export function memory(shelf = new Map()) {
  return { shelf, get: (key, fallback) => JSON.parse(shelf.get(key) ?? "null") ?? fallback, set: (key, value) => shelf.set(key, JSON.stringify(value)) };
}
