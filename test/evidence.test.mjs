// Offline: the bundled record is complete and matches the files in this repository.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { wasm } from "../app/chain.mjs";
import { ERRORS } from "../docs/base.js";
import { GATEWAY_ERRORS } from "../docs/payin.js";
import { loadEvidence, loadUsage } from "../app/evidence.mjs";
import { feeOf, ratesOf } from "../app/fees.mjs";
import { testnetLine, testnetPage } from "../app/page.mjs";

const e = loadEvidence();
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

test("the contracts in wasm/ are byte for byte the code deployed on testnet", () => {
  assert.equal(sha256(wasm("tieout")), e.contracts.lockbox_code);
  assert.equal(sha256(wasm("collector")), e.contracts.collector_code);
  assert.equal(sha256(wasm("pooled_payer")), e.contracts.pooled_payer_code);
  assert.equal(sha256(wasm("gateway")), e.contracts.gateway_code);
});

test("every step of the recorded run has a transaction hash, a ledger and a fee, and every check passed", () => {
  assert.ok(e.steps.length >= 20);
  for (const s of e.steps) {
    assert.match(s.tx, /^[0-9a-f]{64}$/, s.title);
    assert.ok(s.ledger > e.deployed_at_ledger - 1000 && Number(s.fee_stroops) > 0, `${s.title}: ledger ${s.ledger}, fee ${s.fee_stroops}`);
  }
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

test("the network's own fee formula gives what testnet charged for every recorded call, to the last stroop", () => {
  const { rates, calls } = loadUsage(), rents = calls.flatMap(({ rent }) => rent ?? []);
  assert.deepEqual(calls.map(({ n }) => n), e.steps.map(({ n }) => n));
  for (const [i, call] of calls.entries()) assert.equal(String(feeOf(call, { ...rates, rent: call.rent ?? 0 })), e.steps[i].fee_stroops, e.steps[i].title);
  // The rate for keeping things was found by trying, which proves nothing for one call. That it is one and the same for all of them does.
  assert.ok(rents.length > 25 && Math.max(...rents) <= Math.min(...rents) * 1.01, String([...new Set(rents)]));
});

test("keeping things costs what the network's own settings say, by how much is stored on it", async () => {
  // The real network's settings on 26 December 2026, as its ledger has them.
  const settings = (stored) => [
    { contract_compute_v0: { fee_rate_per_instructions_increment: "3" } }, { contract_ledger_cost_ext_v0: { fee_write1_kb: "437" } },
    { contract_ledger_cost_v0: { fee_disk_read_ledger_entry: "781", fee_write_ledger_entry: "1250", fee_disk_read1_kb: "223", soroban_state_target_size_bytes: "3000000000",
      rent_fee1_kb_soroban_state_size_low: "-17000", rent_fee1_kb_soroban_state_size_high: "10000", soroban_state_rent_fee_growth_factor: 5000 } },
    { contract_historical_data_v0: { fee_historical1_kb: "2029" } }, { contract_events_v0: { fee_contract_events1_kb: "2500" } }, { contract_bandwidth_v0: { fee_tx_size1_kb: "203" } },
    { state_archival: { persistent_rent_rate_denominator: "1215", temp_rent_rate_denominator: "2430", min_persistent_ttl: 2073600, min_temporary_ttl: 17280 } },
    { live_soroban_state_size_window: stored },
  ].map((config_setting) => ({ val: { config_setting } }));
  const at = (...stored) => ratesOf({ getLedgerEntries: async (...keys) => (assert.equal(keys.length, 8), { entries: settings(stored) }) });
  // It is the average that counts, and there is a least.
  for (const [stored, rent] of [[["1732805099", "1747163931"], 1000], [["2400000000", "2600000000"], 5500], [["3000000000"], 10_000], [["3000300000"], 23_500]]) assert.equal((await at(...stored)).rent, rent, String(stored));
  const real = await at("1740000000"), kept = (...sizes) => sizes.map((size) => ({ lasting: true, was: 0, size, ahead: 0, until: 518400 }));
  assert.equal(real.atItsSize, 10_000);
  // A transfer to an invoice's address and the collection that follows, as testnet ran them on 23 December 2026. On the real network
  // something new is paid for for 120 days at once, and not for the 30 the contract asks for.
  const transfer = { offers: 1, instructions: 289380, reads: 2, writes: 2, read_bytes: 260, write_bytes: 340, bytes: 816, said: 248, kept: kept(224) };
  const collection = { offers: 1, instructions: 3985782, reads: 0, writes: 14, read_bytes: 0, write_bytes: 9432, bytes: 1552, said: 724, kept: kept(176, 380) };
  assert.deepEqual([transfer, collection].map((call) => String(feeOf(call, real))), ["382037", "957777"]);
});

test("the status page, docs/TESTNET.md and the README show this record", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8"), page = read("docs/index.html");
  assert.ok(page.includes(e.contracts.lockbox));
  assert.ok(page.includes(e.snapshot.journal));
  assert.equal(read("docs/TESTNET.md"), testnetPage(e));
  assert.ok(read("README.md").includes(`<!-- testnet:start -->\n${testnetLine(e)}\n<!-- testnet:end -->`));
  // What a wallet asks for, and what is said of it, are for the same gateway.
  assert.equal(JSON.parse(read("docs/deployed.json")).gateway, e.contracts.gateway);
});
