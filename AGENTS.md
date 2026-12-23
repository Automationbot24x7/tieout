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

Runs 38 checks with Node's built-in test runner. The summary at the end should read `pass 38` and `fail 0`.

### `npm run invoice` (about ten seconds, needs network, read-only)

Prints one invoice of the recorded lockbox as its buyer would check it before paying: amount, what is booked, the address to pay, the refund recipient, then four comparisons marked `same` or `DIFF` (address, lockbox code, collector code, token is a built-in asset contract), one line marked `read` (the treasury), and one marked `you` for what no program can check: that the lockbox is the seller's and the terms are what was agreed. Exit code 0 means every check passed, 1 that one did not, 2 that the invoice could not be read. `npm run invoice -- 5` picks another invoice; `npm run invoice -- <lockbox C address> <number>` reads any lockbox. It uses the module the invoice page loads, `docs/invoice.js`.

`npm run invoice -- 7` is the invoice that was paid through a pay-in account. After the invoice's own checks it prints the pay-in address the gateway names for that invoice and five checks on it, marked `same`: no signer, a route to this invoice's address that it can use, the gateway's code, the transaction that created the account and the one its only signer named (read from `https://horizon-testnet.stellar.org` and verified locally, down to what the second one authorised), and time left. Anyone can put an account under an invoice in the gateway, so a pay-in address that fails is printed as turned down and does not change the exit code.

### `npm run playground` (about five minutes, needs network)

Creates four throwaway testnet accounts with the faucet, deploys a new lockbox that holds test XLM, and runs the steps of the page's playground against it with assertions: an invoice, a transfer to its address with nothing deployed there, a collection by an account with no role, an overpayment the seller cannot take, a refund, a mis-sent payment that is parked, and a sweep. It then records a second invoice and pays it the way the invoice page does: a new wallet with no role sends two plain transfers to the invoice's address, one of them over, and collects; the page's four comparisons must pass first, and the excess must be a credit for the buyer the invoice names. It then records a third invoice and pays it the way an exchange would: a new wallet creates an ordinary account that is locked in the transaction that creates it and has one route in the gateway, a different wallet sends that account one classic payment, anyone forwards, anyone collects. Last it builds a look-alike: an account that approved a second spender before locking itself. The run asserts that this account passes the checks made from ledger state, fails the one made from its history, and that the second spender does take the money sent to it. Then a second look-alike: it deploys `contracts/lookalike`, which answers `open` as the gateway does, approves a thief in the same call, and replaces its own code with the gateway's. The run asserts that the page's own code refuses to make an account through it, that an account made anyway sits at an address running the published gateway, locked, with a route to the invoice, that exactly one check fails, and that the thief takes the money sent to it. It uses the same modules the pages load, `docs/playground.js`, `docs/invoice.js` and `docs/payin.js`. The last line reads `All as expected.` It writes no files.

- `npm run playground -- --batch` then records ten more invoices, pays each by transfer, and collects all ten in one transaction. About three minutes more.
- `npm run playground -- --upload` uploads the contract code first even if it is already on the network, which is the path taken after a testnet reset.

### `npm run serve` (the page, locally)

Serves `docs/` at `http://127.0.0.1:4173/`. The page checks the recorded lockbox live from the browser and has the same playground, with every transaction signed in the page by keys it creates. `http://127.0.0.1:4173/pay.html?lockbox=<C address>&invoice=<number>` is one invoice's own page: it reads and checks the invoice, then offers to pay it from the Varial browser extension (formerly Freighter) or from a throwaway wallet made in the tab. Without the extension, "Use a throwaway test wallet" exercises the same transfer and collection. The panel "Paying from an exchange?" makes a pay-in address for an open invoice, shows it once its five checks pass, and, when the lockbox holds XLM, has a button that sends it one classic payment from a new test wallet; "Pass it on and collect" then forwards and collects. For a lockbox that holds an issued asset the address is made and checked the same way, and the test payment is left to `npm run fresh`, which has an account that holds the asset. Every invoice of the recorded lockbox is settled, so to press these buttons use an invoice from the playground on the status page.

### `npm run fresh` (5 to 15 minutes, needs network)

Creates ten throwaway testnet accounts with the faucet, issues two test assets, deploys the four contracts from `wasm/`, and runs the whole story: 34 transactions, 20 attempts that must be refused, and 31 checks. It then pays rent so the new lockbox stays readable for 90 days: a few test XLM if this contract code has already been extended by an earlier run, about 200 if not. It stops with an error at the first thing that does not go as expected. On success the last lines report the counts and `all as expected`.

It rewrites `evidence/testnet.json`, `evidence/journal.csv`, `docs/index.html` and the "Live on testnet" section of `README.md`, so afterwards `npm run demo` and `npm test` check the lockbox you just created. Throwaway secret keys go to `evidence/testnet.keys.json`, which git ignores.

If the faucet or the server is rate-limiting, run it again; every run starts from new accounts.

### `npm run test:contracts` (about 3 minutes the first time, needs Rust)

