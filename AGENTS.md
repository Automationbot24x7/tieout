# For agents and reviewers verifying this repository

What this project claims about its contracts and pages can be checked with the commands below. None of them needs a secret, a wallet or an account. [docs/CHECKS.md](docs/CHECKS.md) lists every claim with the test or transaction behind it and the commands that run it; [docs/LIMITS.md](docs/LIMITS.md) lists what is not claimed; and [the end of this file](#what-rests-on-the-authors-word) lists what no command here can show.

## Fastest path

```
npm install
npm run demo
npm test
```

Requires Node 22.12 or newer. Run from the repository root. Whatever is sent is sent on Stellar's public testnet, from throwaway accounts made with its faucet. Every command ends with exit code 0 only if everything went as expected.

## The commands, and what they should print

### `npm run demo` (about ten seconds, needs network, read-only)

Reads the lockbox recorded in `evidence/testnet.json` from the public testnet server `https://soroban-testnet.stellar.org` and prints checks marked `same`, `DIFF` or `skip`. `npm run demo -- --all` lists every transaction of the recorded run as well.

- Exit code `0`: every check passed. The last line starts with `All checks passed`.
- Exit code `1`: at least one line is marked `DIFF`.
- Exit code `2`: the recorded lockbox could not be read. Testnet is wiped from time to time. Run `npm run fresh` instead; it depends on nothing that existed before.

A `skip` line is not a failure. It can appear for the two checks that ask a history server, `https://horizon-testnet.stellar.org`, when that cannot be reached: how the lockbox was created, and how the pay-in account was locked.

Set `TIEOUT_RPC` to use a different testnet RPC server.

### `npm test` (under a minute, offline)

Runs 233 checks with Node's built-in test runner. The summary at the end should read `pass 233` and `fail 0`.

Most of them run the project on a network in memory (`test/model.mjs`). `test/desk-page.test.mjs` and `test/pay-page.test.mjs` use the seller's page and the buyer's as they are in `docs/`, in a small browser (`test/browser.mjs`). `test/life.test.mjs` puts a lockbox through eight random lives and compares what the desk shows with what is there; `LIVES=1000 node --test test/life.test.mjs` runs a thousand, in three to four minutes. `test/commands.test.mjs` reads what `demo`, `invoice` and `extend` print.

### `npm run invoice` (about ten seconds, needs network, read-only)

Prints one invoice of the recorded lockbox as its buyer would check it before paying, by default the one that was paid by a plain transfer to an address with nothing there: first how the invoice stands and what the comparisons came to, then the amount, what is booked, the invoice's address and the refund recipient, then the five comparisons marked `same` or `DIFF` (address, the lockbox's code, the code it was created with, collector code, token is a built-in asset contract), one line marked `read` (the treasury), and one marked `you` for what no program can check: that the lockbox is the seller's and the terms are what was agreed. The address is printed only if all five passed. The third is read from `https://horizon-testnet.stellar.org`; a comparison that could not be made is marked `unchecked`. Exit code 0 means every comparison was made and passed, 1 that one failed or could not be made, 2 that the invoice could not be read. `npm run invoice -- 5` picks another invoice; `npm run invoice -- <lockbox C address> <number>`, or a seller's link in quotes, reads one of any lockbox. It uses the module the invoice's page loads, `docs/invoice.js`, and the same rule: the page shows the address only in the case that ends here with 0.

`npm run invoice -- 7` is the invoice that was paid through a pay-in account. After the invoice's own checks it prints the pay-in address the gateway names for that invoice and five checks on it, marked `same`: no signer, a route to this invoice's address that it can use, the gateway's code, the transaction that created the account and the one its only signer named (read from `https://horizon-testnet.stellar.org` and verified locally, down to what the second one authorised), and time left. Others that were opened for the invoice in the last week are listed if they hold money. Anyone can put an account under an invoice in the gateway, so a pay-in address that fails is printed as turned down and does not change the exit code. (The transaction that opened the route is named here by its own hash. Another account paid its fee, by a transaction around it with a hash of its own, which is the one in the record.)

### `npm run mainnet` (about ten seconds, needs network, read-only)

Asks Stellar's real network, where nothing of this has ever run. No key is used and nothing is sent: a server says what a transaction would do, and what the network charges, for the asking. Expected:

- `Would it run there?` with five lines marked `yes`: it takes the lockbox's code, the collector's and the gateway's as they are in `wasm/`; Circle's USDC goes to any address without its issuer's approval; and a transfer of real USDC reaches an invoice's address with nothing there.
- `What would it cost there now?` with the price of an XLM and six figures. The last lines give the sum for an invoice, 1.8 US cents on 26 December 2026, which moves with the price of XLM and with how much the network stores.

