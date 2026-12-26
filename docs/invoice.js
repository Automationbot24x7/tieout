// One invoice, as the buyer sees it: read from the lockbox, checked rather
// than trusted, and payable from the buyer's own wallet.
//
// It has no page code in it and takes the Stellar SDK as an argument.
// docs/pay.html draws it; `npm run invoice` and `npm run playground` run it
// from Node.
import { createHistory, NoAnswer } from "./history.js";
import { executableOf, hex, instanceStorage, ledgerKeys, plain, readAsOf, readEntries, stored, wantsMemo, WANTS_MEMO } from "./ledger.js";
import { deriveInvoiceAddress, ERRORS, fromUnits, rpcServer } from "./base.js";
import { PAGE, pagesOf } from "./journal.js";

const sha256hex = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));

/** The contract numbers invoices with 64 bits. */
export const MAX_NUMBER = (1n << 64n) - 1n;
export const isNumber = (text) => /^\d{1,20}$/.test(text) && BigInt(text) <= MAX_NUMBER;

/** An account that needs no funds: views are simulated, never submitted. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/** How much may happen between the moment a call is prepared and the moment it gets there: that many receipts, and entries in the journal. */
const SPARE = 8;

/**
 * Leaves room in a call to a lockbox for what others do before it gets there.
 *
 * A transaction names the records it will write and how much work it will
 * do, and the network turns it down if it then needs more. The server fills
 * that in for the lockbox as it is at that moment. By the time the call has
 * been signed and sent, somebody else's may have taken the number its receipt
 * would have had. A stranger may have sent the lockbox a speck of dust, which
 * whoever calls it next has to book. And either can be what fills a page of
 * the journal, which is then put away in a record of its own. So this names
 * the next few receipts too, and that page if it is nearly full.
 *
 * Every record that is named counts as written if it is there, so there have
 * to be bytes for them as well. All of this costs about a thousandth of an
 * XLM. What the page would cost comes back unless this call fills it.
 */
export function makeRoom(S, { transactionData: named, stateChanges = [] }) {
  const key = ledgerKeys(S), id = (k) => k.toXDR("base64"), made = new Set(stateChanges.filter((c) => c.type === "created").map((c) => id(c.key)));
  for (const { key: changed, after } of stateChanges) {
    const { contract: lockbox, key: which } = plain(changed).contract_data ?? {};
    const books = which === "ledger_key_contract_instance" ? instanceStorage(S, { val: after.data }).get("Books") : null;
    if (typeof books?.receipts !== "bigint") continue;
    const receipt = (more) => key.record(lockbox, "Receipt", S.nativeToScVal(books.receipts + BigInt(more), { type: "u64" })), [page, on] = pagesOf(books.entries);
    const receipts = made.has(id(receipt(0))) ? Array.from({ length: SPARE }, (_, i) => receipt(i + 1)) : [];
    const pages = on + SPARE + 1 >= PAGE ? [key.record(lockbox, "Journal", S.nativeToScVal(page, { type: "u32" }))] : [];
    const { resources, resource_fee: fee } = plain(named.appendFootprint([], [...receipts, ...pages]).build());
    named.setResources(resources.instructions + 1_000_000, resources.disk_read_bytes, resources.write_bytes + 512 * (receipts.length + 1) + 3_000 * pages.length)
      .setResourceFee(BigInt(fee) + 200_000n + 5_000_000n * BigInt(pages.length));
  }
}

/**
 * What a call may cost in network fees before somebody is asked about it, in
 * stroops: 1 XLM. The usual is a few hundredths. A server that answers a
 * simulation with other people's expired records in it could otherwise have
 * a payer spend ten times as much on bringing those back. Calls that do more
 * than others have a limit of their own.
 */
export const USUAL_FEE = 10_000_000n;

/** What the built-in asset contract means by its error numbers, where someone can do something about it. */
const TOKEN_SAYS = {
  6: "An account in this transaction does not exist on testnet yet. Fund it with test XLM first.",
  8: "The amount must be more than zero.",
  10: "An account cannot hold what this would leave it with: the one paying has too little of this token (it must also keep its minimum XLM reserve), or the one being paid is at the limit of its trustline.",
  11: "An account in this transaction is not authorised by the issuer to hold this token.",
  13: "An account in this transaction has no trustline for this token, so it can neither hold nor receive it.",
  14: "There is no account at that address yet, and it takes at least 1 XLM to create one.",
};