Runs `cargo test`. It needs a stable Rust toolchain and nothing else: the tests load the collector and the pooled payer from `wasm/`, the same files that are deployed. Expected: two results, `57 passed; 0 failed` for the lockbox and `15 passed; 0 failed` for the gateway.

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
| `contracts/tieout/src/test/review.rs` | One test per finding of the second and third reviews |
| `contracts/tieout/src/test/invariant.rs` | 1,000 random sequences against an independent model |
| `contracts/collector/src/lib.rs` | The 1.4 KB contract deployed at an invoice address |
| `contracts/gateway/src/lib.rs` | The gateway: `open`, `forward`, and the route of a pay-in account |
| `contracts/gateway/src/test.rs` | Its tests, the last two through the lockbox and collector loaded from `wasm/` |
| `contracts/lookalike/src/lib.rs` | Not part of TieOut: the attack the playground runs against the payer's checks |
| `app/address.mjs` | Invoice address derivation with hand-written byte layouts, no network |
| `app/journal.mjs` | Journal hash, rebuild from events, accounting export |
| `app/fresh.mjs` | The testnet story |
| `app/verify.mjs` | `npm run demo` |
| `app/playground.mjs` | `npm run playground` |
| `docs/playground.js` | The playground itself: no page code, runs in a browser and in Node |
| `app/invoice.mjs` | `npm run invoice` |
| `docs/invoice.js` | One invoice read, checked and paid: no page code, runs in a browser and in Node |
| `docs/payin.js` | Pay-in accounts made, read and checked: no page code, runs in a browser and in Node |
| `test/payin.test.mjs` | What the transaction that creates a pay-in account must look like, offline |
| `docs/pay.html` | The invoice page. Static, not generated |
| `docs/index.html` | The status page, generated from `app/page.template.html` and the evidence |
| `evidence/testnet.json` | Contract IDs, every transaction hash, every refusal, the journal, the snapshot |
| `docs/DESIGN.md` | Why it is built this way, the review findings and what was done about them |

## Claims and where each is proven

| Claim | Proof |
|---|---|
| Deployed on testnet | Contract IDs and transaction hashes in `README.md` and `evidence/testnet.json`; `npm run demo` reads them live |
| Plain transfer to an undeployed address, later collected by anyone | Steps keyed `transfer` and `collect_first` in `evidence/testnet.json`; test `plain_transfer_to_an_undeployed_address_is_collected_by_anyone` |
| Address commits to invoice, amount and refund recipient | `test/address.test.mjs`; test `the_address_commits_to_the_invoice_terms` |
| Refund only to the recorded recipient, with a 64-bit customer number | Step keyed `refund`; tests `refund_goes_only_to_the_recorded_recipient`, `refund_to_a_pooled_payer_lands_at_its_muxed_address` |
| Money sent for terms nobody recorded goes back only to the customer those terms name | Step keyed `rescue_unrecorded`; tests `money_sent_for_terms_nobody_recorded_goes_back_to_the_customer_those_terms_name`, `a_real_payment_is_never_sent_back` |
| The checker approves exactly the proposal it saw | The `ProposalChanged` refusal in `evidence/testnet.json`; test `the_checker_approves_exactly_the_proposal_it_looked_at` |
| A cover cannot be made to fail by covering a little first | Test `a_cover_signed_for_the_whole_shortfall_survives_a_part_cover_landing_first`, with one exact signature |
| A buyer can check an invoice and pay it from a wallet the lockbox has never heard of | `npm run invoice`; the second half of `npm run playground`; `docs/pay.html` |
| An invoice can be paid by one classic payment, which is all an exchange sends | Steps keyed `payin_lock`, `payin_open`, `classic_payment`, `forward` and `collect_payin` in `evidence/testnet.json`; section 4 of `npm run demo`; `npm run invoice -- 7`; test `money_sent_to_a_pay_in_account_pays_the_invoice` |
| Nothing can sign for a pay-in account, and its money can go to one address only | Section 4 of `npm run demo` reads the account's signers and route live; tests `a_route_cannot_be_changed_even_by_its_account`, `nobody_else_can_open_an_accounts_route`, `anyone_can_forward_and_only_to_the_destination` |
| An account rigged before it was locked is turned down | The last part of `npm run playground`; `test/payin.test.mjs` |
| A look-alike gateway that approved a second spender and then swapped its code for the published one is turned down | The last part of `npm run playground`, on testnet with `contracts/lookalike`; `test/payin.test.mjs`, "a call of open that authorises anything more than one approval of the gateway is turned down" |
| Ten first-time collections fit one transaction | `npm run playground -- --batch`; test `ten_first_time_collections_fit_one_transaction` |
| Balance equals books after any call sequence | `contracts/tieout/src/test/invariant.rs` |
| Journal hash determines the books and matches on chain | `test/journal.test.mjs`; section 2 of `npm run demo`; test `two_histories_with_the_same_amounts_but_different_books_hash_differently` |
| Parked money needs two different keys | Test `maker_and_checker_cannot_stand_in_for_each_other`; the on-chain refusal in `evidence/testnet.json` |
| Clawback is booked and blocks money leaving | Steps keyed `clawback` and `cover`; test `a_clawback_is_booked_and_stops_money_leaving_until_it_is_covered` |
| `wasm/` is what is deployed, and is what this source builds to | `test/evidence.test.mjs` compares sha256 of each file with the recorded code hash; `npm run demo` reads the code hash at the lockbox's address from the network and compares it with `wasm/tieout.wasm`; the CI job "Contracts build from source" rebuilds and compares byte for byte |

## What is not claimed

No mainnet deployment, no audit. It is not claimed that any exchange has paid a pay-in account: that route was run on testnet with classic payments from ordinary accounts, the operation an exchange withdrawal uses, and no exchange took part. Paying an invoice address directly still needs a payer who can send a token to a contract address. It is not claimed that the invoice page was clicked through with the Varial extension installed: that path was run against the wallet's published interface with a test signer, and the throwaway-wallet path was run for real. `README.md` lists the limits.

## If you change the contracts

Run `npm run build`, then `npm run test:contracts`, then `npm run fresh`, then `npm run playground`. The error tables in `app/chain.mjs` and `docs/playground.js` must mirror `Error` in `contracts/tieout/src/types.rs`, and the one in `docs/payin.js` must mirror `Error` in `contracts/gateway/src/lib.rs`; `npm test` checks that they do.