Exit code 0 if every answer was yes, 1 after a `NO`, 2 if none of three public servers answered. `TIEOUT_MAINNET_RPC` names others. The costs are worked out by the network's own formula, in `app/fees.mjs`, from what the recorded calls used (`evidence/usage.json`); `npm test` checks that the formula gives what testnet charged for each of them.

### `npm run seller` (about three and a half minutes, needs network)

A seller's month, run through `docs/desk.js`, the module the seller's desk loads, with assertions and new accounts. It opens a lockbox for a currency the network has not seen, records twenty invoices in one transaction from a list such as an accounting program exports, and one more on its own, makes a pay-in account, and pays them by transfer, by part payment, by overpayment, through that account, in the wrong currency, and by mistake to the lockbox itself. Then it books it all, has the seller refund one overpayment and a customer take another back without the seller, gives credit notes, releases the mistaken payment by two people, covers a clawback, sweeps, cancels and closes. It checks the desk's figures against the token's balances, its journal against the hash the contract certified, the statement's last balance against what the lockbox holds, that pressing refund twice pays once, and that a computer that has never seen the lockbox shows the same. The last line starts with `All as expected`.

### `npm run playground` (about three minutes, needs network)

Creates four throwaway accounts, deploys a new lockbox that holds test XLM, and runs the steps of the page's tour against it with assertions: an invoice, a transfer to its address with nothing deployed there, a collection by an account with no role, an overpayment the seller cannot take, a refund, a mis-sent payment that is parked, and a sweep. It then records a second invoice and pays it the way the invoice's page does: a new wallet with no role sends two plain transfers to the invoice's address, one of them over, and collects; the page's five comparisons must pass first, and the excess must be a credit for the buyer the invoice names. It then records a third invoice and pays it the way an exchange would: a new wallet creates an ordinary account that is locked in the transaction that creates it and has one route in the gateway, a different wallet sends that account one classic payment, anyone forwards, anyone collects. It uses the modules the pages load, `docs/playground.js`, `docs/invoice.js` and `docs/payin.js`. The last line reads `All as expected.` It writes no files.

- `npm run playground -- --batch` then records ten more invoices, pays each by transfer, and collects all ten in one transaction. About two minutes more.
- `npm run playground -- --upload` uploads the contracts' code first even if it is already on the network, which is the path taken after a testnet reset.

### `npm run attacks` (about two minutes, needs network)

Carries out four attacks on testnet, side by side. Each of the first three builds something whose every address runs the published code and holds the right state, asserts that exactly one of the payer's checks turns it down, then ignores the check, pays 10 test XLM, and asserts that the thief takes them. For each of the three it prints a link; with `npm run serve` running, that opens the invoice's page, which turns it down.

1. An ordinary account that approves a second spender, opens a route to the invoice, and only then switches its key off.
2. A contract (`contracts/lookalike`) that answers `open` as the gateway does, approves a thief in the same call, and then replaces its own code with the gateway's. It also asserts that the page's own code refuses to make an account through it.
3. A contract that plants a contract at an invoice's future address, has it approve a thief, and then turns both into the published collector and the published lockbox. It is created by another account than the seller it names, so without being told which transaction that was the check comes out as `unchecked`, which is enough for the page to keep the address back; told, it comes out as `differs`.
4. Dust, sent to make calls fail that others have signed. Five collections and the seller's close are signed for one and the same state of a lockbox whose journal is five entries short of a full page. A stranger then sends it dust twice and has it booked once. All six must go through.

The last line reads `Three turned down, each by one check, and one that comes to nothing. All as expected.`

### `npm run collect -- <lockbox>` (seconds, needs network)

Books whatever has arrived for a lockbox's invoices, from an account made on the spot. For a lockbox with nothing waiting it says so and sends nothing.

### `npm run serve` (the pages, locally)

Serves `docs/` at `http://127.0.0.1:4173/`, or at the next free port, and prints the three addresses.

- `/desk.html` is the seller's desk. "Open one with test wallets" puts a new lockbox on testnet in about fifteen seconds. Whatever the seller does in `npm run seller` can be done there by hand. The keys of test wallets are made in the browser and kept in its local storage: test wallet 1 is the seller, 2 the second person, 3 a customer.
- `/pay.html?lockbox=<C address>&invoice=<number>` is one invoice's own page: it reads and checks the invoice, then offers to pay it from the Varial browser extension (formerly Freighter) or from test wallet 3, the customer the desk suggests for its invoices. After an overpayment is collected, that customer has a button, "Take it back", that needs nothing from the seller. The panel "Paying from an exchange?" makes a pay-in address for an open invoice, shows it once its five checks pass, and, when the lockbox holds XLM, has a button that sends it one classic payment from a new test wallet; "Pass it on and collect" then forwards and collects. For a lockbox that holds an issued asset the address is made and checked the same way, and the test payment is left to `npm run seller` and `npm run fresh`, which have an account that holds the asset. Every invoice of the recorded lockbox is settled, so to press these buttons use an invoice from the desk or the tour.
- `/` is the tour, and the recorded lockbox checked live from the browser.

