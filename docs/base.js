// What the other modules here stand on: amounts, the address an invoice must
// have, the lockbox's names for its errors, and a server that is asked
// patiently and does not go back in time.
//
// Like all of them it has no page code in it, takes the Stellar SDK as an
// argument where it needs it, and runs in a browser and in Node.
import { ledgerKeys, plain, readEntries } from "./ledger.js";

export const RPC_URL = "https://soroban-testnet.stellar.org";
export const UNIT = 10_000_000n;

/** Mirrors `Error` in contracts/tieout/src/types.rs. `npm test` checks that it does. */
export const ERRORS = [
  null, "InvoiceExists", "InvoiceNotFound", "InvalidAmount", "InvalidAddress", "NothingToCollect",
  "NothingToSweep", "ReceiptNotFound", "NotAuthorized", "WrongRecipient", "NoCredit", "RequestUsed",
  "Shortfall", "ProposalExists", "ProposalNotFound", "EvidenceUsed", "ExceedsParked", "NothingDue",
  "ProposalsPending", "TooMany", "InvoiceNotOpen", "WrongToken", "NoShortfall",
  "ProposalChanged", "LimitExceeded",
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

/** A whole number as big-endian bytes, two's complement. */
export function be(value, bytes) {
  let v = BigInt.asUintN(bytes * 8, BigInt(value));
  const out = new Uint8Array(bytes);
  for (let i = bytes - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export async function sha256(...parts) {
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
 * The address the network gives a contract deployed by `deployer` (an
 * account or another contract) with a 32-byte salt.
 */
export async function contractAddress(S, passphrase, deployer, salt) {
  return S.StrKey.encodeContract(await sha256(
    be(8, 4), // ENVELOPE_TYPE_CONTRACT_ID
    await sha256(new TextEncoder().encode(passphrase)),
    be(0, 4), // CONTRACT_ID_PREIMAGE_FROM_ADDRESS
    ...scAddress(S, deployer),
    salt,
  ));
}

/**
 * The address an invoice must have, worked out from its terms with the byte
 * layouts written by hand. The same derivation as app/address.mjs and as
 * `salt_of` in the contract; the pages compare it with what the contract
 * returns.
 */
export async function deriveInvoiceAddress(S, passphrase, lockbox, { invoice, amount, customer, customerId = null }) {
  const hasId = customerId !== null;
  const salt = await sha256(
    be(invoice, 8), be(amount, 16), new Uint8Array([hasId ? 1 : 0]), be(hasId ? customerId : 0, 8),
    be(18, 4), // SCV_ADDRESS
    ...scAddress(S, customer),
  );
  return contractAddress(S, passphrase, lockbox, salt);
}

// ---- a server that is asked patiently -----------------------------------------------

/** A server that was too busy, could not be reached or had a fault of its own. That says nothing about what it was asked. */
export const noAnswer = (err) => err?.code === -32603
  || /queue full|retry later|too many requests|\b(429|50[0234])\b|(fetch|load) failed|failed to fetch|network ?error/i.test(String(err?.message ?? err));

/** Whether that is all that went wrong: nobody answered, however often it was asked, or not in time. */
export const unanswered = (err) => err?.silent === true || /timeout of \d+ ?ms/i.test(String(err?.message ?? err));

/**
 * The public RPC server is several, and at times one of them is busy or
 * broken. So a question that got no answer is asked again, soon at first and
 * then every few seconds: eight times, unless told otherwise, which takes
 * some seventeen seconds. Any other failure is passed on at once. Only
 * questions are repeated, never a transaction that was sent. `waiting` is
 * told how often it was in vain so far. Returns the same server, now patient.
 */
export function patient(server, { tries = 8, waiting = () => {}, pause = (n) => new Promise((r) => setTimeout(r, Math.min(300 * 2 ** (n - 1), 4000))) } = {}) {
  for (const question of ["simulateTransaction", "getLedgerEntries", "getEvents", "getLatestLedger", "getHealth", "getTransaction"]) {
    const ask = server[question]?.bind(server);
    server[question] = async (...args) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await ask(...args);
        } catch (err) {
          if (!noAnswer(err)) throw err;
          if (attempt === tries) throw Object.assign(new Error("The testnet server is not answering just now. Try again in a moment."), { cause: err, silent: true });
          waiting(attempt);
          await pause(attempt);
        }
      }
    };
  }
  return server;
}

/**
 * Nor are they all at the same ledger. An answer can be older than the one
 * before it: an invoice that was just paid is not paid yet, and what is
 * prepared next is prepared for how things were. So an answer that is older
 * than anything this server had said when it was asked, or than the last
 * transaction it was seen to take, is asked for again. After some twenty
 * seconds that counts as no answer. Returns the same server.
 */
export function inOrder(server, { late = 20, moment = () => new Promise((r) => setTimeout(r, 1000)) } = {}) {
  let newest = 0;
  const heard = (ledger) => (newest = Math.max(newest, ledger ?? 0));
  for (const question of ["simulateTransaction", "getLedgerEntries", "getEvents", "getLatestLedger", "getHealth"]) {
    const ask = server[question]?.bind(server);
    server[question] = async (...args) => {
      const least = newest;
      for (let attempt = 1; ; attempt++) {
        const answer = await ask(...args).catch((err) => {
          // Asked for the events since a ledger it has not got to, a server says how far it is.
          const [, reached] = /within the ledger range: \d+ - (\d+)/.exec(err?.message) ?? [];
          if (!(Number(reached) < least)) throw err;
          return { latestLedger: Number(reached) };
        });
        const ledger = answer.latestLedger ?? answer.sequence;
        if (ledger >= least) {
          heard(ledger);
          return answer;
        }
        if (attempt === late) throw Object.assign(new Error("The testnet server is behind just now, so what it says is out of date. Try again in a moment."), { silent: true });
        await moment();
      }
    };
  }
  const lookUp = server.getTransaction?.bind(server);
  server.getTransaction = async (hash) => {
    const answer = await lookUp(hash);
    heard(answer.ledger);
    return answer;
  };
  return server;
}

/** The RPC server at `url`, as everything here asks it. A search for events may take ten seconds; a question nobody answers must not keep a page waiting for ever. */
export function rpcServer(S, url = RPC_URL, patience = {}) {
  const server = inOrder(patient(new S.rpc.Server(url, { timeout: 30_000 }), patience), patience);
  // The SDK's own says that there is no such account whatever went wrong. That it could not be asked about is something else.
  server.getAccount = async (address) => {
    const [entry] = await readEntries(server, [ledgerKeys(S).account(address)]);
    if (!entry) throw new Error(`Account not found: ${address}`);
    return new S.Account(address, plain(entry.val).account.seq_num);
  };
  return server;
}
