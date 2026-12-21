# TieOut

A receivables lockbox on Stellar where every invoice has its own address. A buyer pays with an ordinary transfer, and the address alone ties the money to the invoice. Nobody off-chain has to say which payment was for what.

Built for Stellar Hacks: Full Orbit (December 2026). It runs on testnet with test money and has not been audited.

## Try it

```
npm install
npm run demo
```

Needs Node 22.12 or newer. No keys, no wallet, no Rust. `demo` reads the lockbox that is live on testnet and checks it against the record in `evidence/`: the books equal the token balance, the journal hashes to the value the contract stored, and every invoice address is the one its terms imply. It takes about twenty seconds and changes nothing.

| Command | What it does | Needs |
|---|---|---|
| `npm run demo` | Checks the live lockbox against the recorded run. Read-only. | network |
| `npm test` | 17 offline checks of the address derivation, the journal hash and the bundled record. | nothing |
| `npm run fresh` | Runs the whole story from nothing on testnet: new throwaway accounts, new contracts, 26 transactions and 17 attempts that must be refused. Takes four to six minutes and rewrites `evidence/`, the status page and the testnet section below. | network |
| `npm run extend` | Pays to keep the recorded lockbox's storage alive. Anyone can. | network |
| `npm run test:contracts` | 41 contract tests, including 1,000 random call sequences against an independent model. | Rust |
| `npm run build` | Rebuilds the contracts into `wasm/`. | Rust, Stellar CLI |

If testnet has been wiped since the record was made, `demo` says so and points to `fresh`, which does not depend on anything that existed before.

## The problem

A business that invoices in stablecoins receives payments it cannot match. Exchanges and banks send plain transfers with no reference. Memos are dropped or mistyped. Amounts come in short or over. Refunds go back to an exchange's shared address rather than to the customer. Someone reconciles by hand, and whoever does that can also send money to the wrong place.

On Stellar there is a specific reason this is hard to fix in a contract: a contract cannot read the memo or the muxed ID of a transfer that pays it. Those appear in events, which contracts cannot read. So a contract that wants to know which invoice a plain transfer paid has two options: trust an off-chain service to tell it, or give every invoice its own address.

TieOut does the second.

## How it works

1. **The seller records an invoice**: a number, an amount, and the customer who gets any refund. The customer can be a pooled wallet plus that wallet's own customer number. The contract returns the invoice's address.
2. **The address is a contract that does not exist yet.** It is the address the lockbox would deploy to with the salt `sha256(invoice number, amount, customer number, customer address)`. Change any term and the address changes. Anyone can recompute it offline ([app/address.mjs](app/address.mjs)), so a buyer can check an address before paying.
3. **The buyer pays either way.** With a pay link, the buyer signs one call and the lockbox pulls the money. Or the buyer, their bank or their exchange sends a plain transfer to the invoice's address. Stellar's asset contract accepts a transfer to a contract address that has nothing deployed at it.
4. **Anyone collects.** `collect(invoice)` deploys a 1.4 KB collector at that address, with code fixed when the lockbox was deployed and the lockbox as its only owner, and pulls the balance in. The lockbox books what its own balance grew by, not what anyone reports.
5. **Booking.** Up to the amount due is applied to the invoice. Anything over becomes a credit on the receipt, refundable only to the recipient recorded there: the payer on a pay link, the invoice's customer on its address.
6. **Money leaves two ways only.** `sweep` sends applied cash to the treasury fixed at deployment; anyone may call it. `refund` sends a credit to its recorded recipient, including the customer number; the seller or the recipient may call it, and neither can change where it goes.
7. **Money sent to the lockbox itself is parked.** The contract cannot tell what it was for. A maker proposes an invoice for it and a different key approves. A release is capped at what the invoice owes and never creates a refundable credit.
8. **The wrong token sent to an invoice address** goes back to that invoice's customer with `rescue`, which anyone may call. The seller cannot redirect it.
9. **A clawback is booked, not hidden.** If the issuer claws money out of the lockbox, the contract records a shortfall in its journal and lets nothing leave until someone covers it with `cover`. A customer's stray payment is never used to fill the hole.
10. **Closing a period** stores a snapshot computed by the contract: the books, the number of receipts and the journal hash.