### `npm run fresh` (six to ten minutes, needs network)

Creates ten throwaway accounts, issues two test assets, deploys the four contracts from `wasm/`, and runs the whole story: 44 transactions, 26 attempts that must be refused, and 39 checks. It then pays rent so the new lockbox stays as it is for 170 days: about 70 test XLM in the recorded run, more or less by what is paid for already and by the rate of the day. It stops with an error at the first thing that does not go as expected. On success the last lines report the counts and `all as expected`.

It rewrites `evidence/testnet.json`, `evidence/usage.json`, `evidence/journal.csv`, `docs/index.html`, `docs/TESTNET.md`, `docs/deployed.json` and one line of `README.md`, so afterwards `npm run demo` and `npm test` check the lockbox you just created. Throwaway secret keys go to `evidence/testnet.keys.json`, which git ignores.

If the faucet or the server is rate-limiting, run it again; every run starts from new accounts.

### `npm run extend`, `npm run page`

`extend` pays rent for the recorded lockbox, or for any other (`-- <lockbox> [days]`), from an account made on the spot: expect two lines marked `ok`, each with a transaction. `page` writes the front page, `docs/TESTNET.md` and the README's testnet line again from the record, offline, and says so.

### `npm run test:contracts` (about three minutes the first time, needs Rust)

Runs `cargo test`. It needs a stable Rust toolchain and nothing else: the tests load the collector and the pooled payer from `wasm/`, the same files that are deployed. Expected: `93 passed; 0 failed` for the lockbox, `17 passed; 0 failed` for the gateway and `3 passed; 0 failed` for the collector. The two helper contracts, which have no tests of their own, report 0.

### `npm run mutants` (six minutes on twelve cores, up to an hour on two, needs Rust)

Checks the tests. It copies the three contracts to `target/mutants/`, breaks every guard, signature check, sum, comparison, storage write and event in every way its rules know, compiles all 536 breaks into one build with a switch, and runs the contract tests once for each. The last line should read `530 of 536 breaks noticed by a test, 6 that change nothing, 0 missed`, with exit code 0. Those that change nothing are named in `SAME` in `app/mutants.mjs`, each with the reason, and it is an error if a test does notice one of them. `npm run mutants -- --all` lists every break with the test that noticed it.

### `npm run build` (needs Rust and Stellar CLI 30)

```
rustup target add wasm32v1-none
npm run build
```

Runs `stellar contract build` and copies the results into `wasm/`. Plain `cargo build` for the contract target is refused by soroban-sdk 30; the Stellar CLI is required. The build is reproducible: CI rebuilds the contracts on Linux and fails unless the result is byte-identical to the files in `wasm/`, which were built on Windows with rustc 1.100.1. A different compiler version may produce different bytes.

## Where things are

