// Offline checks of the page's playground module (docs/playground.js).
// The steps it runs on testnet are checked by `npm run playground`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { ERRORS as playgroundErrors, deriveInvoiceAddress, fromUnits, toUnits } from "../docs/playground.js";
import { invoiceAddress } from "../app/address.mjs";
import { ERRORS } from "../app/chain.mjs";
import { loadEvidence } from "../app/evidence.mjs";

const evidence = loadEvidence();
const file = (path) => readFileSync(new URL(`../${path}`, import.meta.url));

test("the page derives every recorded invoice address, pooled customer included", async () => {
  for (const inv of evidence.invoices) {
    const terms = { invoice: inv.invoice, amount: inv.amount, customer: inv.customer, customerId: inv.customer_id ?? null };
    const derived = await deriveInvoiceAddress(S, S.Networks.TESTNET, evidence.contracts.lockbox, terms);
    assert.equal(derived, inv.address, `invoice ${inv.invoice}`);
    assert.equal(derived, invoiceAddress(S.Networks.TESTNET, evidence.contracts.lockbox, terms));
  }
});

test("the page's error names are the contract's", () => {
  assert.deepEqual(playgroundErrors, ERRORS);
});

test("the contract files the page can upload are the deployed ones", () => {
  for (const name of ["tieout", "collector"]) {
    assert.ok(file(`docs/wasm/${name}.wasm`).equals(file(`wasm/${name}.wasm`)), name);
  }
});

test("amounts typed into the page convert exactly", () => {
  assert.equal(toUnits("25"), 250_000_000n);
  assert.equal(toUnits(" 12.5 "), 125_000_000n);
  assert.equal(toUnits("0.0000001"), 1n);
  assert.equal(fromUnits(toUnits("1234567.0000001")), "1,234,567.0000001");
  for (const bad of ["", "0", "-1", "1.00000001", "1e3", "abc", "1,5"]) assert.throws(() => toUnits(bad), bad);
});
