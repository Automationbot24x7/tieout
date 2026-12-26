// The record of the testnet run that ships with the repository.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const EVIDENCE_DIR = new URL("../evidence/", import.meta.url);
export const EVIDENCE = new URL("testnet.json", EVIDENCE_DIR);

export function loadEvidence() {
  if (!existsSync(EVIDENCE)) throw new Error("evidence/testnet.json is missing; run `npm run fresh` to create one");
  return JSON.parse(readFileSync(EVIDENCE, "utf8"));
}

/** What each step of that run used and stored, for working out what it would cost elsewhere. One step to a line. */
const USAGE = new URL("usage.json", EVIDENCE_DIR);
export const loadUsage = () => JSON.parse(readFileSync(USAGE, "utf8"));
export const saveUsage = ({ rates, calls }) => writeFileSync(USAGE, `{"rates":${JSON.stringify(rates)},\n"calls":[\n${calls.map((call) => JSON.stringify(call)).join(",\n")}\n]}\n`);