### The money rule

After every call:

```
token balance + shortfall = applied + credits + parked + reserved
```

`shortfall` is zero unless an issuer has clawed money back. Every call first brings the books into line with the balance, so stray transfers and dust cannot block a call or pass as applied cash.

### The journal

The contract keeps a running hash of every money movement:

```
next = sha256(previous[32] || entry[8] || kind[1] || reference[8] || amount[16] || applied[16])
```

Big-endian, 81 bytes. Kinds are 1 pay-link receipt, 2 invoice-address receipt, 3 released receipt, 4 refund, 5 sweep, 6 parked, 7 clawback booked, 8 clawback covered. Each entry is also an event. `demo` and the status page rebuild the hash and compare it with what the contract stored; [evidence/journal.csv](evidence/journal.csv) is the same journal as balanced debit and credit lines.

There is no admin key and no upgrade function. Seller, treasury, token, maker, checker and collector code are set at deployment and cannot change.

## Live on testnet

<!-- testnet:start -->
Recorded 2026-12-21: 26 transactions, 17 refused attempts, 22 checks. The full list with links is in [evidence/testnet.json](evidence/testnet.json) and on the [status page](docs/index.html).

| What | Where |
|---|---|
| Lockbox | [`CA26GAYJR6FZKBDV4LG55W5G4RLUTLII3EQAK2KJRYHX6ME4USHHGBJV`](https://stellar.expert/explorer/testnet/contract/CA26GAYJR6FZKBDV4LG55W5G4RLUTLII3EQAK2KJRYHX6ME4USHHGBJV) |
| Test dollar (TUSD) | [`CDGNYUU7EQ2RQHEX4UZJQZV4VXC2N5WLZNQ5GIRUXJN5L5B2G22VKBHA`](https://stellar.expert/explorer/testnet/contract/CDGNYUU7EQ2RQHEX4UZJQZV4VXC2N5WLZNQ5GIRUXJN5L5B2G22VKBHA) |
| Pooled payer (demo wallet) | [`CCKG2ZFQJDX6G4WVW6BJMKLTXHJWDWLGVC7RSZV4OPVZEXBWLM7CFOAP`](https://stellar.expert/explorer/testnet/contract/CCKG2ZFQJDX6G4WVW6BJMKLTXHJWDWLGVC7RSZV4OPVZEXBWLM7CFOAP) |
| Lockbox code, sha256 of `wasm/tieout.wasm` | `c970ab284ab32a9039f964c7bdac1144a7916f84b3c6b4630c3921ac87b132ca` |
| Collector code, sha256 of `wasm/collector.wasm` | `1c75ba99bb0fd169703308ad775301433460b0169b22ef9c8ad30ae27341e2d4` |
| Storage paid until | ledger 7922049, about 90 days after the run |

The transactions that carry the main claims:

- [A plain transfer of 500 TUSD to an invoice address with nothing deployed there](https://stellar.expert/explorer/testnet/tx/59110f66925b6deb731a663c770766cfcd188456e4426162b29ee6eeca018ef5), then [a stranger collects it](https://stellar.expert/explorer/testnet/tx/467e69ee6cf484c9b7045f0f8802b03f36054567b6adc7f1931c23d7f46896e0) into the right invoice with no signature from seller or buyer.
- [A second part payment to the same address](https://stellar.expert/explorer/testnet/tx/31de277f8cebe698f02fae02fd4f223d727d9cbe29ff0f94f204846df8ddb0f9) is collected through the collector already there.
- [The wrong currency sent to an invoice address](https://stellar.expert/explorer/testnet/tx/0ada7dc37f2353a9e8001e3c925a17fc2f4fcdb3e7bb2c825adc53002ae8fad5) goes back to that invoice's customer, not to the seller.
- [A pooled contract overpays for one of its customers](https://stellar.expert/explorer/testnet/tx/06c8ba5dcfcc086b802e1923d2907887a403164303fe154114d982291f5ac0f1), and [the refund](https://stellar.expert/explorer/testnet/tx/de54328a24df21aa4ccde4bb56f02be3564d9a8c74c53658570bbe13014c69dc) lands at the pool's address carrying that customer's 64-bit number.
- [Money sent to the lockbox itself](https://stellar.expert/explorer/testnet/tx/0365a6cc150419ed55c85255cf063147c695bc7426292cf98bc0295a80ee2f15) is parked until [the maker proposes](https://stellar.expert/explorer/testnet/tx/ce3c66fc83114a3ad29eece1084ced48acc1ebb102a73648dba4608c7c04b093) and [a different key approves](https://stellar.expert/explorer/testnet/tx/244ba85d3742f945143baf915831a5eec70dcd6ce30be8d8cab1b03b542798cc).
- [The issuer claws money back](https://stellar.expert/explorer/testnet/tx/afa8fe8255d582bfd895da758810dab287afcd1698b3718c464e672344e3ac4f); nothing can leave until [the shortfall is covered](https://stellar.expert/explorer/testnet/tx/7b34928b26af7f271ae670b03770c11cedfa5a473f283f43e380379272c652dc).
- [The seller closes the period](https://stellar.expert/explorer/testnet/tx/7830eb470a21eaa0aafbbee1d56a36680364c1de125b526579904d9de6888a48) and the contract stores a snapshot with the journal hash `caab9e43e0b112c3ea4dde2ccb54d40157dcc99f465eb5a44aec07af08014639`.
- Refused on chain, with a failed transaction to show for it: [a stranger calls the collector directly to divert the money](https://stellar.expert/explorer/testnet/tx/f83ead7cb949dadbd2dc05251cb9a3a21fdc98cfba831aab3250405031a407e7); [maker approves the maker's own proposal](https://stellar.expert/explorer/testnet/tx/7af53682fe95ff5d7ee934909f2349ff76551f0c384b5cfe0cff8e7c860f5b2e).

### What it cost

Network fees actually charged in that run, in XLM. Most of each fee is rent for the storage the call creates or renews, at testnet's current rate.

| Call | Fee (XLM) |
|---|---|
| Record an invoice | 0.1179 |
| Pay by pay link | 0.2148 |
| Plain transfer to an invoice address (the token's fee, paid by the buyer) | 0.0810 |
| Collect, first time (deploys the collector) | 0.2005 |
| Collect again from the same address | 0.1372 |
| Pay from a pooled contract | 0.1359 |
| Refund a credit | 0.0428 |
| Send a wrong token back | 0.1448 |
| Propose a release | 0.0753 |
| Approve a release | 0.1846 |
| Sweep to the treasury | 0.0009 |
| Cover a shortfall | 0.0010 |
| Close a period | 0.1582 |

Extending storage lifetimes to 90 days cost a further 5.8434 XLM in this run. Contract code is stored once per hash, so a run pays for the code's lifetime only if no earlier run has; the first run with this code paid about 200 XLM for it.
<!-- testnet:end -->

## What is checked, and how to check it yourself

| Claim | Evidence | Command |
|---|---|---|
| A plain transfer to an undeployed address is collected into the right invoice by anyone | Testnet transactions above; `plain_transfer_to_an_undeployed_address_is_collected_by_anyone` | `npm run fresh`, `npm run test:contracts` |
| An invoice address commits to its amount and refund recipient | Offline derivation equals the contract's for every recorded invoice; `the_address_commits_to_the_invoice_terms` | `npm test`, `npm run demo` |
| Refunds reach only the recorded recipient, including a 64-bit customer number | `refund_goes_only_to_the_recorded_recipient`; the refund transaction above | `npm run test:contracts` |
| The books equal the balance after any sequence of calls | 1,000 random sequences of 28 calls against a model that also recomputes the journal hash, with clawbacks and stray transfers mixed in | `npm run test:contracts` |
| Each call needs exactly the signatures it should | Tests that mock one exact signature and nothing else ([attacks.rs](contracts/tieout/src/test/attacks.rs)) | `npm run test:contracts` |
| A hostile token passed to `rescue` cannot reach real money | A token that lies about balances, tries to spend from the collector and the lockbox, and calls back in ([hostile.rs](contracts/tieout/src/test/hostile.rs)) | `npm run test:contracts` |
| The live lockbox matches the record | Balance, books, stored journal hash, addresses | `npm run demo` |
| The contracts in `wasm/` are the ones deployed | Their sha256 equals the code hashes recorded at deployment | `npm test` |

The random test is only worth something if it can fail. With a one-unit error planted in the contract's accounting, all four of its parts fail; that was checked twice during development, once in receipt booking and once in shortfall cover.

## What already exists, and what is different here

- **Inferara's stablecoin-close** (HackMeridian 2026) pays invoices by direct contract call and anchors a month-end report hash. It rates memo matching of plain transfers as low confidence.
- **Mavalt** ([devpost.com/software/mavalt](https://devpost.com/software/mavalt)) accepts plain transfers to muxed addresses and has an off-chain keeper attest which invoice each one paid. Its own write-up says pay-by-transfer cannot be trustless.
- **One address per payment** is how exchanges take deposits, and deriving an address before deploying to it is a known pattern on EVM chains (CREATE2).

What I did not find on Stellar, searching in December 2026, is a project that gives each invoice a not-yet-deployed contract address. The parts that are new in combination: the address commits to the amount and the refund recipient as well as the invoice; collection is open to anyone and trusts only the lockbox's own balance; whatever cannot be attributed on chain needs two keys; and a clawback is a journal entry rather than a silent difference.

## Limits

- **Testnet, test assets, no audit.** The contracts had one independent review pass by an AI reviewer, which found no way to misdirect money and four weaknesses that were then fixed (see [docs/DESIGN.md](docs/DESIGN.md)). That is not an audit.
- **The seller is trusted to record the right terms.** A buyer can verify that an address matches the terms they were given, but the contract cannot know what was agreed.
- **Maker and checker together are trusted for parked money.** The transaction hash a proposal cites is a reference for the checker, not something the contract can verify.
- **Parked money can only go to an invoice.** The contract does not know who sent it, so it cannot send it back.
- **The issuer keeps its powers.** A clawback is detected and booked, not prevented. An issuer that freezes the lockbox or an invoice address stops that money moving. An asset that requires the issuer to approve every holder would need each invoice address approved, which makes it a poor fit.
- **A stray transfer and a clawback between two calls offset each other**, because the contract sees only its balance.
- **A wrong token sent to the lockbox itself**, rather than to an invoice address, is stuck.
- **No upgrade path, by design.** A bug means deploying a new lockbox. The treasury cannot be changed either.
- **Storage costs rent.** Each call tops up what it touches to 30 days. Entries left longer are archived, not deleted, and the next transaction that needs them restores them, at a cost to whoever sends it.
- **One token per lockbox.** Amounts are in the token's smallest unit.
- **Not built:** a buyer-facing interface, wallet integration, invoice documents, a mainnet deployment.

## Layout

```
contracts/tieout        the lockbox (src/lib.rs, src/types.rs) and its tests (src/test/)
contracts/collector     the contract deployed at each invoice address
contracts/pooled_payer  a demo wallet that pays for many customers from one balance
wasm/                   the built contracts that the scripts deploy
app/                    fresh.mjs (the story), verify.mjs (demo), address.mjs and journal.mjs (offline maths)
test/                   offline checks
evidence/               the recorded testnet run: testnet.json, journal.csv
docs/                   index.html (status page), DESIGN.md
```

[AGENTS.md](AGENTS.md) has exact commands and expected output for anyone, or any agent, verifying this repository.

## Building from source

`npm run build` needs Rust with the `wasm32v1-none` target and Stellar CLI 30. The build is reproducible: CI rebuilds the contracts on Linux and fails unless the result is byte-identical to the files in `wasm/`, which were built on Windows with rustc 1.100.1, and `npm test` checks that those files hash to the code deployed on testnet. A different compiler version may produce different bytes.

## How this was built

By one person during the hackathon window, with Claude Code as a coding assistant. Licensed under [MIT](LICENSE).
