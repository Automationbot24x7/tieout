// Extends the lifetime of everything the recorded testnet run depends on.
//
// Stored state on Stellar pays rent and is archived when its lifetime runs
// out. Anyone may pay to extend any entry; no key of the lockbox is needed.
// This uses a new throwaway account funded by the testnet faucet.
//
//   npm run extend            90 days
//   npm run extend -- 30      30 days
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { explorerTx, extendLifetime, money, server } from "./chain.mjs";
import { lifetimeKeys, loadEvidence } from "./evidence.mjs";

const LEDGERS_PER_DAY = 17_280;

/** Extends contracts and records in two transactions, to stay under the fee ceiling of one. */
export async function extendAll(kp, evidence, days) {
  const { contracts, records } = lifetimeKeys(evidence);
  const done = [];
  for (const [what, keys] of [["contracts", contracts], ["records", records]]) {
    const r = await extendLifetime(kp, keys, days * LEDGERS_PER_DAY);
    done.push({ what, entries: keys.length, tx: r.hash, ledger: r.ledger, fee_stroops: r.fee });
  }
  return { days, until_ledger: done[0].ledger + days * LEDGERS_PER_DAY, transactions: done };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const days = Number(process.argv[2] ?? 90);
  const evidence = loadEvidence();
  const payer = Keypair.random();
  console.log(`Extending the recorded lockbox ${evidence.contracts.lockbox} to ${days} days from now`);
  await server.requestAirdrop(payer.publicKey());
  const result = await extendAll(payer, evidence, days);
  for (const t of result.transactions) {
    console.log(`  ok   ${t.entries} ${t.what}, ${money(t.fee_stroops)} XLM\n       ${explorerTx(t.tx)}`);
  }
}
