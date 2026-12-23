// Pay-in accounts: a way to pay an invoice with an ordinary payment, the
// kind an exchange sends when a customer withdraws.
//
// An invoice's address is a contract address, and a classic payment cannot
// name one. A pay-in account is an ordinary G account made for one invoice
// address. In the transaction that creates it, its own key is switched off
// and replaced by the hash of one prepared transaction: the one that opens
// its route in the gateway contract (contracts/gateway). After that
// transaction has run the account has no signers at all. Anyone can send it
// money. The only thing that can move the money is the gateway, and the
// gateway moves it only to the address the route names.
//
// Like invoice.js this module has no page code in it and takes the Stellar
// SDK as an argument. docs/pay.html draws it; `npm run invoice`,
// `npm run fresh` and `npm run playground` run it from Node.
import { UNIT } from "./playground.js";

export const HORIZON_URL = "https://horizon-testnet.stellar.org";

/** A day, in milliseconds. A route's life is counted in ledgers; how long a ledger takes is read from the network. */
const DAY_MS = 86_400_000;
/**
 * A payment is asked for this long before a route ends, so that there is
 * time to pass it on: money still in the account when the route ends stays
 * there for good.
 */
const SPARE_MS = 3 * DAY_MS;
/** An address is offered only while there is at least this long left to pay it. */
const NOTICE_MS = DAY_MS;
/** What the network makes an account keep for itself and for each thing it owns, in stroops. */
const BASE_RESERVE = 5_000_000n;
/** The largest amount an approval can name, which is what the gateway asks for. */
const WHOLE = ((1n << 127n) - 1n).toString();
/** The limit a trustline gets when none is given. */
const NO_LIMIT = ((1n << 63n) - 1n).toString();
/**
 * The sequence number of the transaction that opens a route. It has to be
 * fixed before the account exists, and an account's first sequence number
 * depends on the ledger that creates it, so this is one no account will
 * reach by itself, and the transaction says it may follow any lower number.
 */
const FAR = 1n << 62n;
/** What the opening transaction offers to be included, in stroops, on top of what its resources cost. */
const OPEN_FEE = "1000";

