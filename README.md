# TieOut

Invoices that match their own payments. TieOut is a receivables lockbox on Stellar where every invoice has its own contract address. A buyer pays that address with a plain token transfer, with no memo and no call to the lockbox. Anyone at all can then ask the lockbox to collect it, and the lockbox itself ties the money to the invoice. No indexer, bookkeeper or other off-chain party has to say which payment was for what, and none of them can send the money anywhere else. A payer who can only send an ordinary payment, such as a withdrawal from an exchange, sends it to an ordinary account that nothing can sign for and that can pass money on to that one invoice only.

Built for Stellar Hacks: Full Orbit (December 2026). It runs on testnet with test money and has not been audited.

```mermaid
flowchart LR
  B[Buyer] -- "plain token transfer" --> A["Invoice address<br>nothing deployed there"]
  E[Exchange, or any wallet<br>that sends ordinary payments] -- "ordinary payment" --> P["Pay-in account<br>no signers, one route"]
  P -- "forward, by anyone" --> A
  A -- "collect, by anyone" --> L["Lockbox<br>books always equal balance"]
  L -- "sweep, by anyone" --> T["Treasury<br>fixed at deployment"]
  L -- "refund of an overpayment" --> R["Recipient fixed<br>by the invoice address"]
  X[Money sent to the lockbox itself] -- "parked" --> L
```

![An invoice page: the invoice is open, a wallet pays its address with one transfer, anyone collects, and it shows as paid](docs/img/pay-invoice.gif)

*One invoice, from open to paid, on testnet: a wallet the lockbox has never heard of sends a plain transfer to the invoice's address, then anyone collects. Recorded from [docs/pay.html](docs/pay.html).*

## Try it

```
npm install
npm run demo
```

Needs Node 22.12 or newer. No keys, no wallet, no Rust. `demo` reads the lockbox that is live on testnet and checks it against the record in `evidence/`: the books equal the token balance, the journal hashes to the value the contract stored, every invoice address is the one its terms imply, and the recorded pay-in account still has no signer and one route. It takes about twenty seconds and changes nothing.

To use a lockbox of your own rather than read about one:

```
npm run serve
```

and open http://127.0.0.1:4173. The page creates four throwaway testnet accounts, deploys a lockbox for you, and walks through an invoice, a payment to its address, a collection by a stranger, an overpayment the seller cannot keep, a mis-sent payment and a sweep. Every step is a real testnet transaction signed in your browser, with the books drawn against the balance after each one. `npm run playground` runs the same steps from Node with assertions.

