// What happened before now, asked of a history server.
//
// The network's state says what is true today. Two of the checks these pages
// make are about the past: what an account signed while it still could
// (payin.js), and what code a lockbox was created with (invoice.js). RPC
// servers keep about a week, so the transactions come from a Horizon server,
// which keeps them all. It is believed about which transactions were applied
// and in what order. What a transaction says is checked here, on its bytes.
import { fromHex, hex, plain } from "./ledger.js";
import { contractAddress, noAnswer } from "./base.js";

export const HORIZON_URL = "https://horizon-testnet.stellar.org";

/**
 * The history server gave no answer that can be used: it was not reached,
 * does not have what was asked for, or sent something that does not add up.
 * That is different from an answer that shows something wrong, and it is
 * never taken for one that shows nothing wrong.
 */
export class NoAnswer extends Error {}

/**
 * What a transaction deployed, worked out from the transaction itself: the
 * address the contract got and the sha256 of its code. Null if it is not a
 * contract deployed directly by an account.
 *
 * The address is a hash of who deployed it and a number they chose, and the
 * network creates a contract at an address only once. So one successful
 * transaction that says "create this address, with this code" settles what
 * the contract ran first.
 */
export async function deploymentIn(S, tx, passphrase) {
  // Of one that somebody else pays the fee for, these are the operations of the transaction inside.
  const { operations } = tx;
  if (operations.length !== 1 || operations[0].type !== "invokeHostFunction") return null;
  const func = plain(operations[0].func);
  const made = func.create_contract_v2 ?? func.create_contract;
  const from = made?.contract_id_preimage?.address;
  if (!from) return null;
  return {
    contract: await contractAddress(S, passphrase, from.address, fromHex(from.salt)),
    // Anything but code of its own is reported as none: see `codeAt` in invoice.js.
    code: made.executable?.wasm ?? null,
  };
}

/**
 * @param {object} S  the Stellar SDK
 * @param {object} options
 * @param {string} options.passphrase
 * @param {string} [options.horizonUrl]
 * @param {typeof globalThis.fetch} [options.fetch]
 * @param {number} [options.pause]  milliseconds between attempts
 * @param {number} [options.patience]  milliseconds an answer may take
 */
export function createHistory(S, { passphrase, horizonUrl = HORIZON_URL, fetch = globalThis.fetch, pause = 1500, patience = 15_000 }) {
  /**
   * A history server runs a few seconds behind the network, so something
   * made a moment ago may not be there yet, and it can be busy or out of
   * reach for a moment: ask again before giving up.
   */
  async function get(path) {
    for (let attempt = 1; ; attempt++) {
      let why, again = true;
      try {
        const res = await fetch(`${horizonUrl}${path}`, { signal: AbortSignal.timeout(patience) });
        if (res.ok) return await res.json();
        why = `the history server answered ${res.status} for ${path.split("?")[0]}`;
        again = [404, 429].includes(res.status) || res.status >= 500;
      } catch (err) {
        why = `the history server could not be read (${err.message.slice(0, 80)})`;
        // One that did not answer in time, or not in JSON, is not asked again.
        again = noAnswer(err);
      }
      if (!again || attempt === 6) throw new NoAnswer(why);
      await new Promise((r) => setTimeout(r, pause));
    }
  }

  /** A transaction, from the bytes the server sent. */
  function decode(record) {
    try {
      return S.TransactionBuilder.fromXDR(record.envelope_xdr, passphrase);
    } catch {
      throw new NoAnswer("the history server sent something that is not a transaction");
    }
  }

  /** One transaction by its hash, which is worked out again here from what the server returned. */
  async function transaction(hash) {
    const record = await get(`/transactions/${hash}`);
    const outer = decode(record);
    const tx = outer.innerTransaction ?? outer;
    if (hex(tx.hash()) !== hash && hex(outer.hash()) !== hash) {
      throw new NoAnswer("the history server returned a different transaction from the one asked for");
    }
    return { tx, successful: record.successful === true };
  }

  /**
   * The transaction that created a contract, and the code it was created
   * with: `{ hash, code }`, or null if it was not found.
   *
   * `hint` is a transaction hash someone supplied, in a link for instance.
   * It is only a place to look first: unless it is a successful deployment
   * of this contract it counts for nothing, and the deployments `deployer`
   * made are searched, oldest first.
   */
  async function creationOf(contract, { hint = null, deployer = null } = {}) {
    let unread = null;
    if (hint) {
      const named = await transaction(hint).catch((err) => { unread = err; return null; });
      const made = named?.successful ? await deploymentIn(S, named.tx, passphrase) : null;
      if (made?.contract === contract) return { hash: hint, code: made.code };
    }
    let cursor = "";
    for (let page = 1; S.StrKey.isValidEd25519PublicKey(deployer); page++) {
      const records = (await get(`/accounts/${deployer}/operations?order=asc&limit=200${cursor && `&cursor=${cursor}`}`))._embedded?.records;
      if (!records) throw new NoAnswer("the history server sent something that is not a list of what an account has done");
      for (const op of records) {
        if (!/CreateContract/.test(op.function) || op.transaction_successful !== true) continue;
        const { tx, successful } = await transaction(op.transaction_hash);
        const made = successful ? await deploymentIn(S, tx, passphrase) : null;
        if (made?.contract === contract) return { hash: op.transaction_hash, code: made.code };
      }
      if (records.length < 200) break;
      if (page === 5) throw new NoAnswer("the seller's account has done more than a thousand things, and creating this contract is not among the first thousand");
      cursor = records.at(-1).paging_token;
    }
    // The transaction somebody named could not be read, which is not the same as its being the wrong one.
    if (unread) throw unread;
    return null;
  }

  return { host: new URL(horizonUrl).host, get, decode, transaction, creationOf };
}
