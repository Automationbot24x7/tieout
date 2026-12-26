// The tour on the front page: a lockbox of your own on testnet, and somebody
// to play each part in it.
//
// There is no page code here. docs/index.html draws the steps, and
// `npm run playground` runs them from Node, with assertions. Each is
// prepared, sent and waited for by invoice.js, like a payment from anybody's
// wallet.
//
// Every key is made here, funded by the testnet faucet, and never leaves the
// caller. The lockbox's token is test XLM, through its Stellar Asset Contract,
// so no asset has to be issued first.
import { deriveInvoiceAddress, ERRORS, fromUnits } from "./base.js";
import { authorisesOnly, createInvoiceDesk, explain } from "./invoice.js";
import { fromHex, ledgerKeys, readEntries } from "./ledger.js";

/**
 * @param {object} S  the Stellar SDK (`window.StellarSdk`, or the npm package)
 * @param {object} options
 * @param {{lockbox: string, collector: string}} options.code  sha256 of the two contracts, hex
 * @param {(name: "tieout"|"collector") => Promise<Uint8Array>} [options.loadWasm]
 *   used only if the code is not on the network, which is the case after a testnet reset
 * @param {(event: object) => void} [options.onEvent]  progress, for a page to show
 */
export function createPlayground(S, { code, loadWasm, onEvent = () => {}, rpcUrl, forceUpload = false }) {
  // It is the faucet's money, so a dear network fee is paid and not asked about. Uploading the contracts' code has one.
  const desk = createInvoiceDesk(S, { rpcUrl, dear: async () => true });
  const { passphrase, view } = desk;
  const token = S.Asset.native().contractId(passphrase);
  const wallets = {};
  const invoices = [];
  let lockbox = null;
  let requests = 0;

  const addr = (a) => new S.Address(a).toScVal();
  const i128 = (n) => S.nativeToScVal(BigInt(n), { type: "i128" });
  const u64 = (n) => S.nativeToScVal(BigInt(n), { type: "u64" });
  const pub = (name) => wallets[name].address;

  /** What went wrong, in words, with the contract's own name for it if it was the lockbox that refused. */
  function told(err) {
    const refusal = err.contract === lockbox ? ERRORS[/Error\(Contract, #(\d+)\)/.exec(err.message)?.[1]] : undefined;
    return Object.assign(new Error(explain(err, { token }), { cause: err }), { refusal });
  }
  const say = (who, what, why) => onEvent({ type: why.refusal ? "refused" : "failed", who, what, error: why.refusal ?? why.message });

  /** Has one of the four do something, and waits until it is done. `signs` is the one call that this authorises, if it is not something that anybody may do. */
  async function send(who, what, op, signs = null) {
    onEvent({ type: "working", who, what });
    for (let attempt = 1; ; attempt++) {
      try {
        const { hash, value } = await desk.submit(await wallets[who].sign(await desk.prepare(pub(who), op, (sim) => authorisesOnly(sim, signs))));
        onEvent({ type: "done", who, what, hash });
        return { hash, value };
      } catch (err) {
        // A call names the ledger entries it will touch when it is prepared.
        // If another transaction lands first and changes them, this one fails
        // with no effect, and is prepared again for how things stand then.
        if (err.failed && attempt < 3) continue;
        const why = told(err);
        say(who, what, why);
        throw why;
      }
    }
  }
  const call = (who, what, fn, ...args) => send(who, what, new S.Contract(lockbox).call(fn, ...args), who === "seller" ? { contract: lockbox, fn, args } : null);
  /** The buyer's ordinary token transfer, to wherever. */
  const transfer = (what, to, amount) => {
    const args = [addr(pub("buyer")), addr(to), i128(amount)];
    return send("buyer", what, new S.Contract(token).call("transfer", ...args), { contract: token, fn: "transfer", args });
  };
  const refunding = (receipt, request, to) => ["refund", addr(pub("seller")), u64(receipt.id), u64(request), i128(receipt.credit), addr(to)];
  const balanceOf = (address) => view(token, "balance", addr(address));

  return {
    token,
    get lockbox() { return lockbox; },
    get invoices() { return invoices; },
    accounts: () => Object.fromEntries(Object.entries(wallets).map(([name, { address }]) => [name, address])),

    /** Four new accounts from the faucet, then a lockbox the seller deploys. */
    async start() {
      const funding = { who: "faucet", what: "Four new test accounts are funded by the testnet faucet" };
      onEvent({ type: "working", ...funding });
      await Promise.all(["seller", "buyer", "treasury", "passerby"].map(async (name) => { wallets[name] = await desk.throwaway(); }));
      onEvent({ type: "done", ...funding });

      for (const [name, file, hash] of [["collector", "collector", code.collector], ["lockbox", "tieout", code.lockbox]]) {
        if (!forceUpload && (await readEntries(desk.server, [ledgerKeys(S).code(hash)]))[0]) continue;
        if (!loadWasm) throw new Error("The contract code is not on testnet, which usually means testnet was reset. Run `npm run fresh`.");
        await send("seller", `Seller uploads the ${name} code`, S.Operation.uploadContractWasm({ wasm: await loadWasm(file) }));
      }
      // Even XLM has a contract only once somebody has asked for it.
      if ((await desk.codeAt(token)) === null) await send("seller", "Seller puts XLM's own contract on the network", S.Operation.createStellarAssetContract({ asset: S.Asset.native() }));

      const creation = S.Operation.createCustomContract({
        address: new S.Address(pub("seller")),
        wasmHash: fromHex(code.lockbox),
        // seller, treasury, token, maker, checker, collector code. Maker and
        // checker must differ; here the seller makes and the treasury checks.
        constructorArgs: [addr(pub("seller")), addr(pub("treasury")), addr(token), addr(pub("seller")), addr(pub("treasury")),
          S.nativeToScVal(fromHex(code.collector))],
      });
      const deployed = await send("seller", "Seller deploys a lockbox", creation, { creates: creation.body.value.hostFunction });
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
      const emptyBefore = (await desk.codeAt(inv.address)) === null;
      const r = await transfer(`Buyer sends ${fromUnits(amount)} XLM to invoice ${number}'s address`, inv.address, amount);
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
      const r = await call("seller", `Seller refunds ${fromUnits(receipt.credit)} XLM to the buyer`, ...refunding(receipt, ++requests, receipt.refund_to));
      return { hash: r.hash };
    },

    /** The seller tries to send that credit to the seller's own account. Returns the name of the refusal. */
    async refundToSeller(receipt) {
      const what = "Seller tries to send the buyer's credit to the seller's own account";
      onEvent({ type: "working", who: "seller", what });
      const theft = new S.Contract(lockbox).call(...refunding(receipt, requests + 1, pub("seller")));
      const why = await desk.prepare(pub("seller"), theft, () => {}).then(() => new Error("Expected the contract to refuse, and it did not."), told);
      say("seller", what, why);
      if (!why.refusal) throw why;
      return why.refusal;
    },

    /** The buyer sends money to the lockbox itself, with nothing to say what it is for, and anyone books it. */
    async missend(amount) {
      const sent = await transfer(`Buyer sends ${fromUnits(amount)} XLM straight to the lockbox, with no invoice`, lockbox, amount);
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
          const [record, waiting, runs] = await Promise.all([
            view(lockbox, "invoice", u64(inv.number)), balanceOf(inv.address), desk.codeAt(inv.address)]);
          return { ...inv, paid: record.paid, status: record.status[0], waiting, deployed: runs !== null };
        })),
      ]);
      const b = status.books;
      return {
        lockbox,
        balance: status.balance,
        books: { applied: b.applied, credits: b.credits, parked: b.parked, reserved: b.reserved, swept: b.swept },
        shortfall: status.shortfall,
        unbooked: status.unbooked,
        tiesOut: status.balance === b.applied + b.credits + b.parked + b.reserved + status.unbooked,
        treasury,
        invoices: records,
      };
    },
  };
}