![The playground: the lockbox's balance drawn against its books, with the invoice just paid](docs/img/playground.jpg)

Every invoice also has a page of its own, [docs/pay.html](docs/pay.html), which is what a seller would send a buyer. It reads the invoice from the lockbox, works the address out again from the terms, compares the lockbox's code with the published files, and only then offers to pay: from the Varial browser wallet (called Freighter until October 2026) or from a throwaway test wallet made in the tab. For a payer who can only send an ordinary payment it makes, checks and shows a pay-in address, and when the lockbox holds XLM it has a button that sends one the way an exchange would. The playground links to it for each invoice you create, and the recorded invoices link to it from the status page. `npm run invoice` prints the same checks in a terminal.

| Command | What it does | Needs |
|---|---|---|
| `npm run demo` | Checks the live lockbox against the recorded run. Read-only. | network |
| `npm test` | 38 offline checks of the address derivation, the journal hash, the bundled record, what a pay-in account's creating transaction must look like, and the pages' own code. | nothing |
| `npm run invoice` | One invoice as its buyer would check it before paying: terms, address, code hashes, and its pay-in address if it has one. Read-only. `-- 7` for the invoice that was paid through a pay-in account, `-- <lockbox> <number>` for any lockbox. | network |
| `npm run playground` | Deploys a new lockbox holding test XLM and runs the page's steps against it, pays a second invoice the way its own page does, from a wallet with no role, and a third by an ordinary payment to a pay-in account. Then it builds two rigged look-alikes of a pay-in account, one that approved a thief before locking itself and one whose gateway did and then swapped its own code for the published one, and shows the checks turning both down. With assertions. About five minutes. Add `-- --batch` to also collect ten invoices in one transaction. | network |
| `npm run fresh` | Runs the whole story from nothing on testnet: new throwaway accounts, new contracts, 34 transactions and 20 attempts that must be refused. Takes five to fifteen minutes and rewrites `evidence/`, the status page and the testnet section below. | network |
| `npm run extend` | Pays to keep the recorded lockbox's storage alive. Anyone can. | network |
| `npm run test:contracts` | 72 contract tests: 57 of the lockbox, including 1,000 random call sequences against an independent model, and 15 of the gateway, two of which run a payment through all three contracts. | Rust |
| `npm run build` | Rebuilds the contracts into `wasm/`. | Rust, Stellar CLI |

If testnet has been wiped since the record was made, `demo` says so and points to `fresh`, which does not depend on anything that existed before. The playground uploads the contract code itself if it is no longer on the network.

## The problem

A business that invoices in stablecoins receives payments it cannot match. Transfers arrive with no reference. Memos are dropped or mistyped. Amounts come in short or over. Refunds go back to a shared address rather than to the customer. Someone reconciles by hand, and whoever does that can also send money to the wrong place.

On Stellar there is a specific reason this is hard to fix in a contract: a contract is not called when a token is transferred to it, and it cannot read events. So it cannot see the memo or the muxed ID of a transfer that pays it. The first thing done for this project was to confirm that on testnet: a transfer to a lockbox's muxed `W` address put the ID in the token's event and nothing reached the contract ([evidence/protocol-checks-2026-12-21.json](evidence/protocol-checks-2026-12-21.json)).

That leaves two ways to know which invoice a plain transfer paid: trust something off-chain that reads events and reports, or make the destination itself identify the invoice. TieOut does the second.

## Who it is for

A seller whose customers pay from wallets they control: a browser wallet, a multisig treasury, or another contract such as a payroll or escrow contract. The payer needs nothing from TieOut, only the ability to send a token to an address. A customer who can only withdraw from an exchange is served through a pay-in account, which costs the seller about 2 XLM for each invoice that needs one. The seller needs no server: no event reader to keep running, no database of which payment was which, and no key online that could send money somewhere else.

## How it works

1. **The seller records an invoice**: a number, an amount, and the customer who gets any refund. The customer can be a pooled wallet plus that wallet's own customer number. The contract returns the invoice's address.
2. **The address is a contract that does not exist yet.** It is the address the lockbox would deploy to with the salt `sha256(invoice number, amount, customer number, customer address)`. Change any term and the address changes. Anyone can recompute it offline ([app/address.mjs](app/address.mjs)), so a buyer can check an address before paying.
3. **The buyer pays one of three ways.** With a pay link, the buyer signs one call and the lockbox pulls the money. Or the buyer sends a plain token transfer to the invoice's address, from any wallet that can send to a contract address. Stellar's asset contract holds a balance for an address that has nothing deployed at it. Or, from an exchange or any wallet that sends only ordinary payments, the buyer pays the invoice's pay-in account, described below. In the last two the sender needs to know nothing about TieOut.
4. **Anyone collects.** `collect(invoice)` deploys a 1.4 KB collector at that address, with code fixed when the lockbox was deployed and the lockbox as its only owner, and pulls the balance in. The lockbox books what its own balance grew by, not what anyone reports. `collect_many` does up to ten at once.
5. **Booking.** Up to the amount due is applied to the invoice. Anything over becomes a credit on the receipt, refundable only to the recipient recorded there: the payer on a pay link, the invoice's customer on its address.
6. **Money leaves two ways only.** `sweep` sends applied cash to the treasury fixed at deployment; anyone may call it. `refund` sends a credit to its recorded recipient, including the customer number; the seller or the recipient may call it, and neither can change where it goes.
7. **Money sent to the lockbox itself is parked.** The contract cannot tell what it was for. A maker proposes an invoice for it and a different key approves, naming the invoice and amount it is approving, so the proposal cannot be swapped underneath it. A release is capped at what the invoice owes and never creates a refundable credit.
8. **Money at an address that is not a payment goes back.** A different token sent to an invoice address, or money sent to an address for terms the seller never recorded, is returned by `rescue` to the customer that address was derived for. Anyone may call it. Nobody can aim it: a different recipient is a different address.
9. **A clawback is booked, not hidden.** If the issuer claws money out of the lockbox, the contract records a shortfall in its journal and lets nothing leave until someone covers it with `cover`, which keeps what is missing and returns anything more. A customer's stray payment is never used to fill the hole.
10. **Closing a period** stores a snapshot computed by the contract: the books, the number of receipts and the journal hash.

### The money rule

After every call:

```
token balance + shortfall = applied + credits + parked + reserved
```

`shortfall` is zero unless an issuer has clawed money back. Every call that changes anything first brings the books into line with the balance, so stray transfers and dust cannot block a call or pass as applied cash.

### The journal

The contract keeps a running hash of every money movement:

```
next = sha256(previous[32] || entry[8] || kind[1] || reference[8] || amount[16] || applied[16])
```

Big-endian, 81 bytes. Kinds are 1 pay-link receipt, 2 invoice-address receipt, 3 released receipt, 4 refund, 5 sweep, 6 parked, 7 clawback booked, 8 clawback covered. Each entry is also an event. `demo` and the status page rebuild the hash and compare it with what the contract stored; [evidence/journal.csv](evidence/journal.csv) is the same journal as balanced debit and credit lines.

There is no admin key and no upgrade function. Seller, treasury, token, maker, checker and collector code are set at deployment and cannot change.

### Checking an address before you pay

A buyer who is handed an invoice does not have to trust it. The invoice page makes four comparisons in the buyer's browser before it offers to pay, and `npm run invoice` makes the same four in a terminal:

1. The address is what the recorded terms imply: recomputed offline ([app/address.mjs](app/address.mjs), [docs/playground.js](docs/playground.js)) from the lockbox's address, the invoice number, the amount and the refund recipient that `invoice(number)` returns. Money sent for terms that are not recorded is not a payment. It is not lost, since anyone can send it back with `rescue`, but it pays nothing.
2. The lockbox is this code: the hash of the code at its address is the sha256 of [wasm/tieout.wasm](wasm/tieout.wasm), which CI rebuilds from source.
3. The only contract the lockbox can deploy at the invoice address is the published collector, and nothing else is there now: the hash in `config()` is the sha256 of [wasm/collector.wasm](wasm/collector.wasm), and if something is deployed at the address already, it is that. A contract whose code is a reference that another contract can rewrite, which Protocol 30 allows, never counts as running the published code. These are statements about the code today. A lockbox that ran other code in the past could have left something behind that they do not see, which is one more reason the last check, that the lockbox is the seller's, is the buyer's own.
4. The token is one of Stellar's built-in asset contracts and not code somebody wrote. A lockbox can be deployed for any token contract, and a hostile one could do anything when asked to transfer, so the page refuses to pay with one. It shows the asset's issuer, because anyone can issue an asset with a familiar code.

When the page prepares the payment it also refuses any transaction whose simulation asks the wallet to authorise more than `transfer(wallet, invoice address, amount)` on that token.

Two things no program can check, and the page says so: that this lockbox belongs to the seller the buyer means to pay, since anyone can deploy the same code with a treasury of their own; and that the recorded amount and refund recipient are what was agreed. `npm run demo` makes the first three comparisons for every invoice of the recorded lockbox.

### Paying from an exchange: pay-in accounts

An exchange withdrawal is a classic payment to an account address, and a classic payment cannot name a contract address. That rules out an invoice address, and a muxed `W` address just the same. The usual answer is a deposit account whose owner reads memos and passes the money on, which brings back the trusted party this design removes.

A pay-in account is an ordinary `G` account made for one invoice:

1. One transaction creates it and, in the same transaction, sets its own key's weight to zero and makes the hash of one prepared transaction its only signer. The account's key signs that once and is thrown away.
2. The prepared transaction calls `open` on the gateway contract ([contracts/gateway](contracts/gateway/src/lib.rs)): the account approves the gateway as a spender of its balance, and the gateway writes down the account's route, which is the invoice's address. A route cannot be changed while it lasts, and an account that cannot sign cannot open another. Running that transaction uses up the signer, so the account now has no signers at all.
3. Anyone can send the account money with an ordinary payment. Anyone can then call `forward(account)`, which moves whatever has arrived to the route's destination and nowhere else. `collect` books it as usual.

There is no memo to read and nobody to read it. Nothing can sign for the account, and the only contract with a claim on its balance can send it to one place. The gateway has no admin and no upgrade, holds nothing itself, and is not specific to TieOut: it gives any contract address a way to be paid from an exchange.

A buyer does not have to take a pay-in address on trust either. The invoice page shows one only after five checks, and `npm run invoice` prints them:

1. Nothing can sign for the account: its own key has weight zero and it has no other signer.
2. Its route in the gateway leads to this invoice's address, in the invoice's token, the account can receive that token, and what the route holds back is no more than the account has and no less than it must keep, so a payment is passed on in full.
3. The gateway runs the published code, [wasm/gateway.wasm](wasm/gateway.wasm), which has no way to change itself.
4. The account was locked by the transaction that created it, and the one transaction it could still authorise was its own call of `open` for this route, authorising one approval, of the gateway, and nothing else. This is the only check that needs history. The page reads the two transactions from a Horizon server and checks their contents itself, including that the second hashes to the signer named in the first. Without this check an account could approve a second spender first and lock itself afterwards. `npm run playground` builds exactly that account on testnet: it passes the first three checks, fails this one, and the money sent to it is taken. The authorisation is checked, and not only the call, because check 3 says what the gateway's address runs now and not what it ran then. The playground builds that case too, with [contracts/lookalike](contracts/lookalike/src/lib.rs): a contract that approves a thief inside `open` and then replaces its own code with the gateway's.
5. The route has at least four days left: a day to pay in, and three more to pass the money on.

Check 4 is as good as the history server. The page verifies everything inside the two transactions, but it has to take the server's word that the first one it is given is the first there was, and it accepts that only from a server whose records go back as far as an approval can live (on a network younger than that, to within its first 1,024 ledgers). A server that lied about that, or that had dropped an earlier life of the account, would defeat this check. If the server cannot be asked, the address is not shown.

What it costs: the account keeps 2 XLM for good as the reserve the network requires (1.5 when the token is XLM), and whoever makes it pays the fee for opening the route, which is mostly rent paid up front for the route's whole life. The table under "What it cost" has the figure from the recorded run, for the default of 90 days. The gateway contract's own code pays rent too, once for everybody who uses it; the same section says what that came to. The network's limit is about 180 days. When a route runs out, whatever is still in the account stays there for good, whether it arrived late or arrived in time and was never passed on. So the page asks for payment three days before the route ends, shows that time, and stops offering the address a day before that, by its own clock as well as by what it last read. The times are worked out from ledger numbers at the pace the network reports, five seconds a ledger today, which its validators can change.

A payment does not move by itself. Someone has to call `forward` and then `collect`; anyone can, with the button on the invoice's page or with any tool that can call a contract. The page shows money waiting in a pay-in account, with that button, whether or not the account passes the checks for being offered to a payer: forwarding can only send it to the invoice. It looks in the account named in its link, the one the gateway remembers, any it has seen in that browser before, and any address pasted into it. The gateway remembers one account per invoice and anyone can replace it by opening a route of their own, so a payer should keep the address they paid, and a seller's link should carry it. More limits are listed below.

## Live on testnet

<!-- testnet:start -->
Recorded 2026-12-21: 34 transactions, 20 refused attempts, 31 checks. The full list with links is in [evidence/testnet.json](evidence/testnet.json) and on the [status page](docs/index.html).

| What | Where |
|---|---|
| Lockbox | [`CDK26WGWVHVULQP7UDHTMCLVMYD32IF3TA2YMIGRPNV5H7NOZK77FGYL`](https://stellar.expert/explorer/testnet/contract/CDK26WGWVHVULQP7UDHTMCLVMYD32IF3TA2YMIGRPNV5H7NOZK77FGYL) |
| Test dollar (TUSD) | [`CCK4IIO4N2E25GZZTRYIYGVELPLCZ6SN7SGDTGG2PZ7MKQPX6DZOPZXZ`](https://stellar.expert/explorer/testnet/contract/CCK4IIO4N2E25GZZTRYIYGVELPLCZ6SN7SGDTGG2PZ7MKQPX6DZOPZXZ) |
| Pooled payer (demo wallet) | [`CCDMTKPTIDEEGPY6UCURJZ6XABQGCY5LYFYPAJMBKPFLUN3JGM4AIE6O`](https://stellar.expert/explorer/testnet/contract/CCDMTKPTIDEEGPY6UCURJZ6XABQGCY5LYFYPAJMBKPFLUN3JGM4AIE6O) |
| Gateway for pay-in accounts | [`CBDDCKAC5U2DGFAFFJRY77YVMQJBF6RIXVN4ND2SNDWAODHU2Q7VK7I5`](https://stellar.expert/explorer/testnet/contract/CBDDCKAC5U2DGFAFFJRY77YVMQJBF6RIXVN4ND2SNDWAODHU2Q7VK7I5) |
| Pay-in account of invoice 7 | [`GCFXJC2ZTTHDWQB4XJWYQP7AYPOHC63R5QZACQQM76FNNDFVU6GCFZ4H`](https://stellar.expert/explorer/testnet/account/GCFXJC2ZTTHDWQB4XJWYQP7AYPOHC63R5QZACQQM76FNNDFVU6GCFZ4H) |
| Lockbox code, sha256 of `wasm/tieout.wasm` | `ba27ca032e7baa303cb1181f3c37a4f225e9b294d9f5cd48345a785388b3cc73` |
| Collector code, sha256 of `wasm/collector.wasm` | `1c75ba99bb0fd169703308ad775301433460b0169b22ef9c8ad30ae27341e2d4` |
| Gateway code, sha256 of `wasm/gateway.wasm` | `a00bfbd4b66affe311f246ba2531b18e37ac44c9a1219bae5824b1c3857af074` |
| Storage paid until | ledger 7926590, about 90 days after the run |

The transactions that carry the main claims:

- [A plain transfer of 500 TUSD to an invoice address with nothing deployed there](https://stellar.expert/explorer/testnet/tx/2f89e4fec804bc2f0c8a4fb0e3668be431d8daa5eb4416160bef7dcfabd61fe4), then [a stranger collects it](https://stellar.expert/explorer/testnet/tx/da257dec567e777b7585224a54357cfcf1d9db07bf5c9775be142f0eef764b59) into the right invoice with no signature from seller or buyer.
- [A second part payment to the same address](https://stellar.expert/explorer/testnet/tx/5666f896e939c6df38d27ce9d2e3245653b45a708cebd76ced8ba516a0c7f573) is collected through the collector already there.
- [One classic payment of 150 TUSD, the kind an exchange sends](https://stellar.expert/explorer/testnet/tx/c85b2fb3351a7c48f290d833e5dbfbd82d662bdf2cebdac55047be0c0ba4fcbd), to an ordinary account that was [created with its key switched off](https://stellar.expert/explorer/testnet/tx/310eff933ebc7bd5a190113816031ea858bda0a1b44c38b2b712e0184eb75dec) and [given one route](https://stellar.expert/explorer/testnet/tx/73028f72997502ef20c01291763f0fa878130f79c418281124786ce2ca9a1006): [a stranger forwards it](https://stellar.expert/explorer/testnet/tx/146f2355ab7a1369b189cca6d9d3e0af953564f3186077258dcaf81b47c2921a) to the invoice's address and [a stranger collects it](https://stellar.expert/explorer/testnet/tx/b80f7ca2ff72639442adebe721a2417f260d736e6694f809aaf666b27a9c07d3). No contract was called by the payer and nobody signed for the account.
- [The wrong currency sent to an invoice address](https://stellar.expert/explorer/testnet/tx/efe5efb6b01716e72405498fc63709d05f90b9a6b179847737d515202753d23d) goes back to that invoice's customer, not to the seller.
- [Money sent to an address for an invoice the seller never recorded](https://stellar.expert/explorer/testnet/tx/a1d60087f5a4e584ef79a4604f9ff248e398b676aa19ad9d53feedc84cb75c8b) goes back to the customer that address was derived for. Anyone can send it; nobody can redirect it.
- [A pooled contract overpays for one of its customers](https://stellar.expert/explorer/testnet/tx/ea88766838cb8189f800ae62b2a4325198e34d77a4e32ea6c9e26c80de94fef9), and [the refund](https://stellar.expert/explorer/testnet/tx/ec46707b7d8cf563faa048cd5ed55f2ff15ac59522f9d53987a2c7289e6ac69c) lands at the pool's address carrying that customer's 64-bit number.
- [Money sent to the lockbox itself](https://stellar.expert/explorer/testnet/tx/4862156098169e2d03ff5e1b30776ba9cfd6641048d011887ffe0e893d8aad9a) is parked until [the maker proposes](https://stellar.expert/explorer/testnet/tx/5ddc1bd4c31377bbd3ca258a5d64ed3362a3f14086ef8be7d82d7336ee5511cd) and [a different key approves](https://stellar.expert/explorer/testnet/tx/9c6239d8c368d99984110545f3a8effdf100eb48e96700cd67998d3a506ba70b).
- [The issuer claws money back](https://stellar.expert/explorer/testnet/tx/7b7854a401a077786a368ff5bfd461def0380816470ead2a8a7bc12c3c832f42); nothing can leave until [the shortfall is covered](https://stellar.expert/explorer/testnet/tx/2046d8319e630d0b38b50bf824608ac3b7afa4f5a9ead17e7ad7055281be274f).
- [The seller closes the period](https://stellar.expert/explorer/testnet/tx/957b9c443b6b336a4e600ac1da50fc5b2ecac6d72fe407dfab79cfc2b28c44fe) and the contract stores a snapshot with the journal hash `b4542222ad9e3d4db432263958f4c17f57dd1e17d5dbbcc2006f47468e1b992c`.
- Refused on chain, with a failed transaction to show for it: [a stranger calls the collector directly to divert the money](https://stellar.expert/explorer/testnet/tx/11febb9f897f05c088897fed91fa197ae0a173403d056ccdcb4deae7068b8d19); [maker approves the maker's own proposal](https://stellar.expert/explorer/testnet/tx/479458da6f7ce4146eb57494b9a6067c8a5019ea7295be57882e56b761b80e65).

### What it cost

Network fees actually charged in that run, in XLM. Most of each fee is rent for the storage the call creates or renews, at testnet's current rate.

| Call | Fee (XLM) |
|---|---|
| Record an invoice | 0.1261 |
| Pay by pay link | 0.2293 |
| Plain transfer to an invoice address (the token's fee, paid by the buyer) | 0.0864 |
| Collect, first time (deploys the collector) | 0.2140 |
| Collect again from the same address | 0.1464 |
| Create a pay-in account and lock it (plus 2 XLM that stay in the account, 1.5 if the token is XLM) | 0.00003 |
| Open its route for 90 days | 0.4438 |
| Classic payment to a pay-in account (paid by the payer) | 0.00001 |
| Forward from a pay-in account to the invoice address | 0.0867 |
| Pay from a pooled contract | 0.1450 |
| Refund a credit | 0.0625 |
| Send a wrong token back | 0.1547 |
| Send back money paid to an unrecorded invoice's address | 0.0687 |
| Propose a release | 0.0803 |
| Approve a release | 0.2016 |
| Sweep to the treasury | 0.0009 |
| Cover a shortfall | 0.0010 |
| Close a period | 0.1689 |

A pay-in account's fee is the first two rows it has in the table plus what stays in the account. Separately, the gateway contract's own code has to be kept alive, once for everybody who uses it, and that is the dearest thing here: asked in this run, the network quoted 22.6586 XLM for 30 more days of it, about 0.7553 XLM a day. Whoever deployed it paid for the first 90 days (0.1330 XLM in this run; code is stored once per hash, so that is small when an earlier run with the same code has already paid). After that, opening a route tops the gateway up for the days since the last one was opened, and forwarding never pays for it.

Extending storage lifetimes to 90 days cost a further 7.0824 XLM in this run. Contract code is stored once per hash, so a run pays for the code's lifetime only if no earlier run with the same code has: about 200 XLM the first time, a few XLM after that.
<!-- testnet:end -->

## What is checked, and how to check it yourself

| Claim | Evidence | Command |
|---|---|---|
| A plain transfer to an undeployed address is collected into the right invoice by anyone | Testnet transactions above; `plain_transfer_to_an_undeployed_address_is_collected_by_anyone` | `npm run fresh`, `npm run playground`, `npm run test:contracts` |
| An invoice address commits to its amount and refund recipient | Offline derivation equals the contract's for every recorded invoice; `the_address_commits_to_the_invoice_terms` | `npm test`, `npm run demo` |
| Refunds reach only the recorded recipient, including a 64-bit customer number | `refund_goes_only_to_the_recorded_recipient`; the refund transaction above | `npm run test:contracts` |
| Money sent for terms nobody recorded goes back to the customer those terms name, and to nobody else | The testnet transaction above; `money_sent_for_terms_nobody_recorded_goes_back_to_the_customer_those_terms_name`; `a_real_payment_is_never_sent_back` | `npm run fresh`, `npm run test:contracts` |
| The checker approves exactly the proposal it saw | `the_checker_approves_exactly_the_proposal_it_looked_at`; refused on testnet with `ProposalChanged` | `npm run test:contracts` |
| A cover cannot be made to fail by covering a little first | `a_cover_signed_for_the_whole_shortfall_survives_a_part_cover_landing_first`, with one exact signature and nothing else | `npm run test:contracts` |
| An ordinary payment to a pay-in account ends up at its invoice, with no signature for the account | The testnet transactions above, in an issued asset; `money_sent_to_a_pay_in_account_pays_the_invoice`, which checks that nothing was signed | `npm run fresh`, `npm run playground`, `npm run test:contracts` |
| A route is written once, by the account itself, and money moves only along it | `a_route_cannot_be_changed_even_by_its_account`; `nobody_else_can_open_an_accounts_route`, with one exact signature; `anyone_can_forward_and_only_to_the_destination`; refused on testnet with `RouteExists` | `npm run test:contracts` |
| An account rigged before it was locked, or by a look-alike gateway that later swapped its code, is turned down | Both built on testnet by the playground, where each fails the history check and loses the money sent to it; offline, seventeen wrong creating transactions and sixteen wrong opening ones are refused | `npm run playground`, `npm test` |
| The books equal the balance after any sequence of calls | 1,000 random sequences of 28 calls against a model that also recomputes the journal hash, with clawbacks, stray transfers and rescues mixed in | `npm run test:contracts` |
| Each call needs exactly the signatures it should | Tests that mock one exact signature and nothing else ([attacks.rs](contracts/tieout/src/test/attacks.rs)) | `npm run test:contracts` |
| A hostile token passed to `rescue` cannot reach real money | A token that lies about balances, tries to spend from the collector, waits for the lockbox's own call and tries to spend from the lockbox, and calls back in ([hostile.rs](contracts/tieout/src/test/hostile.rs)) | `npm run test:contracts` |
| Ten invoices, none collected before, fit in one transaction | `ten_first_time_collections_fit_one_transaction` measures it; the playground does it on testnet | `npm run playground -- --batch` |
| Storage lifetimes are topped up by use | `every_call_tops_up_the_lifetime_of_what_it_touches` | `npm run test:contracts` |
| The live lockbox matches the record | Balance, books, stored journal hash, addresses, configuration, and the code hash at its address | `npm run demo` |
| The contracts in `wasm/` are the ones deployed, and are what this source builds to | Their sha256 equals the code hashes recorded at deployment; CI rebuilds them and compares byte for byte | `npm test` |

The random test is only worth something if it can fail. With a one-unit error planted in the contract's accounting, all four of its parts fail; that was checked twice during development, once in receipt booking and once in shortfall cover.

## What already exists, and what is different here

- **Inferara's stablecoin-close** (HackMeridian 2026) pays invoices by direct contract call and anchors a month-end report hash. It rates memo matching of plain transfers as low confidence.
- **Mavalt** ([devpost.com/software/mavalt](https://devpost.com/software/mavalt)) accepts plain transfers to muxed addresses and has an off-chain keeper attest which invoice each one paid. Its own write-up says pay-by-transfer cannot be trustless.
- **One address per payment** is how exchanges take deposits, and deriving an address before deploying to it is a known pattern on EVM chains (CREATE2).
- **Muxed contract addresses.** Since Protocol 30 (CAP-84) a contract can be paid at a `W` address that carries a 64-bit ID. Two other entries in this hackathon give each invoice one, and both are good work: [Waypoint](https://github.com/0xChintan/waypoint-stellar) and [Inlet](https://github.com/nurettebayosa/inlet). The next section compares them with TieOut.

What I did not find on Stellar, searching in December 2026, is a project that gives each invoice a not-yet-deployed contract address.

### Compared with a muxed address per invoice

All three designs let a buyer pay with one plain transfer and no memo. They differ in who decides which invoice that transfer paid. CAP-84 says the ID in a `W` address serves "only to convey off-chain routing information in the event payload", and a contract cannot read events, so with a muxed address something off chain has to read the token's event and act on it. With a separate address per invoice, the destination is the reference and the contract can read its balance.

The two right-hand columns are my reading of their source on 21 December 2026 (Waypoint at commit `38ee1db`, Inlet at `64a27aa`). They may have changed since, and corrections are welcome.

| | TieOut | Waypoint | Inlet |
|---|---|---|---|
| Who decides which invoice a plain transfer paid | The contract, from the address the money arrived at | The merchant's backend, reading token events. The vault contract holds no invoice state | The owner's browser reads the event, then the owner calls `record_external` |
| What the contract checks at that point | The invoice's address held the money; it books what its own balance grew by | Nothing: matching is off chain | That the vault holds enough unbooked money. It cannot check the transfer carried this invoice's ID, as its own comment says |
| Where "paid" is recorded | On chain | The merchant's database, plus a signed webhook | On chain, on the owner's word |
| What must keep running | Nothing. Anyone can collect, at any later time | The merchant's indexer | The owner's browser, while the event is still within the RPC server's retention |
| Part payments and overpayments | On chain: part payments add up, and the excess is a credit refundable only to the recipient the address commits to | In the backend: part payments add up, and an overpayment is sent back to the sender after a grace period | An overpayment's excess stays unbooked; an underpayment is not recorded |
| Who can move money out | Anyone can sweep, only to the fixed treasury. Refunds go only to the recorded recipient | Operator and admin keys: sweep to the treasury, refunds and payouts to any destination, capped per day for the operator | The owner, to any destination |
| Admin or upgrade keys | None | Admin can replace the operator and the treasury; code upgrades behind a timelock, with an opt-out | None |
| A payer who can only send an ordinary payment, such as an exchange withdrawal | Pays an ordinary account that has no signers and one route, to the invoice's address. Nobody reads a memo or holds a key. About 2.5 XLM per account at testnet's rates, 2 of which stay in it, for up to about 180 days, plus a share of the gateway's rent | Cannot pay: a `W` address has to be paid through the asset's contract | Cannot pay. Its README says exchanges still have to add withdrawals to `W` addresses |
| On-chain cost per invoice, beyond the buyer's transfer | Two transactions: the seller records the invoice (0.12 test XLM in fees and rent in the recorded run), and someone collects, which the first time deploys a 1.4 KB contract (0.20) | None | Owner calls to create the invoice and to record the payment |

What they have that TieOut does not. Waypoint: nothing to deploy or call per invoice, automatic refunds of unknown and wrong-asset payments, reusable per-customer IDs, webhooks and a merchant SDK. Inlet: a hosted site, passkey accounts with sponsored fees, an atomic `pay` call, and an attested build. Waypoint needs no transaction per invoice at all besides the buyer's transfer. TieOut needs two, one from the seller to record the invoice and one from anybody to collect, and it is the most expensive of the three on chain; the buyer's part is over once the transfer lands.

What TieOut has that they do not: no party's say-so stands between a payment and its invoice. A seller's backend can be down, wrong or dishonest and the invoice is still paid, by the address the buyer checked before paying. And an invoice can be paid by a classic payment, which is all an exchange sends, without anyone matching it afterwards.

## Limits

- **A payer who cannot call a contract needs a pay-in account, and that has limits of its own.** An invoice address is a contract address, and a classic payment operation cannot name it. Wallets that hold the buyer's own keys can pay it directly: Varial (formerly Freighter) has sent to contract addresses from its own Send screen since version 5.23.1, and the invoice page asks it to sign that one transfer. Everyone else, a customer withdrawing from an exchange included, pays a pay-in account. Its limits: about 2 XLM stay in it for good, on top of the fee for opening its route; it works for 90 days by default and about 180 at most, and money still in it when its route ends, because it came late or because nobody passed it on, is stuck in an account nobody can sign for; it passes on one asset, and any other asset sent to it is stuck as well; a payment that arrives before its route is open is not passed on; an issuer that can freeze or claw back its asset can do so in a pay-in account as anywhere else, and an asset that needs the issuer's approval for each holder needs it for each pay-in account and for the invoice's address; for XLM, the half XLM of margin over the reserve would not survive the network raising its base reserve above 0.75 XLM, after which nothing could be forwarded; one of its five checks trusts a history server, as described above; and the gateway's code has to be kept alive, which costs more than anything else here (about 0.75 XLM a day on testnet when last asked, for everyone who uses it together). Opening a route pays for that up to 30 days ahead. If nobody opens one for longer, the gateway is archived and the next caller pays to restore it, which this project has not had the chance to run. A muxed address does not have this way out: CAP-84 says a muxed contract destination "can only originate from an invocation of the Stellar Asset Contract". There is also no standard pay link for a contract destination; SEP-7 does not cover it.
- **No exchange was involved in testing it.** The pay-in route was run on testnet with classic payments from ordinary accounts, which is the operation an exchange withdrawal uses. An exchange that insists on a memo, refuses an address it has not seen before, or sends a different asset from the one asked for is outside what was tested, and so is mainnet.
- **The Varial path was tested against the wallet's published interface, not the extension itself.** The invoice page loads Varial's own script and was run end to end on testnet with that script's functions replaced by ones that answer in the documented shape and sign with a test key. I did not have the extension installed to click through its approval window. The throwaway-wallet path on the same page was run for real in a browser, and CI runs the module behind it from Node on every push.
- **Testnet, test assets, no audit.** The contracts had three independent review passes by AI reviewers, the third one of the fixes made after the second; the invoice page had one of its own, which found that it did not check the token. None found a way to misdirect money. Everything they did find is listed in [docs/DESIGN.md](docs/DESIGN.md) with what was done about it, including one fix that the next review showed would not have worked on a real network. That is not an audit.
- **The seller is trusted to record the right terms.** A buyer can verify that an address matches the terms they were given and that the invoice is recorded, but the contract cannot know what was agreed.
- **Maker and checker together are trusted for parked money.** The transaction hash a proposal cites is a reference for the checker, not something the contract can verify.
- **Parked money can only go to an invoice.** The contract does not know who sent it, so it cannot send it back.
- **The issuer keeps its powers.** A clawback is detected and booked, not prevented. An issuer that freezes the lockbox or an invoice address stops that money moving. An asset that requires the issuer to approve every holder would need each invoice address approved, which makes it a poor fit.
- **A clawback is booked by the next call that succeeds.** The contract sees its balance only when called, and a failed call leaves no trace. Until some call succeeds, a stray transfer of the same size would cancel the clawback out and neither would be recorded. Anyone can make that call at any time with `park`, and `status` shows the gap without it.
- **A transaction can be overtaken.** A contract call lists the storage it will touch when it is simulated, and receipt numbers are part of that. If another payment lands first, a call simulated earlier fails with no effect and has to be simulated again; the scripts and the playground do this up to three times, and the invoice page re-reads the invoice and leaves the button to be pressed again. Someone sending dust payments on purpose can delay other calls this way for as long as they keep paying fees. They cannot redirect or misbook anything.
- **A wrong token sent to the lockbox itself**, rather than to an invoice address, is stuck.
- **A refund to a pooled customer needs a token that accepts a muxed recipient.** Stellar's asset contract does. A custom token whose `transfer` takes only a plain address would fail that refund.
- **No upgrade path, by design.** A bug means deploying a new lockbox. The treasury cannot be changed either.
- **Storage costs rent.** Each call tops up what it touches to 30 days. Entries left longer are archived, not deleted, and the next transaction that needs them restores them, at a cost to whoever sends it.
- **One token per lockbox.** Amounts are in the token's smallest unit.
- **An invoice here is a number, an amount and a refund recipient.** The invoice page shows those and can carry a one-line note in its link, which is not on chain and not checked. There are no line items, tax fields or due dates.
- **Not built:** wallets other than Varial, something that forwards and collects by itself when a payment lands (anyone can do both, and the invoice page has a button), a way to get a pay-in account's reserve back, accounting-system exports, a mainnet deployment.

## Layout

```
contracts/tieout        the lockbox (src/lib.rs, src/types.rs) and its tests (src/test/)
contracts/collector     the contract deployed at each invoice address
contracts/gateway       routes for pay-in accounts: ordinary accounts that pass money on to one address
contracts/lookalike     not part of TieOut: an attack on a payer's checks, kept so the playground can run it
contracts/pooled_payer  a demo wallet that pays for many customers from one balance
wasm/                   the built contracts that the scripts deploy
app/                    fresh.mjs (the story), verify.mjs (demo), playground.mjs, invoice.mjs, address.mjs and journal.mjs (offline maths)
test/                   offline checks
evidence/               the recorded testnet run: testnet.json, journal.csv
docs/                   index.html (status page and playground), pay.html (one invoice, payable from a wallet or by an ordinary payment), playground.js, invoice.js, payin.js, DESIGN.md
```

[AGENTS.md](AGENTS.md) has exact commands and expected output for anyone, or any agent, verifying this repository.

## Building from source

`npm run build` needs Rust with the `wasm32v1-none` target and Stellar CLI 30. The build is reproducible: CI rebuilds the contracts on Linux and fails unless the result is byte-identical to the files in `wasm/`, which were built on Windows with rustc 1.100.1, and `npm test` checks that those files hash to the code deployed on testnet. A different compiler version may produce different bytes.

## How this was built

By one person during the hackathon window, with Claude Code as a coding assistant. Licensed under [MIT](LICENSE).