/** What the gateway means by its error numbers, said for someone using a pay-in address. */
const GATEWAY_SAYS = {
  1: "That account already has a route, and a route cannot be changed.",
  2: "That account has no route in the gateway, so nothing can be passed on from it.",
  4: "Nothing has arrived at the pay-in address yet. A payment from an exchange can take a few minutes.",
  5: "This pay-in address has run out. It can no longer pass money on.",
};

/** What the lockbox means by its error numbers. Each is followed by the contract's own name for it. */
const LOCKBOX_SAYS = {
  1: "An invoice with that number is already recorded. A number is used once, and its terms cannot change.",
  2: "The lockbox has no invoice with that number.",
  3: "That amount is not possible here: it is nothing, or more than there is.",
  4: "The lockbox itself cannot be named there.",
  5: "There is nothing to collect at that address. Someone may have collected it already.",
  6: "There is no applied cash to sweep. Someone may have swept it already.",
  7: "There is no such receipt.",
  8: "Only the seller, or the customer a credit belongs to, can ask for it to be refunded.",
  9: "A credit can only go back to the recipient recorded on its receipt.",
  10: "That receipt has no credit left.",
  11: "This refund has already been sent.",
  12: "The token's issuer took money out of the lockbox. Nothing can leave it until the shortfall is covered.",
  13: "A proposal for that transfer is already waiting.",
  14: "There is no such proposal any more: it was approved, rejected or withdrawn.",
  15: "That transfer has already been used for as much as it brought.",
  16: "That is more than the lockbox holds parked.",
  17: "That invoice owes nothing, so nothing can be released to it.",
  18: "A proposal is waiting. It has to be approved, rejected or withdrawn first.",
  19: "That is more invoices than one transaction can take, or more proposals than can wait at a time.",
  20: "Only an open or part-paid invoice can be cancelled. Money that was waiting at its address may just have paid it.",
  21: "That is the lockbox's own currency. What has come of it is a payment: collect it.",
  22: "There is no shortfall to cover.",
  23: "The proposal is not the one you looked at. Look at it again before approving.",
  24: "More of this invoice has been paid by now, so more would be owed back than you agreed to pay. Look at the credit note again.",
};

/**
 * A reason a person can act on, from whatever the network or a wallet said.
 *
 * Error numbers mean different things in the token, the gateway and the
 * lockbox, so an error from here carries the address of the contract that
 * raised it. `token` and `gateway` are the addresses of those two; any other
 * is taken to be the lockbox.
 */
