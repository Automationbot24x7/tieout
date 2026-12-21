// A lockbox of your own, on testnet, driven from a web page.
//
// This module has no page code in it. It takes the Stellar SDK as an argument
// and runs in a browser (docs/index.html) and in Node (`npm run playground`,
// which runs the same steps with assertions).
//
// Every key is made here, funded by the testnet faucet, and never leaves the
// caller. The lockbox's token is test XLM, through its Stellar Asset Contract,
// so no asset has to be issued first.

export const RPC_URL = "https://soroban-testnet.stellar.org";
export const UNIT = 10_000_000n;

/** Mirrors `Error` in contracts/tieout/src/types.rs. `npm test` checks that it does. */
export const ERRORS = [
  null, "InvoiceExists", "InvoiceNotFound", "InvalidAmount", "InvalidAddress", "NothingToCollect",
  "NothingToSweep", "ReceiptNotFound", "NotAuthorized", "WrongRecipient", "NoCredit", "RequestUsed",
  "Shortfall", "ProposalExists", "ProposalNotFound", "EvidenceUsed", "ExceedsParked", "NothingDue",
  "ProposalsPending", "TooMany", "InvoiceNotOpen", "WrongToken", "NoShortfall",
  "ProposalChanged",
];

/** "12.5" to 125000000n. Throws on anything that is not a positive amount with at most 7 decimals. */
export function toUnits(text) {
  const m = /^\s*(\d{1,12})(?:\.(\d{1,7}))?\s*$/.exec(String(text));
  if (!m) throw new Error("Enter an amount like 25 or 12.5, with at most 7 decimals.");
  const n = BigInt(m[1]) * UNIT + BigInt((m[2] ?? "").padEnd(7, "0"));
  if (n <= 0n) throw new Error("The amount must be more than zero.");
  return n;
}

