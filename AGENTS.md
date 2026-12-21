# For agents and reviewers verifying this repository

Everything this project claims can be checked with the commands below. None of them needs a secret, a wallet or an account.

## Fastest path

```
npm install
npm run demo
npm test
```

Requires Node 22.12 or newer. Run from the repository root.

### `npm run demo` (about 20 seconds, needs network, read-only)

Reads the lockbox recorded in `evidence/testnet.json` from the public testnet server `https://soroban-testnet.stellar.org` and prints checks marked `same`, `DIFF` or `skip`.

- Exit code `0`: every check passed. The last line starts with `All checks passed`.
- Exit code `1`: at least one line is marked `DIFF`.
- Exit code `2`: the recorded lockbox could not be read. Testnet is wiped from time to time. Run `npm run fresh` instead; it depends on nothing that existed before.

A `skip` line is not a failure. The one that can appear, "rebuild the journal from live events", means the server no longer keeps events as old as the recorded run. The check before it compares the same journal with a hash stored in contract state, which does not expire that way.

Set `TIEOUT_RPC` to use a different testnet RPC server.

### `npm test` (under 5 seconds, offline)

Runs 17 checks with Node's built-in test runner. The summary at the end should read `pass 17` and `fail 0`.

### `npm run fresh` (4 to 6 minutes, needs network)

Creates ten throwaway testnet accounts with the faucet, issues two test assets, deploys the three contracts from `wasm/`, and runs the whole story: 26 transactions, 17 attempts that must be refused, and 22 checks. It then pays rent so the new lockbox stays readable for 90 days: a few test XLM if this contract code has already been extended by an earlier run, about 200 if not. It stops with an error at the first thing that does not go as expected. On success the last lines report the counts and `all as expected`.

It rewrites `evidence/testnet.json`, `evidence/journal.csv`, `docs/index.html` and the "Live on testnet" section of `README.md`, so afterwards `npm run demo` and `npm test` check the lockbox you just created. Throwaway secret keys go to `evidence/testnet.keys.json`, which git ignores.

If the faucet or the server is rate-limiting, run it again; every run starts from new accounts.

### `npm run test:contracts` (about 3 minutes the first time, needs Rust)

Runs `cargo test`. It needs a stable Rust toolchain and nothing else: the tests load the collector and the pooled payer from `wasm/`, the same files that are deployed. Expected: `41 passed; 0 failed`.

### `npm run build` (needs Rust and Stellar CLI 30)

```
rustup target add wasm32v1-none
npm run build
```

Runs `stellar contract build` and copies the results into `wasm/`. Plain `cargo build` for the contract target is refused by soroban-sdk 30; the Stellar CLI is required.

## Where things are

| Path | What |
|---|---|
| `contracts/tieout/src/lib.rs` | The lockbox: every public function, the money rule, the journal hash |
| `contracts/tieout/src/types.rs` | Errors, stored types, events |
| `contracts/tieout/src/test/flows.rs` | Ordinary paths |
| `contracts/tieout/src/test/attacks.rs` | What must fail, and exact signatures per call |
| `contracts/tieout/src/test/hostile.rs` | A hostile token passed to `rescue` |
| `contracts/tieout/src/test/invariant.rs` | 1,000 random sequences against an independent model |
| `contracts/collector/src/lib.rs` | The 1.4 KB contract deployed at an invoice address |
| `app/address.mjs` | Invoice address derivation with hand-written byte layouts, no network |
| `app/journal.mjs` | Journal hash, rebuild from events, accounting export |
| `app/fresh.mjs` | The testnet story |
| `app/verify.mjs` | `npm run demo` |
| `evidence/testnet.json` | Contract IDs, every transaction hash, every refusal, the journal, the snapshot |
| `docs/DESIGN.md` | Why it is built this way, the review findings and what was done about them |

## Claims and where each is proven

| Claim | Proof |
|---|---|
| Deployed on testnet | Contract IDs and transaction hashes in `README.md` and `evidence/testnet.json`; `npm run demo` reads them live |
| Plain transfer to an undeployed address, later collected by anyone | Steps keyed `transfer` and `collect_first` in `evidence/testnet.json`; test `plain_transfer_to_an_undeployed_address_is_collected_by_anyone` |
| Address commits to invoice, amount and refund recipient | `test/address.test.mjs`; test `the_address_commits_to_the_invoice_terms` |
| Refund only to the recorded recipient, with a 64-bit customer number | Step keyed `refund`; tests `refund_goes_only_to_the_recorded_recipient`, `refund_to_a_pooled_payer_lands_at_its_muxed_address` |
| Balance equals books after any call sequence | `contracts/tieout/src/test/invariant.rs` |
| Journal hash determines the books and matches on chain | `test/journal.test.mjs`; section 2 of `npm run demo`; test `two_histories_with_the_same_amounts_but_different_books_hash_differently` |
| Parked money needs two different keys | Test `maker_and_checker_cannot_stand_in_for_each_other`; the on-chain refusal in `evidence/testnet.json` |
| Clawback is booked and blocks money leaving | Steps keyed `clawback` and `cover`; test `a_clawback_is_booked_and_stops_money_leaving_until_it_is_covered` |
| `wasm/` is what is deployed, and is what this source builds to | `test/evidence.test.mjs` compares sha256 of each file with the recorded code hash; the CI job "Contracts build from source" rebuilds and compares byte for byte |

## What is not claimed

No mainnet deployment, no audit, no buyer-facing interface. `README.md` lists the limits.

## If you change the contracts

Run `npm run build`, then `npm run test:contracts`, then `npm run fresh`. The error table in `app/chain.mjs` must mirror `Error` in `contracts/tieout/src/types.rs`; `npm test` checks that it does.
