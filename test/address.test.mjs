// Offline: the invoice address derivation, against addresses the contract
// itself returned on testnet (recorded in evidence/testnet.json).
import test from "node:test";
import assert from "node:assert/strict";
import { i128, invoiceAddress, invoiceSalt, u64 } from "../app/address.mjs";
import { loadEvidence } from "../app/evidence.mjs";

const e = loadEvidence();
const derive = (inv, change = {}) =>
  invoiceAddress(e.network, change.lockbox ?? e.contracts.lockbox, {
    invoice: inv.invoice, amount: inv.amount, customer: inv.customer, customerId: inv.customer_id, ...change,
  });

test("every recorded invoice address is reproduced offline", () => {
  assert.ok(e.invoices.length >= 5);
  for (const inv of e.invoices) assert.equal(derive(inv), inv.address, `invoice ${inv.invoice}`);
});

test("a customer number above 2^53 is handled exactly", () => {
  const pooled = e.invoices.find((i) => i.customer_id !== null);
  assert.equal(pooled.customer_id, "9007199254740993");
  assert.equal(derive(pooled), pooled.address);
  assert.notEqual(derive(pooled, { customerId: "9007199254740992" }), pooled.address);
});

test("changing any term gives a different address", () => {
  const inv = e.invoices[0];
  const other = e.invoices.find((i) => i.customer !== inv.customer);
  assert.notEqual(derive(inv, { invoice: BigInt(inv.invoice) + 1n }), inv.address);
  assert.notEqual(derive(inv, { amount: BigInt(inv.amount) + 1n }), inv.address);
  assert.notEqual(derive(inv, { customer: other.customer }), inv.address);
  assert.notEqual(derive(inv, { customerId: 0 }), inv.address, "an ID of zero is not the same as no ID");
  assert.notEqual(derive(inv, { lockbox: e.contracts.pooled_payer }), inv.address);
  assert.notEqual(invoiceAddress("Public Global Stellar Network ; September 2015", e.contracts.lockbox, {
    invoice: inv.invoice, amount: inv.amount, customer: inv.customer, customerId: inv.customer_id,
  }), inv.address, "the same terms on another network");
});

test("integers are big-endian and fixed width", () => {
  assert.equal(u64(1).toString("hex"), "0000000000000001");
  assert.equal(u64(2n ** 64n - 1n).toString("hex"), "ffffffffffffffff");
  assert.equal(i128(1).toString("hex"), "00000000000000000000000000000001");
  assert.equal(i128(-1).toString("hex"), "ffffffffffffffffffffffffffffffff");
  assert.equal(i128(2n ** 64n).toString("hex"), "00000000000000010000000000000000");
});

test("the salt is 32 bytes and rejects anything that is not an account or contract", () => {
  const inv = e.invoices[0];
  assert.equal(invoiceSalt({ invoice: 1, amount: 1, customer: inv.customer }).length, 32);
  assert.throws(() => invoiceSalt({ invoice: 1, amount: 1, customer: "not an address" }));
});

test("numbers that are empty, fractional or out of range are refused, not guessed", () => {
  const inv = e.invoices[0];
  const terms = (change) => ({ invoice: 1, amount: 1, customer: inv.customer, ...change });
  assert.throws(() => invoiceSalt(terms({ customerId: "" })), "an empty customer number is not zero");
  assert.throws(() => invoiceSalt(terms({ customerId: 2n ** 64n })));
  assert.throws(() => invoiceSalt(terms({ invoice: -1 })));
  assert.throws(() => invoiceSalt(terms({ amount: 1.5 })));
  assert.throws(() => invoiceSalt(terms({ amount: 2n ** 127n })));
  assert.throws(() => i128("12abc"));
});
