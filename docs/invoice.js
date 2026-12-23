// One invoice, as the buyer sees it: read from the lockbox, checked rather
// than trusted, and payable from the buyer's own wallet.
//
// Like playground.js this module has no page code in it and takes the Stellar
// SDK as an argument. docs/pay.html draws it; `npm run invoice` and
// `npm run playground` run it from Node.
import { RPC_URL, deriveInvoiceAddress, ERRORS, patient } from "./playground.js";

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256hex = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));

/** An account that needs no funds: views are simulated, never submitted. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/** What the built-in asset contract means by its error numbers, where a payer can do something about it. */
const TOKEN_ERRORS = {
  6: "That wallet's account does not exist on testnet yet. Fund it with test XLM first.",
  8: "The amount must be more than zero.",
  10: "That wallet does not hold enough of this token (an account must also keep its minimum XLM reserve).",
  11: "That wallet is not authorised by the issuer to hold this token.",
  13: "That wallet has no trustline for this token, so it holds none of it.",
};

/** What the gateway means by its error numbers, said for someone using a pay-in address. */
const GATEWAY_SAYS = {
  1: "That account already has a route, and a route cannot be changed.",
  2: "That account has no route in the gateway, so nothing can be passed on from it.",
  4: "Nothing has arrived at the pay-in address yet. A payment from an exchange can take a few minutes.",
  5: "This pay-in address has run out. It can no longer pass money on.",
};

/**
 * A reason a person can act on, from whatever the network or a wallet said.
 * Error numbers mean different things in the token and in the lockbox, so
 * the caller says which one was being called.
 */