| Path | What |
|---|---|
| `contracts/tieout/src/lib.rs` | The lockbox: every public function, the money rule, the journal |
| `contracts/tieout/src/types.rs` | Errors, stored types, events |
| `contracts/tieout/src/test/flows.rs` | Ordinary paths |
| `contracts/tieout/src/test/notes.rs` | Credit notes, and what the seller's key cannot do |
| `contracts/tieout/src/test/state.rs` | The lists the contract keeps: invoices, proposals, the journal |
| `contracts/tieout/src/test/attacks.rs` | What must fail, and exact signatures per call |
| `contracts/tieout/src/test/hostile.rs` | A hostile token passed to `rescue`, and lockboxes whose token moves nothing or keeps a part |
| `contracts/tieout/src/test/events.rs` | What each call publishes, every field |
| `contracts/tieout/src/test/edges.rs` | One unit, the exact refusal, the address's bytes, who pays for the code |
| `contracts/tieout/src/test/review.rs` | One test per finding of the second and third reviews, and calls overtaken by others |
| `contracts/tieout/src/test/invariant.rs` | 1,000 random sequences against an independent model |
| `contracts/collector/src/lib.rs` | The 1.4 KB contract deployed at an invoice's address; its tests are in `test.rs` beside it |
| `contracts/gateway/src/lib.rs` | The gateway: `open`, `forward`, and the route of a pay-in account |
| `contracts/gateway/src/test.rs` | Its tests, the last two through the lockbox and collector loaded from `wasm/` |
| `contracts/lookalike/src/lib.rs` | Not part of TieOut: what `npm run attacks` uses against the payer's checks |
| `contracts/pooled_payer/src/lib.rs` | Not part of TieOut: a demo wallet that pays for many customers from one balance |
| `app/address.mjs` | Invoice address derivation with hand-written byte layouts, no network |
| `app/fresh.mjs` | The testnet story |
| `app/verify.mjs` | `npm run demo` |
| `app/mainnet.mjs`, `app/fees.mjs` | `npm run mainnet`, and what a call costs by the network's own formula |
| `app/seller.mjs`, `app/playground.mjs`, `app/attacks.mjs`, `app/mutants.mjs`, `app/invoice.mjs`, `app/collect.mjs`, `app/extend.mjs` | The `npm run` commands of those names |
| `docs/desk.js` | The seller's side: a lockbox opened, followed, and every call on it prepared. Like the nine below, no page code: runs in a browser and in Node |
| `docs/sheet.js` | Lists of invoices read, as people type them and as accounting programs export them; and the statement that goes back |
| `docs/invoice.js` | One invoice read, checked and paid; the rule that a prepared transaction authorises one call and nothing else; the room left in a call for others that come first |
| `docs/payin.js` | Pay-in accounts made, read and checked |
| `docs/currency.js` | What a currency's issuer can do, whether an address can receive it, and the wrong currency found and sent on |
| `docs/history.js` | What code a contract was created with, proven from the transaction that created it |
| `docs/journal.js` | The journal read from the contract, its hash, and the accounting export |
| `docs/ledger.js` | Ledger entries read directly, up to two hundred to a request |
| `docs/base.js` | Amounts, the derivation of an invoice's address, the lockbox's error names, and an RPC server that is asked again when it does not answer, or answers with something older than was known already |
| `docs/playground.js` | The tour's steps |
| `docs/desk.html`, `docs/pay.html` | The seller's page and the buyer's. Static, not generated; `docs/ui.js` and `docs/app.css` are what they share |
| `docs/base.css`, `docs/tour.css`, `docs/favicon.svg` | Styles shared across all three pages, the front page and tour styles, and the double underline mark |
| `docs/index.html`, `docs/TESTNET.md`, `docs/deployed.json` | Generated from the evidence by `npm run page`, the first from `app/page.template.html` |
| `docs/HOW-IT-WORKS.md`, `docs/DESIGN.md`, `docs/REVIEWS.md`, `docs/COMPARED.md` | Every call and check; why it is built this way; what each review found and what was done; other projects |
| `test/desk.test.mjs`, `test/sheet.test.mjs`, `test/invoice.test.mjs`, `test/history.test.mjs`, `test/payin.test.mjs`, `test/journal.test.mjs`, `test/playground.test.mjs` | The same modules, function by function, offline; the tour and a pay-in account from beginning to end |
| `test/desk-page.test.mjs`, `test/pay-page.test.mjs`, `test/shop.mjs`, `test/browser.mjs` | Both pages used as they are, the lockbox they show, and the small browser they run in |
| `test/life.test.mjs`, `test/model.mjs` | The desk following a lockbox through random lives, and the network in memory it does so on |
| `test/commands.test.mjs`, `test/evidence.test.mjs`, `test/address.test.mjs` | What three commands print; the record, the error tables and the fee formula; the bytes an address is made of |
| `test/docs.test.mjs` | That the tests, files, commands and counts named in these documents exist, and that their sample code runs |
| `evidence/testnet.json`, `evidence/usage.json` | Contract IDs, every transaction hash, every refusal, the journal, the snapshot; and what each of those calls used of the network |

## What is not claimed

No mainnet deployment and no audit. It is not claimed that any exchange has paid a pay-in account: that route was run on testnet with classic payments from ordinary accounts, the operation an exchange withdrawal uses. It is not claimed that the pages were clicked through with the Varial extension installed: `npm test` runs them with a stand-in for it that signs with a test key. Nor that a seller, or an accounting program, has used any of this.

## What rests on the author's word

- What the reviews found, in [docs/REVIEWS.md](docs/REVIEWS.md): their reports are not in the repository. What was done about each finding is, with its tests.
- How many breaks made in the JavaScript went unnoticed ([docs/DESIGN.md](docs/DESIGN.md#testing-the-pages)): the script that made them is not in the repository. The one for the contracts is.
- That the pages were used in a real browser, with test wallets. `npm run serve` lets you do the same.
- What other products and projects do ([docs/COMPARED.md](docs/COMPARED.md)): read on the dates given there, with links.

## If you change the contracts

Run `npm run build`, then `npm run test:contracts` and `npm run mutants`, then `npm run fresh`, then `npm run playground`, `npm run seller` and `npm run attacks`, which can run at the same time. The error table in `docs/base.js` must mirror `Error` in `contracts/tieout/src/types.rs`, and the one in `docs/payin.js` must mirror `Error` in `contracts/gateway/src/lib.rs`; `npm test` checks that they do, and that the limits in `docs/desk.js` are the contract's.