export function explain(err, { token, gateway } = {}) {
  const text = String(err?.message ?? err);
  const n = Number(/Error\(Contract, #(\d+)\)/.exec(text)?.[1]);
  const by = err?.contract;
  if (n && by && by === token) return TOKEN_SAYS[n] ?? `The token refused the transfer (error ${n}).`;
  if (n && by && by === gateway) return GATEWAY_SAYS[n] ?? `The gateway refused with error ${n}.`;
  if (n) return LOCKBOX_SAYS[n] ? `${LOCKBOX_SAYS[n]} (${ERRORS[n]})` : `The lockbox refused with error ${n}.`;
  if (/Account not found/i.test(text)) return TOKEN_SAYS[6];
  if (/timeout of \d+ ?ms/i.test(text)) return "The testnet server did not answer in time. Try again in a moment.";
  // What is said here is short enough. A server or a wallet may answer with pages.
  const line = text.split("\n").find((l) => l.trim())?.trim() ?? text;
  return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}

/**
 * How an invoice stands, for someone looking at it: money that has arrived
 * at its address counts, though it is not booked until someone collects it.
 * `invoice` is the lockbox's record and `waiting` what its address holds.
 */
export function standing(invoice, waiting) {
  const status = invoice.status[0];
  const due = status === "Cancelled" ? 0n : invoice.amount - invoice.credited - invoice.paid;
  // What is still to be sent. Money beyond that is an overpayment.
  const outstanding = due > waiting ? due - waiting : 0n;
  const state = status === "Cancelled" ? "Cancelled" : status === "Paid" ? "Paid"
    : outstanding === 0n ? "Paid, waiting to be collected" : waiting > 0n || invoice.paid > 0n ? "Part paid" : "Open";
  return { status, due, outstanding, state };
}

/**
 * Whether an invoice's checks leave nothing open, so that its address may be
 * shown to somebody about to pay. A comparison that could not be made counts
 * like one that failed: whoever builds a look-alike can also arrange for the
 * look to end in the wrong place. The two marks let through are for what this
 * code does not claim to have checked: a fact read from the lockbox, and the
 * question only the payer can answer.
 */
export const cleared = (checks) => checks.length > 0 && checks.every((c) => c.pass === true || c.mark === "read" || c.mark === "you");

/**
 * The error a simulated call ended in, with the contract that raised it: the
 * one called, or one that it went on to call. A contract passes such a
 * refusal on with its number, which means something else in its own list.
 */
export function refused(sim, called) {
  const [first] = (sim.events ?? []).map((e) => plain(e).event).filter((e) => e?.body?.v0?.topics?.[0]?.symbol === "error");
  return Object.assign(new Error(sim.error), { contract: first?.contract_id ?? called });
}

/** A key as a wallet: the same `{ name, address, sign }` the pages get from Varial. */
export const signer = (S, passphrase, kp, name = "a key") => ({
  name,
  address: kp.publicKey(),
  sign: async (xdr) => {
    const tx = S.TransactionBuilder.fromXDR(xdr, passphrase);
    tx.sign(kp);
    return tx.toXDR();
  },
});

/**
 * Refuses a simulated transaction unless the only thing it asks its signer
 * to authorise is `wanted`: one call, `{ contract, fn, args, inside }`, with
 * exactly the calls in `inside` nested in it; or the creation of one
 * contract, `{ creates }`, as in that operation; or, for null, nothing.
 *
 * A wallet signs the whole transaction and most show little of it, so this
 * is what stands between "one call" and whatever a contract asked for.
 */
export function authorisesOnly(sim, wanted) {
  const auth = plain(sim.result.auth);
  const others = auth.map((a) => a.credentials).filter((c) => c !== "source_account");
  if (others.length > 0) {
    const [, who] = /"([GC][A-Z2-7]{55})"/.exec(JSON.stringify(others[0]));
    throw new Error(`Only ${who} can do this, and that is not the connected wallet.`);
  }
  const same = (node, { contract, fn, args, inside = [], creates }) => {
    const { contract_fn: call, create_contract_v2_host_fn: creation } = node.function;
    const asWanted = creates
      ? creation !== undefined && JSON.stringify(creation) === JSON.stringify(plain(creates).create_contract_v2)
      : call?.contract_address === contract && call.function_name === fn && JSON.stringify(call.args) === JSON.stringify(plain(args));
    return asWanted && node.sub_invocations?.length === inside.length && inside.every((want, i) => same(node.sub_invocations[i], want));
  };
  if (wanted === null ? auth.length > 0 : auth.length !== 1 || !same(auth[0].root_invocation, wanted)) {
    throw new Error("This would ask the wallet to authorise something other than what it is for, so it was not prepared.");
  }
}

/** An address together with the customer number it carries, as one address: M… for an account, W… for a contract. */
export function withNumber(S, address, id) {
  if (id === null || id === undefined) return address;
  return address.startsWith("C") ? S.encodeMuxedContractAddress(address, id.toString())
    : new S.MuxedAccount(new S.Account(address, "0"), id.toString()).accountId();
}

/**
 * @param {object} S  the Stellar SDK
 * @param {object} [options]
 * @param {string} [options.rpcUrl]
 * @param {object} [options.server]  an RPC server to ask instead, made by `rpcServer` in base.js
 * @param {(name: "tieout"|"collector") => Promise<Uint8Array>} [options.loadWasm]
 *   the contract files published with this page, to compare with what is on chain
 * @param {object} [options.past]  a history server (history.js), for what a lockbox was created with
 * @param {(fee: bigint, usual: bigint) => Promise<boolean>} [options.dear]  asked whether to go on when a transaction could
 *   cost more in network fees than is usual for it, both in stroops. Without it no such transaction is prepared
 */
export function createInvoiceDesk(S, { rpcUrl, server = rpcServer(S, rpcUrl), loadWasm, past, dear = async () => false } = {}) {
  const key = ledgerKeys(S);
  const passphrase = S.Networks.TESTNET;
  past ??= createHistory(S, { passphrase });
  const addr = (a) => new S.Address(a).toScVal();
  const u64 = (n) => S.nativeToScVal(BigInt(n), { type: "u64" });
  const i128 = (n) => S.nativeToScVal(BigInt(n), { type: "i128" });

  /** Reads a contract function by simulation. Nothing is signed or sent. */
  async function view(contract, fn, ...args) {
    const tx = new S.TransactionBuilder(new S.Account(NOBODY, "0"), { fee: "100", networkPassphrase: passphrase })
      .addOperation(new S.Contract(contract).call(fn, ...args)).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (S.rpc.Api.isSimulationError(sim)) throw refused(sim, contract);
    return S.scValToNative(sim.result.retval);
  }

  /**
   * What a contract runs, given its instance: the sha256 of its code,
   * "built-in" for a Stellar Asset Contract (the network's own token code,
   * which no one uploads), or null if nothing is deployed there.
   */
  function codeIn(entry) {
    if (!entry) return null;
    const executable = executableOf(entry);
    if (executable === "stellar_asset") return "built-in";
    // Anything else is not code of its own: since Protocol 30 a contract can
    // point at an entry that another contract owns and can rewrite. Such a
    // contract never counts as running any particular code.
    if (!/^[0-9a-f]{64}$/.test(executable?.wasm)) return "code another contract can replace";
    return executable.wasm;
  }
  const codeAt = async (contract) => codeIn((await readEntries(server, [key.instance(contract)]))[0]);

  /**
   * What the token is. Only a built-in asset contract is taken at its word:
   * its name is "native" or "CODE:ISSUER" and the network, not the issuer,
   * wrote its code. Anything else is a contract that can call itself what
   * it likes, so it is shown as unknown and the page will not pay with it.
   */
  async function tokenOf(contract) {
    // Asked at the same time as what it is, and not listened to unless it may be.
    const said = view(contract, "name");
    said.catch(() => {});
    const builtIn = (await codeAt(contract)) === "built-in";
    if (!builtIn) return { contract, builtIn, symbol: "units of an unverified token", issuer: null };
    const name = String(await said);
    const [code, issuer = null] = name === "native" ? ["XLM"] : name.split(":");
    return { contract, builtIn, symbol: code, issuer };
  }

  /** An invoice's record, what its address holds and what runs there. */
  const entriesOf = ({ lockbox, number, token, address }) => readAsOf(server,
    [key.record(lockbox, "Invoice", u64(number)), key.balance(token.contract, address), key.instance(address)]);
  /**
   * An invoice as it stands, going by those three, all as of one `ledger`.
   * Asked for one by one, money that is collected in between would look as
   * if it had never come.
   */
  async function asItStands(inv, found = null) {
    const { entries: [record, balance, there], ledger } = found ?? await entriesOf(inv);
    const invoice = stored(S, record) ?? await view(inv.lockbox, "invoice", u64(inv.number));
    // Only the network's own token code is known to keep its balances there.
    const waiting = (inv.token.builtIn && stored(S, balance)?.amount) || 0n, code = codeIn(there);
    return {
      ...inv, ledger, amount: invoice.amount, paid: invoice.paid, credited: invoice.credited, waiting, ...standing(invoice, waiting),
      customer: invoice.customer, customerId: invoice.customer_id, deployedCode: code,
    };
  }

  /**
   * Signs nothing: sends an already signed transaction and waits for its
   * result. Until the time it was given is up it can still go through, so
   * that is how long this waits. Saying sooner that it did not would have
   * somebody pay twice.
   */
  async function submit(signedXdr, { pause = 1000 } = {}) {
    const tx = S.TransactionBuilder.fromXDR(signedXdr, passphrase);
    const hash = hex(tx.hash());
    const last = Number((tx.innerTransaction ?? tx).timeBounds.maxTime) * 1000;
    const until = last > 0 ? last + 15_000 : Date.now() + 90_000;
    const lost = () => ({ status: "LOST" });
    let sent = lost(), tries = 0, doubt = 0;
    for (;;) {
      // However often a transaction is sent it goes through once. So it is sent again if the server was too busy to take it, or was not reached.
      if (sent.status === "LOST" || sent.status === "TRY_AGAIN_LATER") {
        sent = await server.sendTransaction(tx).catch(lost);
        tries += 1;
      }
      const res = await server.getTransaction(hash).catch(lost);
      if (res.status === "SUCCESS") {
        return { hash, ledger: res.ledger, fee: BigInt(res.resultXdr?.feeCharged ?? 0), value: res.returnValue ? S.scValToNative(res.returnValue) : undefined };
      }
      if (res.status === "FAILED") {
        throw Object.assign(new Error(`The transaction failed, so nothing moved but its network fee: something changed after it was prepared. (${hash})`), { failed: true });
      }
      // Turned away on a second try may mean that the first went through after all, which the server can take a moment to say.
      if (sent.status === "ERROR" && (tries === 1 || ++doubt > 10)) {
        const why = JSON.parse(JSON.stringify(sent.errorResult ?? null))?.result;
        throw new Error(`The network turned the transaction away before including it${typeof why === "string" ? ` (${why})` : ""}.`);
      }
      if (Date.now() > until) {
        const unsure = res.status === "LOST" || last === 0;
        throw Object.assign(new Error(res.status === "LOST" ? `Testnet could not be asked what became of the transaction. Look at how things stand before doing it again. (${hash})`
          : unsure ? `The network has not taken the transaction yet. It may still go through. (${hash})`
            : "The network did not take the transaction in the time it had. It can no longer go through, and nothing was sent."), { unsure });
      }
      await new Promise((r) => setTimeout(r, pause));
    }
  }

  /** Which of these addresses nothing should be sent back to, because they ask for a memo with every payment. */
  async function memoOnly(addresses) {
    const accounts = addresses.filter((a) => S.StrKey.isValidEd25519PublicKey(a)), entries = await readEntries(server, accounts.map(key.memoRequired));
    return accounts.filter((_, i) => wantsMemo(entries[i]));
  }

  /** Test XLM from the faucet for an account that has none. Testnet only. */
  const fund = (address) => server.requestAirdrop(address).catch((err) => {
    throw Object.assign(new Error(`The testnet faucet did not fund ${address} (${explain(err).replace(/\.$/, "")}). Try again in a moment.`), { cause: err });
  });

  /** Asks before going on with a transaction that would allow for far more in network fees than is `usual` for it. */
  async function affordable(most, usual = USUAL_FEE) {
    if (most > usual && !(await dear(most, usual))) {
      throw Object.assign(new Error(`This could cost up to ${fromUnits(most)} XLM in network fees, far more than such a call usually does, so it was not prepared.`), { declined: true });
    }
  }

  /** One contract call from `source`, simulated, passed to `vet`, and ready for that account to sign. */
  async function prepare(source, op, vet, usual = USUAL_FEE) {
    const account = await server.getAccount(source);
    const tx = new S.TransactionBuilder(account, { fee: "100000", networkPassphrase: passphrase })
      .addOperation(op).setTimeout(300).build();
    const sim = await server.simulateTransaction(tx);
    if (S.rpc.Api.isSimulationError(sim)) throw refused(sim, plain(tx.operations[0].func).invoke_contract?.contract_address);
    vet(sim);
    makeRoom(S, sim);
    const ready = S.rpc.assembleTransaction(tx, sim).build();
    await affordable(BigInt(ready.fee), usual);
    return ready.toXDR();
  }

  /**
   * Whether a lockbox was created with the published code. What it runs
   * today does not say: a contract can replace its own code, so one that
   * runs the published code now may have run something else before, and done
   * things then that nothing in its state shows. The published code has no
   * way to replace itself (`npm test` checks what it imports), so a lockbox
   * that started with it has never run anything else.
   */
  async function createdWith(expected, lockbox, seller, made) {
    const title = "It was created with that code, so it has never run any other";
    try {
      const birth = await past.creationOf(lockbox, { hint: made, deployer: seller });
      if (!birth) return { title, pass: null, mark: "unchecked", detail: "Not shown: the transaction that created this lockbox was not found." };
      const pass = birth.code === expected;
      return { title, pass, mark: pass ? "same" : "differs", made: birth.hash, detail: pass
        ? `created in ${birth.hash}; read from ${past.host} and checked here`
        : `It was created with other code (${birth.code ?? "none of its own"}) in ${birth.hash} and replaced it since. What it did before that cannot be seen.` };
    } catch (err) {
      if (!(err instanceof NoAnswer)) throw err;
      return { title, pass: null, mark: "unchecked", detail: `Not checked: ${err.message}.` };
    }
  }

  /**
   * The checks on a lockbox's own code: what it runs, and that it has never
   * run anything else. The second is made only if the first passes.
   */
  async function checkCode(lockbox, seller, made = null) {
    const [running, expected] = await Promise.all([codeAt(lockbox), loadWasm("tieout").then(sha256hex)]);
    const pass = running === expected;
    const now = { title: "The lockbox runs the published code", pass, mark: pass ? "same" : "differs",
      detail: pass ? `sha256 ${running}` : `on chain ${running}, published ${expected}` };
    return pass ? [now, await createdWith(expected, lockbox, seller, made)] : [now];
  }

  return {
    passphrase,
    loadWasm,
    checkCode,
    past,
    server,
    view,
    codeAt,
    tokenOf,
    prepare,
    affordable,
    memoOnly,
    /** The most a prepared transaction can cost in network fees, in stroops. What it does not use comes back. */
    feeOf: (xdr) => BigInt(S.TransactionBuilder.fromXDR(xdr, passphrase).fee),

    /** Everything on the invoice, read from the lockbox and the token. */
    async load(lockbox, number) {
      const [config, address] = await Promise.all([view(lockbox, "config"), view(lockbox, "invoice_address", u64(number))]);
      const [token, found] = await Promise.all([tokenOf(config.token), entriesOf({ lockbox, number, token: { contract: config.token }, address })]);
      const inv = await asItStands({
        lockbox, number: BigInt(number), address, token, seller: config.seller, treasury: config.treasury, collectorHash: hex(config.collector_hash),
      }, found);
      return { ...inv, derived: await deriveInvoiceAddress(S, passphrase, lockbox, { invoice: inv.number, amount: inv.amount, customer: inv.customer, customerId: inv.customerId }) };
    },
    /** The same invoice as it stands now. What cannot change is not asked for again, so this takes one request. */
    again: (inv) => asItStands(inv),

    /**
     * What a program can check for a buyer, and what it cannot. Each result
     * is `{ title, pass, mark, detail }`. `pass` is true or false for a
     * comparison this code made, and null for what it did not: a fact read
     * from the lockbox, the question only the buyer can answer, and, marked
     * "unchecked", the one comparison that needs a history server when that
     * cannot be made. `cleared` says whether that is enough to pay on.
     * `made` is the hash of the transaction that created the lockbox, if the
     * invoice's link carries it.
     */
    async check(inv, { made = null } = {}) {
      const results = [];
      const add = (title, pass, detail, mark = pass ? "same" : "differs") => results.push({ title, pass, mark, detail });
      add("The address is the one the recorded terms imply", inv.derived === inv.address,
        "Worked out here from the lockbox's address, the invoice number, the amount and the refund recipient, and compared with the lockbox's own answer.");
      if (loadWasm) {
        const [code, expectedCollector] = await Promise.all([checkCode(inv.lockbox, inv.seller, made), loadWasm("collector").then(sha256hex)]);
        results.push(...code);
        const there = inv.deployedCode;
        add("The only contract it can put at this address is the published collector",
          inv.collectorHash === expectedCollector && (there === null || there === expectedCollector),
          there !== null && there !== expectedCollector ? `Something else already runs at this address: ${there}`
            : `sha256 ${inv.collectorHash}; ${there === null ? "nothing was deployed there yet when this was checked" : "that is what runs there"}`);
      } else {
        add("The lockbox runs the published code", null, `Not compared, for want of the published files. It runs sha256 ${await codeAt(inv.lockbox)}`, "unchecked");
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

    /** Whether an account exists on testnet, and how much of the invoice's token it holds. Without an answer it fails, rather than saying that there is none. */
    async wallet(address, inv) {
      const [exists] = await readEntries(server, [key.account(address)]);
      if (!exists) return { exists: false, balance: 0n };
      // The token refuses to say what somebody without a trustline for it holds.
      const none = (err) => (err.contract ? 0n : Promise.reject(err));
      return { exists: true, balance: await view(inv.token.contract, "balance", addr(address)).catch(none) };
    },

    /** Which of these accounts testnet does not have. */
    missing: async (accounts) => (await readEntries(server, accounts.map(key.account))).flatMap((entry, i) => (entry ? [] : [accounts[i]])),

    fund,

    /**
     * The payment itself: one call to the token, `transfer(from, invoice
     * address, amount)`. The lockbox is not called and knows nothing yet.
     * Returns an unsigned transaction for `from`'s wallet to sign.
     */
    payment(from, inv, amount) {
      if (!inv.token.builtIn) throw new Error("This lockbox takes a token that is not a Stellar asset. This page does not pay with tokens it cannot vouch for.");
      const args = [addr(from), addr(inv.address), i128(amount)];
      return prepare(from, new S.Contract(inv.token.contract).call("transfer", ...args),
        (sim) => authorisesOnly(sim, { contract: inv.token.contract, fn: "transfer", args }));
    },

    /**
     * What the lockbox owes back on an invoice: its receipts with some of
     * their credit left. A receipt names its invoice and not the other way
     * round, so they are looked through, newest first, until all the credit
     * the lockbox owes to anyone has been seen. Returned with the ledger it is
     * as of, because one that has just been sent back is still owed according
     * to a server that is behind.
     */
    async credits(inv) {
      const { entries: [instance], ledger } = await readAsOf(server, [key.instance(inv.lockbox)]);
      const { credits: owed, receipts } = instanceStorage(S, instance).get("Books");
      const found = [];
      let seen = 0n;
      for (let last = Number(receipts); last > 0 && seen < owed; last -= 200) {
        const numbers = Array.from({ length: Math.min(200, last) }, (_, i) => last - i);
        const records = await readEntries(server, numbers.map((n) => key.record(inv.lockbox, "Receipt", u64(n))));
        for (const [i, entry] of records.entries()) {
          const receipt = stored(S, entry);
          if (!receipt?.credit) continue;
          seen += receipt.credit;
          if (receipt.invoice === inv.number) found.push({ receipt: numbers[i], ...receipt });
        }
      }
      return { ledger, credits: found };
    },

    /**
     * Sends a receipt's credit back to the recipient recorded on it, asked
     * for by that recipient or by the seller.
     *
     * The contract accepts each request number once per receipt and caller.
     * The number used is the credit still owed, which only ever goes down,
     * so pressing twice, in two tabs or after a lost answer, asks twice for
     * the same refund and is given it once.
     */
    async refund(from, lockbox, { receipt, credit, refund_to: to, refund_id: id }) {
      if ((await memoOnly([withNumber(S, to, id)])).length > 0) throw new Error(`${to} ${WANTS_MEMO}. A contract cannot send one, so nobody there could tell whose this is. It stays owed.`);
      const args = [addr(from), u64(receipt), u64(BigInt.asUintN(64, credit)), i128(credit), addr(withNumber(S, to, id))];
      return prepare(from, new S.Contract(lockbox).call("refund", ...args), (sim) => authorisesOnly(sim, { contract: lockbox, fn: "refund", args }));
    },

    /** `collect(invoice)`, ready for any account at all to sign. */
    collection: (from, inv) => prepare(from, new S.Contract(inv.lockbox).call("collect", u64(inv.number)), (sim) => authorisesOnly(sim, null)),

    submit,

    /** A wallet made in this tab and thrown away with it: for trying the flow without installing anything. */
    async throwaway() {
      const kp = S.Keypair.random();
      await fund(kp.publicKey());
      return signer(S, passphrase, kp, "a throwaway test wallet");
    },
  };
}
