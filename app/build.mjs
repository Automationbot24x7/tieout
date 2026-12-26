// Copies freshly built contracts from target/ into wasm/, the copies the
// scripts deploy, and prints their hashes. The pages come with copies of
// their own in docs/wasm/: they compare them with what is on chain, and
// upload them if testnet has been reset. Run through `npm run build`.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

for (const folder of ["wasm", "docs/wasm"]) mkdirSync(new URL(`../${folder}/`, import.meta.url), { recursive: true });
for (const name of ["tieout", "collector", "pooled_payer", "gateway", "lookalike"]) {
  const from = new URL(`../target/wasm32v1-none/release/${name}.wasm`, import.meta.url);
  const to = new URL(`../wasm/${name}.wasm`, import.meta.url);
  copyFileSync(from, to);
  if (["tieout", "collector", "gateway"].includes(name)) copyFileSync(from, new URL(`../docs/wasm/${name}.wasm`, import.meta.url));
  const code = readFileSync(to);
  console.log(`${createHash("sha256").update(code).digest("hex")}  wasm/${name}.wasm  (${code.length} bytes)`);
}
