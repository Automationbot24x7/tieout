// Offline derivation of an invoice address.
//
// Nothing here talks to the network or uses the SDK's XDR classes: the byte
// layouts are written out by hand, so this is an independent check of what
// the contract computes in `salt_of` and what the network computes for a
// contract ID.
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";

const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/** A whole number in a range, or an error: "" and 1.5 are not quietly read as numbers. */
function whole(n, min, max, what) {
  const ok = typeof n === "bigint" || Number.isSafeInteger(n) || (typeof n === "string" && /^-?\d+$/.test(n));
  const v = ok ? BigInt(n) : null;
  if (v === null || v < min || v > max) throw new Error(`expected ${what}, got ${JSON.stringify(String(n))}`);
  return v;
}

export function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(whole(n, 0n, 2n ** 64n - 1n, "an unsigned 64-bit integer"));
  return b;
}

/** A signed 128-bit integer as 16 big-endian bytes (two's complement). */
export function i128(n) {
  const v = BigInt.asUintN(128, whole(n, -(2n ** 127n), 2n ** 127n - 1n, "a signed 128-bit integer"));
  const b = Buffer.alloc(16);
  b.writeBigUInt64BE(v >> 64n, 0);
  b.writeBigUInt64BE(v & 0xffff_ffff_ffff_ffffn, 8);
  return b;
}

/** XDR of an `ScAddress` for a `G...` account or a `C...` contract. */
function scAddress(address) {
  if (StrKey.isValidEd25519PublicKey(address)) {
    // SC_ADDRESS_TYPE_ACCOUNT, then PUBLIC_KEY_TYPE_ED25519, then the key
    return Buffer.concat([u32(0), u32(0), StrKey.decodeEd25519PublicKey(address)]);
  }
  if (StrKey.isValidContract(address)) {
    // SC_ADDRESS_TYPE_CONTRACT, then the contract ID
    return Buffer.concat([u32(1), StrKey.decodeContract(address)]);
  }
  throw new Error(`expected a G... or C... address, got ${address}`);
}

/**
 * The salt an invoice's address commits to:
 * sha256(invoice[8] || amount[16] || has_id[1] || customer_id[8] || XDR(ScVal address)).
 *
 * @param {{invoice: bigint|number|string, amount: bigint|number|string, customer: string, customerId?: bigint|number|string|null}} terms
 */
export function invoiceSalt({ invoice, amount, customer, customerId = null }) {
  const hasId = customerId !== null && customerId !== undefined;
  return sha256(
    u64(invoice),
    i128(amount),
    Buffer.from([hasId ? 1 : 0]),
    u64(hasId ? customerId : 0),
    u32(18), // SCV_ADDRESS
    scAddress(customer),
  );
}

/**
 * The address the network gives a contract deployed by `lockbox` with `salt`:
 * sha256(ENVELOPE_TYPE_CONTRACT_ID || network ID || FROM_ADDRESS || lockbox || salt).
 */
export function contractAddress(networkPassphrase, lockbox, salt) {
  const id = sha256(
    u32(8), // ENVELOPE_TYPE_CONTRACT_ID
    sha256(Buffer.from(networkPassphrase)),
    u32(0), // CONTRACT_ID_PREIMAGE_FROM_ADDRESS
    scAddress(lockbox),
    salt,
  );
  return StrKey.encodeContract(id);
}

/** The address a buyer should expect for these terms at this lockbox. */
export function invoiceAddress(networkPassphrase, lockbox, terms) {
  return contractAddress(networkPassphrase, lockbox, invoiceSalt(terms));
}
