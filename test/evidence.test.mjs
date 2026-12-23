// Offline: the bundled record is complete and matches the files in this repository.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ERRORS, wasm } from "../app/chain.mjs";
import { GATEWAY_ERRORS } from "../docs/payin.js";
import { loadEvidence } from "../app/evidence.mjs";

const e = loadEvidence();
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

test("the contracts in wasm/ are byte for byte the code deployed on testnet", () => {
  assert.equal(sha256(wasm("tieout")), e.contracts.lockbox_code);
  assert.equal(sha256(wasm("collector")), e.contracts.collector_code);
  assert.equal(sha256(wasm("pooled_payer")), e.contracts.pooled_payer_code);
  assert.equal(sha256(wasm("gateway")), e.contracts.gateway_code);
});

test("every step of the recorded run has a transaction hash and every check passed", () => {
  assert.ok(e.steps.length >= 20);
  for (const s of e.steps) assert.match(s.tx, /^[0-9a-f]{64}$/, s.title);
  assert.ok(e.checks.length >= 15);
  for (const c of e.checks) assert.equal(c.pass, true, c.title);
});

test("every refusal names an error the contract defines, or failed authorisation on chain", () => {
  assert.ok(e.refused.length >= 12);
  for (const r of e.refused) {
    if (r.how === "on chain") assert.match(r.hash, /^[0-9a-f]{64}$/, r.title);
    else assert.ok((r.by === "gateway" ? GATEWAY_ERRORS : ERRORS).includes(r.error), `${r.title}: ${r.error}`);
  }
});

test("the error table mirrors the contract source", () => {
  const source = readFileSync(new URL("../contracts/tieout/src/types.rs", import.meta.url), "utf8");
  const declared = [...source.matchAll(/^\s+(\w+) = (\d+),$/gm)].map((m) => [Number(m[2]), m[1]]);
  assert.equal(declared.length, ERRORS.length - 1);
  for (const [code, name] of declared) assert.equal(ERRORS[code], name);
});

test("the gateway's error table mirrors the contract source", () => {
  const source = readFileSync(new URL("../contracts/gateway/src/lib.rs", import.meta.url), "utf8");
  const declared = [...source.matchAll(/^\s+(\w+) = (\d+),$/gm)].map((m) => [Number(m[2]), m[1]]);
  assert.equal(declared.length, GATEWAY_ERRORS.length - 1);
  for (const [code, name] of declared) assert.equal(GATEWAY_ERRORS[code], name);
});

test("the status page shows this record", () => {
  const page = readFileSync(new URL("../docs/index.html", import.meta.url), "utf8");
  assert.ok(page.includes(e.contracts.lockbox));
  assert.ok(page.includes(e.snapshot.journal));
});