export function explain(err, calling = "lockbox") {
  const text = String(err?.message ?? err);
  const n = Number(/Error\(Contract, #(\d+)\)/.exec(text)?.[1]);
  if (n && calling === "token") return TOKEN_ERRORS[n] ?? `The token refused the transfer (error ${n}).`;
  if (n && calling === "gateway") return GATEWAY_SAYS[n] ?? `The gateway refused with error ${n}.`;
  if (n) return ERRORS[n] ? `The lockbox refused: ${ERRORS[n]}.` : `The lockbox refused with error ${n}.`;
  if (/Account not found|status code 404/i.test(text)) return TOKEN_ERRORS[6];
  return text.split("\n").find((l) => l.trim())?.trim().slice(0, 220) ?? text;
}

/**
 * @param {object} S  the Stellar SDK
 * @param {object} [options]
 * @param {string} [options.rpcUrl]
 * @param {(name: "tieout"|"collector") => Promise<Uint8Array>} [options.loadWasm]
 *   the contract files published with this page, to compare with what is on chain
 */
export function createInvoiceDesk(S, { rpcUrl = RPC_URL, loadWasm } = {}) {
  const server = patient(new S.rpc.Server(rpcUrl));
  const passphrase = S.Networks.TESTNET;
  const addr = (a) => new S.Address(a).toScVal();
  const u64 = (n) => S.nativeToScVal(BigInt(n), { type: "u64" });
  const i128 = (n) => S.nativeToScVal(BigInt(n), { type: "i128" });

  /** Reads a contract function by simulation. Nothing is signed or sent. */
  async function view(contract, fn, ...args) {
    const tx = new S.TransactionBuilder(new S.Account(NOBODY, "0"), { fee: "100", networkPassphrase: passphrase })
      .addOperation(new S.Contract(contract).call(fn, ...args)).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (S.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    return S.scValToNative(sim.result.retval);
  }

  /**
   * What runs at a contract address: the sha256 of its code, "built-in" for
   * a Stellar Asset Contract (the network's own token code, which no one
   * uploads), or null if nothing is deployed there.
   */
  async function codeAt(contract) {
    const key = S.xdr.LedgerKey.contractData(new S.xdr.LedgerKeyContractData({
      contract: new S.Address(contract).toScAddress(),
      key: S.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: S.xdr.ContractDataDurability.fromName("persistent"),
    }));
    const [entry] = (await server.getLedgerEntries(key)).entries;
    if (!entry) return null;
    // The SDK's own JSON form: "stellar_asset", or { wasm: "<sha256 hex>" }.
    const executable = JSON.parse(JSON.stringify(entry.val.value?.val?.instance?.executable ?? null));
    if (executable === "stellar_asset") return "built-in";
    // Anything else is not code of its own: since Protocol 30 a contract can
    // point at an entry that another contract owns and can rewrite. Such a
    // contract never counts as running any particular code.
    if (!/^[0-9a-f]{64}$/.test(executable?.wasm ?? "")) return "code another contract can replace";
    return executable.wasm;
  }

  /**
   * What the token is. Only a built-in asset contract is taken at its word:
   * its name is "native" or "CODE:ISSUER" and the network, not the issuer,
   * wrote its code. Anything else is a contract that can call itself what
   * it likes, so it is shown as unknown and the page will not pay with it.
   */
  async function tokenOf(contract) {
    const builtIn = (await codeAt(contract)) === "built-in";
    if (!builtIn) return { contract, builtIn, symbol: "units of an unverified token", issuer: null };
    const name = String(await view(contract, "name"));
    const [code, issuer = null] = name === "native" ? ["XLM"] : name.split(":");
    return { contract, builtIn, symbol: code, issuer };
  }

  /**
   * Refuses a simulated payment unless the one thing it asks the payer to
   * authorise is `transfer(from, to, amount)` on the token, with nothing
   * nested inside it. A wallet signs the whole transaction, so this is
   * what stands between "one transfer" and whatever a contract asked for.
   */
  function onlyTheTransfer(sim, token, from, to, amount) {
    const auth = JSON.parse(JSON.stringify(sim.result?.auth ?? [], (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    const fn = auth[0]?.root_invocation?.function?.contract_fn;
    const ok = auth.length === 1 && auth[0].root_invocation.sub_invocations?.length === 0
      && fn?.contract_address === token && fn.function_name === "transfer" && fn.args?.length === 3
      && fn.args[0].address === from && fn.args[1].address === to && fn.args[2].i128 === amount.toString();
    if (!ok) throw new Error("The transfer would ask the wallet to authorise something other than this one payment, so it was not prepared.");
  }

  /** Signs nothing: sends an already signed transaction and waits for its result. */
  async function submit(signedXdr) {
    const sent = await server.sendTransaction(S.TransactionBuilder.fromXDR(signedXdr, passphrase));
    if (sent.status === "ERROR") {
      const why = JSON.parse(JSON.stringify(sent.errorResult ?? null))?.result;
      throw new Error(`The network turned the transaction away before including it${typeof why === "string" ? ` (${why})` : ""}.`);
    }
    const res = await server.pollTransaction(sent.hash, { attempts: 90, sleepStrategy: () => 1000 });
    if (res.status !== "SUCCESS") throw new Error(`Transaction ${sent.hash} ended ${res.status}.`);
    return {
      hash: sent.hash, ledger: res.ledger, fee: BigInt(res.resultXdr?.feeCharged ?? 0),
      value: res.returnValue ? S.scValToNative(res.returnValue) : undefined,
    };
  }

  /** One contract call from `source`, simulated and ready for that account to sign. */
  async function prepare(source, op, vet = () => {}) {
    const account = await server.getAccount(source);
    const tx = new S.TransactionBuilder(account, { fee: "100000", networkPassphrase: passphrase })
      .addOperation(op).setTimeout(300).build();
    const sim = await server.simulateTransaction(tx);
    if (S.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    vet(sim);
    return S.rpc.assembleTransaction(tx, sim).build().toXDR();
  }

  return {
    passphrase,
    loadWasm,
    server,
    view,
    codeAt,
    prepare,

    /** Everything on the invoice, read from the lockbox and the token. */
    async load(lockbox, number) {
      const [config, invoice, address] = await Promise.all([
        view(lockbox, "config"), view(lockbox, "invoice", u64(number)), view(lockbox, "invoice_address", u64(number)),
      ]);
      const [token, waiting, derived, deployed] = await Promise.all([
        tokenOf(config.token),
        view(config.token, "balance", addr(address)),
        deriveInvoiceAddress(S, passphrase, lockbox, {
          invoice: number, amount: invoice.amount, customer: invoice.customer, customerId: invoice.customer_id ?? null,
        }),
        codeAt(address),
      ]);
      const status = invoice.status[0];
      const due = status === "Cancelled" ? 0n : invoice.amount - invoice.paid;
      // What is still to be sent, counting money on its way. Money beyond that is an overpayment.
      const outstanding = due > waiting ? due - waiting : 0n;
      return {
        lockbox, number: BigInt(number), address, derived, token,
        amount: invoice.amount, paid: invoice.paid, due, waiting, outstanding, status,
        customer: invoice.customer, customerId: invoice.customer_id ?? null,
        seller: config.seller, treasury: config.treasury,
        collectorHash: hex(config.collector_hash), collectorDeployed: deployed !== null, deployedCode: deployed,
        // What a buyer sees: money on its way counts, though it is not booked until someone collects.
        state: status === "Cancelled" ? "Cancelled" : status === "Paid" ? "Paid"
          : outstanding === 0n ? "Paid, waiting to be collected" : waiting > 0n || invoice.paid > 0n ? "Part paid" : "Open",
      };
    },

    /**
     * What a program can check for a buyer, and what it cannot. Each result
     * is `{ title, pass, mark, detail }`. `pass` is true or false for a
     * comparison this code made, and null for the two things it only
     * reports: a fact read from the lockbox, and the question only the
     * buyer can answer.
     */
    async check(inv) {
      const results = [];
      const add = (title, pass, detail, mark = pass ? "same" : "differs") => results.push({ title, pass, mark, detail });
      add("The address is the one the recorded terms imply", inv.derived === inv.address,
        "Worked out here from the lockbox's address, the invoice number, the amount and the refund recipient, and compared with the lockbox's own answer.");
      const running = await codeAt(inv.lockbox);
      if (loadWasm) {
        const [lockboxFile, collectorFile] = await Promise.all([loadWasm("tieout"), loadWasm("collector")]);
        const [expected, expectedCollector] = await Promise.all([sha256hex(lockboxFile), sha256hex(collectorFile)]);
        add("The lockbox runs the published code", running === expected,
          running === expected ? `sha256 ${running}` : `on chain ${running}, published ${expected}`);
        // The lockbox's code is what it runs now. A contract can have run other
        // code before, so what already sits at the address is looked at too.
        const there = inv.deployedCode ?? null;
        add("Only the published collector is, or can ever be, deployed at this address",
          inv.collectorHash === expectedCollector && (there === null || there === expectedCollector),
          there !== null && there !== expectedCollector ? `Something else already runs at this address: ${there}`
            : `sha256 ${inv.collectorHash}; ${there === null ? "nothing is deployed there yet" : "that is what runs there now"}`);
      } else {
        add("The lockbox's code", null, `sha256 ${running}`, "read");
      }
      add("The token is a Stellar asset, not a contract somebody wrote", inv.token.builtIn,
        !inv.token.builtIn ? `${inv.token.contract} runs code of its own, which could do anything when asked to transfer.`
          : inv.token.issuer ? `${inv.token.symbol}, issued by ${inv.token.issuer}. Anyone can issue an asset with this code, so check the issuer.`
            : "XLM, the network's own currency.");
      add("Collected money can only go to one treasury, fixed when the lockbox was deployed", null, inv.treasury, "read");
      add("This lockbox belongs to the seller you mean to pay, and the terms are what you agreed", null,
        `Nobody can check this for you. Anyone can deploy the same code with their own treasury, so compare ${inv.lockbox} with the address your seller gave you.`, "you");
      return results;
    },

    /** Whether an account exists on testnet, and how much of the invoice's token it holds. */
    async wallet(address, inv) {
      try {
        await server.getAccount(address);
      } catch {
        return { exists: false, balance: 0n };
      }
      try {
        return { exists: true, balance: await view(inv.token.contract, "balance", addr(address)) };
      } catch {
        return { exists: true, balance: 0n }; // no trustline
      }
    },

    /** Test XLM from the faucet for an account that has none. Testnet only. */
    fund: (address) => server.requestAirdrop(address),

    /**
     * The payment itself: one call to the token, `transfer(from, invoice
     * address, amount)`. The lockbox is not called and knows nothing yet.
     * Returns an unsigned transaction for `from`'s wallet to sign.
     */
    payment(from, inv, amount) {
      if (!inv.token.builtIn) throw new Error("This lockbox takes a token that is not a Stellar asset. This page does not pay with tokens it cannot vouch for.");
      return prepare(from, new S.Contract(inv.token.contract).call("transfer", addr(from), addr(inv.address), i128(amount)),
        (sim) => onlyTheTransfer(sim, inv.token.contract, from, inv.address, BigInt(amount)));
    },

    /** `collect(invoice)`, ready for any account at all to sign. */
    collection: (from, inv) => prepare(from, new S.Contract(inv.lockbox).call("collect", u64(inv.number))),

    submit,

    /** A wallet made in this tab and thrown away with it: for trying the flow without installing anything. */
    async throwaway() {
      const kp = S.Keypair.random();
      await server.requestAirdrop(kp.publicKey());
      return {
        name: "a throwaway test wallet",
        address: kp.publicKey(),
        sign: async (xdr) => {
          const tx = S.TransactionBuilder.fromXDR(xdr, passphrase);
          tx.sign(kp);
          return tx.toXDR();
        },
      };
    },
  };
}
