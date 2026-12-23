// The record of the testnet run that ships with the repository.
import { existsSync, readFileSync } from "node:fs";
import { addr, ledgerKey, u32, u64, bytes } from "./chain.mjs";

export const EVIDENCE_DIR = new URL("../evidence/", import.meta.url);
export const EVIDENCE = new URL("testnet.json", EVIDENCE_DIR);

export function loadEvidence() {
  if (!existsSync(EVIDENCE)) throw new Error("evidence/testnet.json is missing; run `npm run fresh` to create one");
  return JSON.parse(readFileSync(EVIDENCE, "utf8"));
}

/**
 * Every ledger entry the recorded run depends on, in two groups: contracts
 * (code and instances, the large entries) and the lockbox's records.
 */
export function lifetimeKeys(e) {
  const c = e.contracts;
  const contracts = [
    ledgerKey.code(c.lockbox_code), ledgerKey.code(c.collector_code), ledgerKey.code(c.pooled_payer_code),
    ledgerKey.instance(c.lockbox), ledgerKey.instance(c.pooled_payer),
    ledgerKey.instance(c.token), ledgerKey.instance(c.other_token),
    ...(c.gateway ? [ledgerKey.code(c.gateway_code), ledgerKey.instance(c.gateway)] : []),
    ...e.invoices.filter((i) => i.collector).map((i) => ledgerKey.instance(i.address)),
  ];
  const receipts = Number(e.snapshot.receipts);
  const records = [
    ledgerKey.balance(c.token, c.lockbox),
    ledgerKey.record(c.lockbox, "Snapshot", u32(e.snapshot.period)),
    ...e.invoices.map((i) => ledgerKey.record(c.lockbox, "Invoice", u64(i.invoice))),
    ...Array.from({ length: receipts }, (_, n) => ledgerKey.record(c.lockbox, "Receipt", u64(n + 1))),
    ...e.requests.map((r) => ledgerKey.record(c.lockbox, "Request", u64(r.receipt), addr(r.caller), u64(r.request))),
    ...e.released.map((r) => ledgerKey.record(c.lockbox, "Released", bytes(Buffer.from(r.tx, "hex")), u32(r.index))),
  ];
  return { contracts, records };
}