/** 125000000n to "12.5". */
export function fromUnits(n) {
  const v = BigInt(n);
  const s = (v < 0n ? -v : v).toString().padStart(8, "0");
  const whole = s.slice(0, -7).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(-7).replace(/0+$/, "");
  return `${v < 0n ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

// ---- the invoice address, derived here rather than asked for -----------------------

function be(value, bytes) {
  let v = BigInt.asUintN(bytes * 8, BigInt(value));
  const out = new Uint8Array(bytes);
  for (let i = bytes - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

async function sha256(...parts) {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", all));
}

function scAddress(S, address) {
  if (S.StrKey.isValidEd25519PublicKey(address)) {
    // SC_ADDRESS_TYPE_ACCOUNT, PUBLIC_KEY_TYPE_ED25519, the key
    return [be(0, 4), be(0, 4), new Uint8Array(S.StrKey.decodeEd25519PublicKey(address))];
  }
  // SC_ADDRESS_TYPE_CONTRACT, the contract ID
  return [be(1, 4), new Uint8Array(S.StrKey.decodeContract(address))];
}

/**
 * The address an invoice must have, worked out from its terms with the byte
 * layouts written by hand. The same derivation as app/address.mjs and as
 * `salt_of` in the contract; the playground compares it with what the
 * contract returns.
 */
export async function deriveInvoiceAddress(S, passphrase, lockbox, { invoice, amount, customer, customerId = null }) {
  const hasId = customerId !== null && customerId !== undefined;
  const salt = await sha256(
    be(invoice, 8), be(amount, 16), new Uint8Array([hasId ? 1 : 0]), be(hasId ? customerId : 0, 8),
    be(18, 4), // SCV_ADDRESS
    ...scAddress(S, customer),
  );
  const id = await sha256(
    be(8, 4), // ENVELOPE_TYPE_CONTRACT_ID
    await sha256(new TextEncoder().encode(passphrase)),
    be(0, 4), // CONTRACT_ID_PREIMAGE_FROM_ADDRESS
    ...scAddress(S, lockbox),
    salt,
  );
  return S.StrKey.encodeContract(id);
}

const fromHex = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));

// ---- the playground ---------------------------------------------------------------

export class Refused extends Error {
  constructor(name, detail) {
    super(name);
    this.refusal = name;
    this.detail = detail;
  }
}

/**
 * @param {object} S  the Stellar SDK (`window.StellarSdk`, or the npm package)
 * @param {object} options
 * @param {{lockbox: string, collector: string}} options.code  sha256 of the two contracts, hex
 * @param {(name: "tieout"|"collector") => Promise<Uint8Array>} [options.loadWasm]
 *   used only if the code is not on the network, which is the case after a testnet reset
 * @param {(event: object) => void} [options.onEvent]  progress, for a page to show
 */
/**
 * The public RPC server turns a simulation away when it is busy ("preflight
 * queue full; retry later"). That says nothing about the transaction, so
 * wait a little and ask again, up to five times. Any other failure is
 * passed on at once. Returns the same server, now patient.
 */
export function patient(server, pause = (attempt) => new Promise((r) => setTimeout(r, 700 * attempt))) {
  const simulate = server.simulateTransaction.bind(server);
  server.simulateTransaction = async (tx) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await simulate(tx);
      } catch (err) {
        const busy = /queue full|retry later|too many requests|\b(429|502|503)\b/i.test(String(err?.message ?? err));
        if (!busy || attempt === 5) throw err;
        await pause(attempt);
      }
    }
  };
  return server;
}

export function createPlayground(S, { code, loadWasm, onEvent = () => {}, rpcUrl = RPC_URL, forceUpload = false }) {
  const server = patient(new S.rpc.Server(rpcUrl));
  const passphrase = S.Networks.TESTNET;
  const token = S.Asset.native().contractId(passphrase);
  const keys = {};
  const invoices = [];
  let lockbox = null;
  let requests = 0;

  const addr = (a) => new S.Address(a).toScVal();
  const i128 = (n) => S.nativeToScVal(BigInt(n), { type: "i128" });
  const u64 = (n) => S.nativeToScVal(BigInt(n), { type: "u64" });
  const pub = (name) => keys[name].publicKey();

  function explain(simError) {
    const n = /Error\(Contract, #(\d+)\)/.exec(simError)?.[1];
    if (n) return new Refused(ERRORS[Number(n)] ?? `error ${n}`, simError);
    if (/Error\(Auth,/.test(simError)) return new Refused("NotAuthorized", simError);
    return new Error(simError.split("\n").find((l) => l.trim())?.trim().slice(0, 200) ?? simError);
  }

  async function build(kp, op) {
    const account = await server.getAccount(kp.publicKey());
    return new S.TransactionBuilder(account, { fee: "100000", networkPassphrase: passphrase })
      .addOperation(op).setTimeout(180).build();
  }

  /** Signs one contract call with `who`'s key, submits it and waits for the result. */
  async function send(who, what, op) {
    onEvent({ type: "working", who, what });
    try {
      // A call names the ledger entries it will touch when it is simulated.
      // If another transaction lands first and changes them, this one fails
      // with no effect, and is simulated again against the new state.
      let sent, res;
      for (let attempt = 1; ; attempt++) {
        const tx = await build(keys[who], op);
        const sim = await server.simulateTransaction(tx);
        if (S.rpc.Api.isSimulationError(sim)) throw explain(sim.error);
        const prepared = S.rpc.assembleTransaction(tx, sim).build();
        prepared.sign(keys[who]);
        sent = await server.sendTransaction(prepared);
        if (sent.status === "ERROR") throw new Error("The network turned the transaction away before including it. Try again.");
        res = await server.pollTransaction(sent.hash, { attempts: 90, sleepStrategy: () => 1000 });
        if (res.status === "SUCCESS") break;
        if (attempt === 3) throw new Error(`Transaction ${sent.hash} ended ${res.status}.`);
      }
      const value = res.returnValue ? S.scValToNative(res.returnValue) : undefined;
      onEvent({ type: "done", who, what, hash: sent.hash });
      return { hash: sent.hash, value };
    } catch (err) {
      onEvent({ type: err instanceof Refused ? "refused" : "failed", who, what, error: err.refusal ?? err.message });
      throw err;
    }
  }

  /** Reads from a contract without sending anything. */
  async function view(contract, fn, ...args) {
    const tx = await build(keys.seller, new S.Contract(contract).call(fn, ...args));
    const sim = await server.simulateTransaction(tx);
    if (S.rpc.Api.isSimulationError(sim)) throw explain(sim.error);
    return S.scValToNative(sim.result.retval);
  }

  const call = (who, what, fn, ...args) => send(who, what, new S.Contract(lockbox).call(fn, ...args));

  async function codeIsOnNetwork(hash) {
    const key = S.xdr.LedgerKey.contractCode(new S.xdr.LedgerKeyContractCode({ hash: fromHex(hash) }));
    return (await server.getLedgerEntries(key)).entries.length > 0;
  }

  /** Whether any contract exists at `address`. */
  async function deployedAt(address) {
    const key = S.xdr.LedgerKey.contractData(new S.xdr.LedgerKeyContractData({
      contract: new S.Address(address).toScAddress(),
      key: S.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: S.xdr.ContractDataDurability.fromName("persistent"),
    }));
    return (await server.getLedgerEntries(key)).entries.length > 0;
  }

  const balanceOf = (address) => view(token, "balance", addr(address));

  return {
    token,
    get lockbox() { return lockbox; },
    get invoices() { return invoices; },
    accounts: () => Object.fromEntries(Object.keys(keys).map((n) => [n, pub(n)])),

    /** Four new accounts from the faucet, then a lockbox the seller deploys. */
    async start() {
      for (const name of ["seller", "buyer", "treasury", "passerby"]) keys[name] = S.Keypair.random();
      onEvent({ type: "working", who: "faucet", what: "Four new test accounts are funded by the testnet faucet" });
      await Promise.all(Object.keys(keys).map((n) => server.requestAirdrop(pub(n))));
      onEvent({ type: "done", who: "faucet", what: "Four new test accounts are funded by the testnet faucet" });

      for (const [name, hash] of [["collector", code.collector], ["tieout", code.lockbox]]) {
        if (!forceUpload && await codeIsOnNetwork(hash)) continue;
        if (!loadWasm) throw new Error("The contract code is not on testnet, which usually means testnet was reset. Run `npm run fresh`.");
        const wasm = await loadWasm(name);
        await send("seller", `Seller uploads the ${name === "tieout" ? "lockbox" : "collector"} code`,
          S.Operation.uploadContractWasm({ wasm }));
      }

      const deployed = await send("seller", "Seller deploys a lockbox", S.Operation.createCustomContract({
        address: new S.Address(pub("seller")),
        wasmHash: fromHex(code.lockbox),
        // seller, treasury, token, maker, checker, collector code. Maker and
        // checker must differ; here the seller makes and the treasury checks.
        constructorArgs: [addr(pub("seller")), addr(pub("treasury")), addr(token), addr(pub("seller")), addr(pub("treasury")),
          S.nativeToScVal(fromHex(code.collector))],
      }));
      lockbox = deployed.value;
      return { lockbox, hash: deployed.hash };
    },

    /** The seller records an invoice for the buyer. */
    async invoice(amount) {
      const number = invoices.length + 1;
      const r = await call("seller", `Seller records invoice ${number} for ${fromUnits(amount)} XLM`,
        "create_invoice", u64(number), i128(amount), addr(pub("buyer")));
      const derived = await deriveInvoiceAddress(S, passphrase, lockbox, { invoice: number, amount, customer: pub("buyer") });
      const inv = { number, amount: BigInt(amount), address: r.value, derived, hash: r.hash };
      invoices.push(inv);
      return inv;
    },

    /** The buyer sends money to the invoice's address. An ordinary token transfer: the lockbox is not called. */
    async pay(number, amount) {
      const inv = invoices[number - 1];
      const emptyBefore = !(await deployedAt(inv.address));
      const r = await send("buyer", `Buyer sends ${fromUnits(amount)} XLM to invoice ${number}'s address`,
        new S.Contract(token).call("transfer", addr(pub("buyer")), addr(inv.address), i128(amount)));
      return { hash: r.hash, emptyBefore };
    },

    /** A passer-by, who has no role at all, moves the money into the lockbox. */
    async collect(number) {
      const r = await call("passerby", `A passer-by collects invoice ${number}`, "collect", u64(number));
      return { hash: r.hash, collected: r.value };
    },

    /** A passer-by collects several invoice addresses in one transaction. */
    async collectMany(numbers) {
      const r = await call("passerby", `A passer-by collects ${numbers.length} invoices in one transaction`,
        "collect_many", S.xdr.ScVal.scvVec(numbers.map(u64)));
      return { hash: r.hash, collected: r.value };
    },

    /** The receipt for `number` that still has a refundable credit, if any. */
    async creditOn(number) {
      const { books } = await view(lockbox, "status");
      for (let id = Number(books.receipts); id >= 1; id--) {
        const receipt = await view(lockbox, "receipt", u64(id));
        if (Number(receipt.invoice) === number && receipt.credit > 0n) return { id, ...receipt };
      }
      return null;
    },

    /** The seller sends a receipt's credit back to the recipient recorded on it. */
    async refund(receipt) {
      const r = await call("seller", `Seller refunds ${fromUnits(receipt.credit)} XLM to the buyer`,
        "refund", addr(pub("seller")), u64(receipt.id), u64(++requests), i128(receipt.credit), addr(receipt.refund_to));
      return { hash: r.hash };
    },

    /** The seller tries to send that credit to the seller's own account. Returns the name of the refusal. */
    async refundToSeller(receipt) {
      const what = "Seller tries to send the buyer's credit to the seller's own account";
      onEvent({ type: "working", who: "seller", what });
      const tx = await build(keys.seller, new S.Contract(lockbox).call(
        "refund", addr(pub("seller")), u64(receipt.id), u64(requests + 1), i128(receipt.credit), addr(pub("seller"))));
      const sim = await server.simulateTransaction(tx);
      if (!S.rpc.Api.isSimulationError(sim)) throw new Error("Expected the contract to refuse, and it did not.");
      const refusal = explain(sim.error).refusal ?? "refused";
      onEvent({ type: "refused", who: "seller", what, error: refusal });
      return refusal;
    },

    /** The buyer sends money to the lockbox itself, with nothing to say what it is for, and anyone books it. */
    async missend(amount) {
      const sent = await send("buyer", `Buyer sends ${fromUnits(amount)} XLM straight to the lockbox, with no invoice`,
        new S.Contract(token).call("transfer", addr(pub("buyer")), addr(lockbox), i128(amount)));
      const parked = await call("passerby", "A passer-by asks the lockbox to book what it holds", "park");
      return { hash: sent.hash, parkHash: parked.hash, parked: parked.value };
    },

    /** Anyone sends the applied cash to the treasury. There is no argument for where it goes. */
    async sweep() {
      const r = await call("passerby", "A passer-by sweeps applied cash to the treasury", "sweep");
      return { hash: r.hash, swept: r.value };
    },

    /** Everything a page needs to draw: the books, each invoice, each balance. */
    async state() {
      const [status, treasury, records] = await Promise.all([
        view(lockbox, "status"),
        balanceOf(pub("treasury")),
        Promise.all(invoices.map(async (inv) => {
          const [record, waiting, deployed] = await Promise.all([
            view(lockbox, "invoice", u64(inv.number)), balanceOf(inv.address), deployedAt(inv.address)]);
          return { ...inv, paid: record.paid, status: record.status[0], waiting, deployed };
        })),
      ]);
      const b = status.books;
      return {
        lockbox,
        balance: status.balance,
        books: { applied: b.applied, credits: b.credits, parked: b.parked, reserved: b.reserved, swept: b.swept },
        shortfall: status.shortfall,
        unbooked: status.unbooked,
        tiesOut: status.shortfall === 0n && status.balance === b.applied + b.credits + b.parked + b.reserved + status.unbooked,
        treasury,
        invoices: records,
      };
    },
  };
}