/** Mirrors `Error` in contracts/gateway/src/lib.rs. `npm test` checks that it does. */
export const GATEWAY_ERRORS = [null, "RouteExists", "NoRoute", "InvalidDestination", "NothingToForward", "Expired"];

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256hex = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));
const base64 = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
const plain = (xdrObject) => JSON.parse(JSON.stringify(xdrObject, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

/** A moment as "2027-03-18 14:05 UTC". A date alone would hide which end of the day is meant. */
export const when = (date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The history server could not be asked, which is different from it giving a wrong answer. */
export class Unreachable extends Error {}

/** 125000000n to "12.5000000", the form a classic payment takes. */
export const decimal = (units) => `${BigInt(units) / UNIT}.${(BigInt(units) % UNIT).toString().padStart(7, "0")}`;

/**
 * Every place the 32 bytes of one public key appear in `bytes`, replaced by
 * another's. Returns the new bytes and how many places there were.
 */
export function replaceKey(bytes, from, to) {
  const out = Uint8Array.from(bytes);
  let count = 0;
  scan: for (let i = 0; i + 32 <= out.length; i++) {
    for (let j = 0; j < 32; j++) if (out[i + j] !== from[j]) continue scan;
    out.set(to, i);
    count++;
    i += 31;
  }
  return { bytes: out, count };
}

/**
 * What the transaction that created a pay-in account must look like, checked
 * on the transaction itself. Returns the hash, in hex, of the one transaction
 * the account could still authorise afterwards.
 *
 * A new account has one signer, its own key. So if the transaction that
 * creates it also sets that key's weight to zero and adds exactly one other
 * signer, the hash of a transaction, then nothing was ever signed in the
 * account's name except that one transaction.
 */
export function onlySignerAfterCreation(S, created, account, asset) {
  const ops = created.operations;
  const want = asset.isNative() ? ["createAccount", "setOptions"] : ["createAccount", "changeTrust", "setOptions"];
  if (ops.length !== want.length || ops.some((op, i) => op.type !== want[i])) {
    throw new Error(`the transaction that created it has operations ${ops.map((o) => o.type).join(", ")}, not ${want.join(", ")}`);
  }
  const [create, ...rest] = ops;
  const set = rest.at(-1);
  if (create.destination !== account) throw new Error("the transaction created a different account");
  if (rest.some((op) => op.source !== account)) throw new Error("an operation after the creation acts for a different account");
  if (rest.length === 2 && !(rest[0].line?.equals?.(asset))) throw new Error("it trusts an asset other than the invoice's");
  if (rest.length === 2 && String(rest[0].limit).replace(".", "") !== NO_LIMIT) throw new Error("it limits how much of the invoice's asset the account can hold");
  const signer = set.signer?.preAuthTx;
  if (set.masterWeight !== 0) throw new Error("the account's own key was left able to sign");
  if (!signer || Number(set.signer.weight) !== 1) throw new Error("no transaction hash was made its signer");
  // Nothing else is needed to lock an account, so nothing else is accepted.
  if ([set.lowThreshold, set.medThreshold, set.highThreshold].some((t) => t !== 1)) throw new Error("it sets thresholds other than one");
  const extra = ["inflationDest", "clearFlags", "setFlags", "homeDomain"].filter((f) => set[f] !== undefined && set[f] !== null);
  if (extra.length) throw new Error(`it also sets ${extra.join(", ")}`);
  return hex(signer);
}

/**
 * Whether a transaction is the account's own single call of `open` on the
 * gateway, for this account, token and destination, and authorises nothing
 * but that call and one approval inside it: the gateway as spender of this
 * token. Returns the ledger the approval ends at, or false.
 *
 * The authorisation is checked, not only the call, because what a contract
 * address runs today says nothing about what it ran when this transaction
 * was applied: a contract can replace its own code. Whatever ran at the
 * gateway's address then, the account's name was good for exactly what is
 * listed here, so the only spender it ever approved is that address.
 */
export function opensThisRoute(S, tx, { gateway, account, token, to }) {
  const [op] = tx.operations;
  if (tx.operations.length !== 1 || op.type !== "invokeHostFunction") return false;
  if (tx.source !== account || (op.source && op.source !== account)) return false;
  const is = (call, contract, name, args) => call?.contract_address === contract && call.function_name === name
    && Array.isArray(call.args) && call.args.length === args.length && args.every((want, i) => want(call.args[i]));
  const address = (a) => (v) => v?.address === a;
  let expires = null;
  const ledger = (v) => Number.isInteger(v?.u32) && (expires ??= v.u32) === v.u32;
  const opening = [address(account), address(token), address(to), ledger];
  if (!is(plain(op.func)?.invoke_contract, gateway, "open", opening)) return false;
  const auth = plain(op.auth ?? []);
  if (auth.length !== 1 || auth[0].credentials !== "source_account") return false;
  const root = auth[0].root_invocation;
  if (!is(root?.function?.contract_fn, gateway, "open", opening) || root.sub_invocations?.length !== 1) return false;
  const [approval] = root.sub_invocations;
  if (approval.sub_invocations?.length !== 0) return false;
  if (!is(approval.function?.contract_fn, token, "approve", [address(account), address(gateway), (v) => v?.i128 === WHOLE, ledger])) return false;
  return expires;
}

/**
 * @param {object} S     the Stellar SDK
 * @param {object} desk  an invoice desk from invoice.js, for reading and sending
 * @param {object} options
 * @param {string} options.gateway  the gateway contract's address
 * @param {(name: "gateway") => Promise<Uint8Array>} [options.loadWasm]
 * @param {string} [options.horizonUrl]  a history server, for the one check that needs history
 */
export function createPayIn(S, desk, { gateway, loadWasm, horizonUrl = HORIZON_URL, fetch = globalThis.fetch } = {}) {
  const { server, passphrase, view } = desk;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const addr = (a) => new S.Address(a).toScVal();
  const u32 = (n) => S.nativeToScVal(Number(n), { type: "u32" });

  const assetOf = (token) => {
    const asset = token.issuer ? new S.Asset(token.symbol, token.issuer) : S.Asset.native();
    if (!token.builtIn || asset.contractId(passphrase) !== token.contract) {
      throw new Error("A pay-in account can only take a Stellar asset: an ordinary payment cannot carry anything else.");
    }
    return asset;
  };

  const setting = async (id) => {
    const key = S.xdr.LedgerKey.configSetting(new S.xdr.LedgerKeyConfigSetting({ configSettingId: S.xdr.ConfigSettingId[id] }));
    const [entry] = (await server.getLedgerEntries(key)).entries;
    return plain(entry.val).config_setting ?? {};
  };

  /** The longest the network lets an approval live, in ledgers. */
  async function longestLife() {
    const life = Number((await setting("configSettingStateArchival")).state_archival?.max_entry_ttl);
    if (!(life > 30_000)) throw new Error("could not read how long the network keeps an approval");
    return life;
  }

  /**
   * How long a ledger takes, in milliseconds. Five seconds today, but it is
   * a setting the network's validators can change, and every date this
   * module shows is worked out from a ledger number with it. Read once.
   */
  let paceRead = null;
  const pace = () => (paceRead ??= setting("configSettingScpTiming").then((c) => {
    const ms = Number(c.scp_timing?.ledger_target_close_time_milliseconds);
    if (!(ms >= 1000 && ms <= 60_000)) throw new Error("could not read how long the network takes over a ledger");
    return ms;
  }).catch((err) => { paceRead = null; throw err; }));

  /** The account's ledger entry, or null if there is no such account. */
  async function entryOf(account) {
    const key = S.xdr.LedgerKey.account(new S.xdr.LedgerKeyAccount({
      accountId: S.Keypair.fromPublicKey(account).xdrAccountId(),
    }));
    const [entry] = (await server.getLedgerEntries(key)).entries;
    if (!entry) return null;
    const a = plain(entry.val).account;
    const v1 = a.ext?.v1, v2 = v1?.ext?.v2;
    const held = 2n + BigInt(a.num_sub_entries ?? 0) + BigInt(v2?.num_sponsoring ?? 0) - BigInt(v2?.num_sponsored ?? 0);
    return {
      masterWeight: parseInt(a.thresholds.slice(0, 2), 16), signers: a.signers ?? [], xlm: BigInt(a.balance),
      /** The XLM the account cannot send: its reserve, and anything promised to an offer. */
      reserve: held * BASE_RESERVE + BigInt(v1?.liabilities?.selling ?? 0),
    };
  }

  const trustKey = (account, asset) => S.xdr.LedgerKey.trustline(new S.xdr.LedgerKeyTrustLine({
    accountId: S.Keypair.fromPublicKey(account).xdrAccountId(), asset: asset.toTrustLineXDRObject(),
  }));
  const accountKey = (account) => S.xdr.LedgerKey.account(new S.xdr.LedgerKeyAccount({
    accountId: S.Keypair.fromPublicKey(account).xdrAccountId(),
  }));

  /** The account's trustline for an issued asset: whether it may receive, and how much. Null if it has none. */
  async function trustOf(account, asset) {
    const [entry] = (await server.getLedgerEntries(trustKey(account, asset))).entries;
    if (!entry) return null;
    const t = plain(entry.val).trustline ?? plain(entry.val).trust_line;
    return { authorized: (Number(t.flags) & 1) === 1, unlimited: String(t.limit) === NO_LIMIT };
  }

  /** The last ledger the gateway's record of a route is kept for, or 0 if there is none. */
  async function routeKeptUntil(account) {
    const key = S.xdr.LedgerKey.contractData(new S.xdr.LedgerKeyContractData({
      contract: new S.Address(gateway).toScAddress(),
      key: S.xdr.ScVal.scvVec([S.xdr.ScVal.scvSymbol("Route"), addr(account)]),
      durability: S.xdr.ContractDataDurability.fromName("temporary"),
    }));
    const [entry] = (await server.getLedgerEntries(key)).entries;
    return Number(entry?.liveUntilLedgerSeq ?? 0);
  }

  /**
   * Everything needed to make a pay-in account for an invoice, with nothing
   * sent yet: a new account address, the transaction that creates and locks
   * it (already signed by the account's own key, which is then dropped;
   * `funder` still has to sign), and the transaction that opens its route,
   * which needs no signature because the account names its hash as a signer.
   *
   * This is the draft: what the gateway's simulation asked for, taken as it
   * comes. `plan` is what gets sent, and it refuses a draft a payer's check
   * would not accept.
   */
  async function draft(funder, inv, { days = 90 } = {}) {
    const asset = assetOf(inv.token);
    const key = S.Keypair.random();
    const account = key.publicKey();
    // The call is rehearsed for an account that already exists (see below).
    // For XLM that is the funder. For an issued asset it is the issuer, the
    // one account that can always approve and be asked its balance, whether
    // or not the funder holds the asset.
    const standInAddress = asset.isNative() ? funder : asset.getIssuer();
    const [latest, life, ms, funding, standing] = await Promise.all([
      server.getLatestLedger(), longestLife(), pace(), server.getAccount(funder), server.getAccount(standInAddress),
    ]);
    const DAY = Math.round(DAY_MS / ms);
    // Rent for the route is paid up front, for its whole life, and that is
    // most of what a pay-in account costs. The network's limit is about 180 days.
    const expires = latest.sequence + Math.min(Math.round(days * DAY), life - DAY);

    // The network works out what a contract call will read, write and cost
    // by simulating it, and it cannot simulate a call from an account that
    // does not exist. So the call is simulated for the stand-in, and the
    // stand-in's key is then replaced by the new account's wherever it appears.
    const call = (who) => new S.Contract(gateway).call("open", addr(who), addr(inv.token.contract), addr(inv.address), u32(expires));
    const rehearsal = new S.TransactionBuilder(new S.Account(standInAddress, standing.sequenceNumber()), { fee: "100", networkPassphrase: passphrase })
      .addOperation(call(standInAddress)).setTimeout(0).build();
    const sim = await server.simulateTransaction(rehearsal);
    if (S.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    const [standIn, real] = [S.Keypair.fromPublicKey(standInAddress).rawPublicKey(), key.rawPublicKey()];
    const swap = (xdrObject) => base64(replaceKey(xdrObject.toXDR(), standIn, real).bytes);
    const footprint = new S.SorobanDataBuilder(swap(sim.transactionData.build()));
    // The real call reads the new account's own balance: its trustline, or
    // for XLM the account itself. An issuer has no trustline, so the
    // rehearsal never asked for one; a call that reads what it did not ask
    // for fails, and this one must not.
    const own = asset.isNative() ? accountKey(account) : trustKey(account, asset);
    const asked = (k) => k.toXDR("base64") === own.toXDR("base64");
    if (!footprint.getReadOnly().some(asked) && !footprint.getReadWrite().some(asked)) footprint.appendFootprint([own], []);
    const simulated = footprint.build();
    const cost = plain(simulated);
    const reads = Number(cost.resources.disk_read_bytes ?? cost.resources.read_bytes ?? 0);
    // The real call touches the new account's entries, not the funder's, so
    // leave room: if this transaction fails the account can never be opened.
    const data = new S.SorobanDataBuilder(simulated)
      .setResources(Math.ceil(Number(cost.resources.instructions) * 1.5), reads + 2000, Number(cost.resources.write_bytes) + 1000)
      // What is not used comes back. The extra two XLM are for the one cost
      // a rehearsal can miss: if the gateway's own lifetime drops below its
      // threshold between now and the ledger this lands in, this call tops
      // it up, and a day of a contract's code is the dearest thing here.
      .setResourceFee((BigInt(cost.resource_fee) * 3n + 20_000_000n).toString())
      .build();
    const auth = sim.result.auth.map((entry) => S.xdr.SorobanAuthorizationEntry.fromXDR(swap(entry), "base64"));
    const func = S.xdr.HostFunction.hostFunctionTypeInvokeContract(new S.xdr.InvokeContractArgs({
      contractAddress: new S.Address(gateway).toScAddress(),
      functionName: "open",
      args: [addr(account), addr(inv.token.contract), addr(inv.address), u32(expires)],
    }));

    const open = new S.TransactionBuilder(new S.Account(account, (FAR - 1n).toString()), { fee: OPEN_FEE, networkPassphrase: passphrase })
      .addOperation(S.Operation.invokeHostFunction({ func, auth }))
      .setSorobanData(data).setMinAccountSequence("0").setTimeout(0).build();

    // Three operations at most, in one transaction: create the account, let
    // it hold the invoice's asset if that is not XLM, and hand its signing
    // power to the hash of `open`. The XLM is the reserve the network makes
    // every account keep; it stays in the account for good.
    const lock = new S.TransactionBuilder(funding, { fee: "1000", networkPassphrase: passphrase })
      .addOperation(S.Operation.createAccount({ destination: account, startingBalance: asset.isNative() ? "1.5" : "2" }));
    if (!asset.isNative()) lock.addOperation(S.Operation.changeTrust({ source: account, asset }));
    lock.addOperation(S.Operation.setOptions({
      source: account, masterWeight: 0, lowThreshold: 1, medThreshold: 1, highThreshold: 1,
      signer: { preAuthTx: open.hash(), weight: 1 },
    }));
    const locking = lock.setTimeout(300).build();
    locking.sign(key);
    return { account, expires, lock: locking.toXDR(), open: open.toXDR(), openHash: hex(open.hash()) };
  }

  /**
   * A draft that has been put through the payer's own check before anything
   * is sent: the opening transaction must authorise an approval of the
   * gateway and nothing more. If the contract at the gateway's address asks
   * for anything else, or the swap of keys went wrong anywhere, this is
   * where it shows, while it still costs nothing.
   */
  async function plan(funder, inv, options) {
    const made = await draft(funder, inv, options);
    const open = S.TransactionBuilder.fromXDR(made.open, passphrase);
    if (opensThisRoute(S, open, { gateway, account: made.account, token: inv.token.contract, to: inv.address }) !== made.expires) {
      throw new Error("The transaction prepared to open the route is not the one a payer would accept. Nothing was sent.");
    }
    return made;
  }

  /**
   * Makes a pay-in account for an invoice that works for `days` days.
   * `wallet` pays: about 2 XLM that stay in the account as its reserve, and
   * the fee for opening the route. It signs twice and has no power over the
   * account afterwards.
   */
  async function create(wallet, inv, options) {
    const made = await plan(wallet.address, inv, options);
    const locked = await desk.submit(await wallet.sign(made.lock));
    // The opening transaction is the account's own, so someone else pays its fee around it.
    const inner = S.TransactionBuilder.fromXDR(made.open, passphrase);
    const wrapped = await wallet.sign(S.TransactionBuilder.buildFeeBumpTransaction(wallet.address, OPEN_FEE, inner, passphrase).toXDR());
    let opened, failure;
    // It can be sent again for as long as the account still names it as its
    // signer: a transaction that never got into a ledger has used nothing up.
    for (let attempt = 1; attempt <= 3 && !opened; attempt++) {
      try {
        opened = await desk.submit(wrapped);
      } catch (err) {
        failure = err;
        const [route, entry] = await Promise.all([
          view(gateway, "route", addr(made.account)).catch(() => undefined), entryOf(made.account).catch(() => undefined),
        ]);
        if (route) opened = { hash: made.openHash };
        // It got into a ledger and failed there: the signer is used up and the account can never be opened.
        else if (entry && entry.signers.length === 0) break;
        else await wait(3000);
      }
    }
    if (!opened) {
      // The signed transaction goes with the error: if the account still names it, it can be sent again later.
      throw Object.assign(new Error(`The account ${made.account} was created but its route could not be opened, so it must not be paid. Make another. (${String(failure?.message ?? failure).slice(0, 160)})`),
        { account: made.account, open: wrapped });
    }
    return { account: made.account, expires: made.expires, lock: locked, open: opened };
  }

  /** What a pay-in account is and holds right now, read from the network. */
  async function read(account, inv) {
    const asset = assetOf(inv.token);
    const [entry, route, latest, kept, ms] = await Promise.all([
      entryOf(account), view(gateway, "route", addr(account)), server.getLatestLedger(), routeKeptUntil(account), pace(),
    ]);
    // Only the invoice's own token is ever asked anything. A route can name
    // any contract as its token, and anyone can put an account with such a
    // route under an invoice: asking that contract a question would let it
    // decide whether this page works.
    const token = inv.token.contract;
    const ours = route?.token === token;
    const [allowance, trust, landing] = entry && ours ? await Promise.all([
      view(token, "allowance", addr(account), addr(gateway)),
      asset.isNative() ? null : trustOf(account, asset),
      // Whether the invoice's address may hold the asset, which matters only for one whose issuer approves each holder.
      asset.isNative() ? true : view(token, "authorized", addr(inv.address)).catch(() => null),
    ]) : [0n, null, null];
    // The token answers "what does this account hold" with an error when the
    // account cannot hold the asset at all. Any other failure to read is a
    // failure to read, and is not taken for zero.
    const balance = !entry || !ours || (!asset.isNative() && !trust) ? 0n : await view(token, "balance", addr(account));
    // A route works until its approval ends, and no longer than the gateway keeps its record of it.
    const left = route ? Math.min(route.expires, kept) - latest.sequence : 0;
    const from = (millis) => new Date(Date.now() + millis);
    return {
      account, exists: entry !== null, route: route ?? null, allowance, balance, trust, landing,
      native: asset.isNative(), reserve: entry?.reserve ?? 0n,
      locked: entry !== null && entry.masterWeight === 0 && entry.signers.length === 0,
      /** Money that has arrived and not yet been passed on. */
      held: route && ours && balance > route.floor ? balance - route.floor : 0n,
      ledgersLeft: left,
      /** When the route ends, worked out from its last ledger and the network's pace: an estimate. */
      until: route ? from(left * ms) : null,
      /** When to have paid by: early enough to leave time to pass the money on. */
      payBy: route ? from(left * ms - SPARE_MS) : null,
      /** Whether the address can be offered to a payer now. `check` says why not. */
      usable: Boolean(route) && allowance > 0n && left * ms > SPARE_MS + NOTICE_MS,
    };
  }

  /**
   * The one check that needs history: that the account was locked by the
   * transaction that created it, and that the one transaction it could still
   * authorise is the one that opened this route. The transactions come from
   * a history server; their contents are checked here, on the bytes.
   */
  async function history(account, inv) {
    // A history server runs a few seconds behind the network, so an account
    // made a moment ago may not be there yet: ask again before giving up.
    const get = async (path) => {
      for (let attempt = 1; ; attempt++) {
        let res;
        try {
          res = await fetch(`${horizonUrl}${path}`);
        } catch (err) {
          throw new Unreachable(`the history server could not be reached (${String(err?.message ?? err).slice(0, 80)})`);
        }
        if (res.ok) return res.json();
        if (res.status === 404 && attempt < 6) await wait(1500);
        else throw new Unreachable(`the history server answered ${res.status} for ${path.split("?")[0]}`);
      }
    };
    // "The first transaction" means something only if the server's records
    // go back far enough. An account can be merged away and made again, and
    // an approval it gave in its first life outlasts it. So the records
    // must reach back at least as long as an approval can live (or, on a
    // network younger than that, to its first hour and a half). A server
    // that keeps less is treated as one that could not be asked.
    const root = await get("/");
    const [latest, life] = await Promise.all([server.getLatestLedger(), longestLife()]);
    const elder = Number(root.history_elder_ledger);
    if (!(elder <= Math.max(latest.sequence - life, 1024))) {
      throw new Unreachable(`the history server's records start at ledger ${root.history_elder_ledger}, too late to rule out an earlier life of this account`);
    }
    const first = (await get(`/accounts/${account}/transactions?order=asc&limit=1`))._embedded?.records?.[0];
    if (!first) throw new Unreachable("the history server knows no transaction for this account");
    if (first.successful !== true) throw new Error("the first transaction that names the account failed, so it is not the one that created it");
    const created = S.TransactionBuilder.fromXDR(first.envelope_xdr, passphrase);
    const signer = onlySignerAfterCreation(S, created.innerTransaction ?? created, account, assetOf(inv.token));
    const record = await get(`/transactions/${signer}`);
    const outer = S.TransactionBuilder.fromXDR(record.envelope_xdr, passphrase);
    const opening = outer.innerTransaction ?? outer;
    if (hex(opening.hash()) !== signer) throw new Error("the history server returned a different transaction from the one asked for");
    if (!record.successful) throw new Error("the transaction that should have opened the route failed");
    const expires = opensThisRoute(S, opening, { gateway, account, token: inv.token.contract, to: inv.address });
    if (expires === false) {
      throw new Error("the one transaction the account could authorise does something other than open this route, or authorises more than that");
    }
    return { created: hex((created.innerTransaction ?? created).hash()), opened: signer, expires };
  }

  /**
   * What a payer can check about a pay-in account before sending money to
   * it. Same shape as the invoice's own checks: `{ title, pass, mark, detail }`.
   */
  async function check(account, inv, state = null) {
    const s = state ?? await read(account, inv);
    const results = [];
    const add = (title, pass, detail, mark = pass ? "same" : "differs") => results.push({ title, pass, mark, detail });
    add("Nothing can sign for this account any more", s.locked,
      !s.exists ? "There is no such account." : s.locked ? "Its own key has weight zero and it has no other signer."
        : "A key can still sign for it, so its money can be sent anywhere.");
    // A route is only as good as what the account can receive and the gateway can move on.
    const wrong = !s.route ? "It has no route in the gateway."
      : s.route.to !== inv.address ? `Its route leads somewhere else: ${s.route.to}`
      : s.route.token !== inv.token.contract ? "Its route is for a different token."
      : s.route.floor < 0n ? "The route holds back less than nothing, so nothing could be passed on."
      : s.route.floor > s.balance ? "The route holds back more than the account has, so a payment would not be passed on in full."
      : s.native && s.route.floor < s.reserve ? "The route holds back less than the account must keep, so nothing could be passed on."
      : !s.native && !s.trust ? `The account cannot hold ${inv.token.symbol}.`
      : !s.native && !s.trust.authorized ? `The issuer has not authorised the account to hold ${inv.token.symbol}, so a payment to it would fail.`
      : !s.native && !s.trust.unlimited ? `The account limits how much ${inv.token.symbol} it can hold.`
      : s.landing === false ? `The issuer has not authorised the invoice's address to hold ${inv.token.symbol}, so nothing could be passed on to it.`
      : null;
    add("Its route leads to this invoice's address, in the invoice's token, and it can receive that token", wrong === null,
      wrong ?? `to ${s.route.to}`);
    const running = await desk.codeAt(gateway);
    if (loadWasm) {
      const expected = await sha256hex(await loadWasm("gateway"));
      add("The gateway runs the published code, which can move money only along a route and cannot be changed", running === expected,
        running === expected ? `sha256 ${running}` : `on chain ${running}, published ${expected}`);
    } else {
      add("The gateway's code", null, `sha256 ${running}`, "read");
    }
    const past = "It was locked by the transaction that created it, and all it could do afterwards was open this route";
    try {
      const h = await history(account, inv);
      // The approval the account signed for and the route the gateway holds must end together.
      if (s.route && h.expires !== s.route.expires) add(past, false, `It approved the gateway until ledger ${h.expires}, but its route says ${s.route.expires}.`);
      else add(past, true, `created in ${h.created}, opened in ${h.opened}; read from ${new URL(horizonUrl).host} and checked here`);
    } catch (err) {
      // Not being able to ask is reported as not checked. It is never a pass.
      if (err instanceof Unreachable) add(past, null, `Not checked: ${err.message}. Without this, do not pay the account.`, "unchecked");
      else add(past, false, String(err?.message ?? err).slice(0, 220));
    }
    add("The route is open, with time left to pay and to pass the money on", s.usable,
      !s.route ? "No route." : s.usable
        ? `Pay before ${when(s.payBy)}. The route ends about three days later (ledger ${s.route.expires}; the times are worked out from that at the network's present pace); money still in the account then stays there for good.`
        : "It has run out or is about to. Money sent now could stay in the account for good.");
    return results;
  }

  return {
    gateway,
    draft,
    plan,
    create,
    read,
    check,
    history,

    /**
     * The account the gateway remembers for an invoice's address: the newest
     * one with a route to it, or null. Anyone can put an account there, so
     * it still has to pass `check`.
     */
    find: async (inv) => (await view(gateway, "latest", addr(inv.address))) ?? null,

    /** `forward(account)`, ready for any account at all to sign: it moves what has arrived to the invoice's address. */
    forward: (from, account) => desk.prepare(from, new S.Contract(gateway).call("forward", addr(account))),

    /**
     * An ordinary payment to the pay-in account, of the kind an exchange
     * sends: one classic payment operation, no contract call. Returns an
     * unsigned transaction for `from` to sign.
     */
    async ordinaryPayment(from, account, inv, amount) {
      const tx = new S.TransactionBuilder(await server.getAccount(from), { fee: "1000", networkPassphrase: passphrase })
        .addOperation(S.Operation.payment({ destination: account, asset: assetOf(inv.token), amount: decimal(amount) }))
        .setTimeout(300).build();
      return tx.toXDR();
    },
  };
}
