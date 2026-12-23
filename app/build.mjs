// Copies freshly built contracts from target/ into wasm/, the copies the
// scripts deploy, and prints their hashes. Run through `npm run build`.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

mkdirSync(new URL("../wasm/", import.meta.url), { recursive: true });
for (const name of ["tieout", "collector", "pooled_payer", "gateway", "lookalike"]) {
  const from = new URL(`../target/wasm32v1-none/release/${name}.wasm`, import.meta.url);
  const to = new URL(`../wasm/${name}.wasm`, import.meta.url);
  copyFileSync(from, to);
  const code = readFileSync(to);
  console.log(`${createHash("sha256").update(code).digest("hex")}  wasm/${name}.wasm  (${code.length} bytes)`);
}
