# TieOut

Invoices that match their own payments. TieOut is a receivables lockbox on Stellar where every invoice has its own contract address. A buyer pays that address with a plain token transfer, with no memo and no call to the lockbox. Anyone at all can then ask the lockbox to collect it, and the lockbox itself ties the money to the invoice. No indexer, bookkeeper or other off-chain party has to say which payment was for what, and none of them can send the money anywhere else.

Built for Stellar Hacks: Full Orbit (December 2026). It runs on testnet with test money and has not been audited.

```mermaid
flowchart LR
  B[Buyer] -- "plain token transfer" --> A["Invoice address<br>nothing deployed there"]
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

Needs Node 22.12 or newer. No keys, no wallet, no Rust. `demo` reads the lockbox that is live on testnet and checks it against the record in `evidence/`: the books equal the token balance, the journal hashes to the value the contract stored, and every invoice address is the one its terms imply. It takes about twenty seconds and changes nothing.

To use a lockbox of your own rather than read about one:

```
npm run serve
```

and open http://127.0.0.1:4173. The page creates four throwaway testnet accounts, deploys a lockbox for you, and walks through an invoice, a payment to its address, a collection by a stranger, an overpayment the seller cannot keep, a mis-sent payment and a sweep. Every step is a real testnet transaction signed in your browser, with the books drawn against the balance after each one. `npm run playground` runs the same steps from Node with assertions.

![The playground: the lockbox's balance drawn against its books, with the invoice just paid](docs/img/playground.jpg)

Every invoice also has a page of its own, [docs/pay.html](docs/pay.html), which is what a seller would send a buyer. It reads the invoice from the lockbox, works the address out again from the terms, compares the lockbox's code with the published files, and only then offers to pay: from the Varial browser wallet (called Freighter until October 2026) or from a throwaway test wallet made in the tab. The playground links to it for each invoice you create, and the recorded invoices link to it from the status page. `npm run invoice` prints the same checks in a terminal.

| Command | What it does | Needs |
|---|---|---|
| `npm run demo` | Checks the live lockbox against the recorded run. Read-only. | network |
| `npm test` | 27 offline checks of the address derivation, the journal hash, the bundled record and the pages' own code. | nothing |
| `npm run invoice` | One invoice as its buyer would check it before paying: terms, address, code hashes. Read-only. `-- 5` for another invoice, `-- <lockbox> <number>` for any lockbox. | network |
| `npm run playground` | Deploys a new lockbox holding test XLM and runs the page's steps against it, then pays a second invoice the way its own page does, from a wallet with no role. With assertions. About two minutes. Add `-- --batch` to also collect ten invoices in one transaction. | network |
| `npm run fresh` | Runs the whole story from nothing on testnet: new throwaway accounts, new contracts, 28 transactions and 18 attempts that must be refused. Takes five to fifteen minutes and rewrites `evidence/`, the status page and the testnet section below. | network |
| `npm run extend` | Pays to keep the recorded lockbox's storage alive. Anyone can. | network |
| `npm run test:contracts` | 57 contract tests, including 1,000 random call sequences against an independent model. | Rust |
| `npm run build` | Rebuilds the contracts into `wasm/`. | Rust, Stellar CLI |

If testnet has been wiped since the record was made, `demo` says so and points to `fresh`, which does not depend on anything that existed before. The playground uploads the contract code itself if it is no longer on the network.

## The problem

A business that invoices in stablecoins receives payments it cannot match. Transfers arrive with no reference. Memos are dropped or mistyped. Amounts come in short or over. Refunds go back to a shared address rather than to the customer. Someone reconciles by hand, and whoever does that can also send money to the wrong place.

On Stellar there is a specific reason this is hard to fix in a contract: a contract is not called when a token is transferred to it, and it cannot read events. So it cannot see the memo or the muxed ID of a transfer that pays it. The first thing done for this project was to confirm that on testnet: a transfer to a lockbox's muxed `W` address put the ID in the token's event and nothing reached the contract ([evidence/protocol-checks-2026-12-21.json](evidence/protocol-checks-2026-12-21.json)).

That leaves two ways to know which invoice a plain transfer paid: trust something off-chain that reads events and reports, or make the destination itself identify the invoice. TieOut does the second.

## Who it is for

A seller whose customers pay from wallets they control: a browser wallet, a multisig treasury, or another contract such as a payroll or escrow contract. The payer needs nothing from TieOut, only the ability to send a token to an address. The seller needs no server: no event reader to keep running, no database of which payment was which, and no key online that could send money somewhere else. What it does not serve yet is a customer who can only withdraw from an exchange; the first limit below says why.

## How it works

1. **The seller records an invoice**: a number, an amount, and the customer who gets any refund. The customer can be a pooled wallet plus that wallet's own customer number. The contract returns the invoice's address.
2. **The address is a contract that does not exist yet.** It is the address the lockbox would deploy to with the salt `sha256(invoice number, amount, customer number, customer address)`. Change any term and the address changes. Anyone can recompute it offline ([app/address.mjs](app/address.mjs)), so a buyer can check an address before paying.
3. **The buyer pays either way.** With a pay link, the buyer signs one call and the lockbox pulls the money. Or the buyer sends a plain token transfer to the invoice's address, from any wallet that can send to a contract address. Stellar's asset contract holds a balance for an address that has nothing deployed at it. The sender needs to know nothing about TieOut.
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
3. The only contract it can deploy at an invoice address is the published collector: the hash in `config()` is the sha256 of [wasm/collector.wasm](wasm/collector.wasm).
4. The token is one of Stellar's built-in asset contracts and not code somebody wrote. A lockbox can be deployed for any token contract, and a hostile one could do anything when asked to transfer, so the page refuses to pay with one. It shows the asset's issuer, because anyone can issue an asset with a familiar code.

When the page prepares the payment it also refuses any transaction whose simulation asks the wallet to authorise more than `transfer(wallet, invoice address, amount)` on that token.

Two things no program can check, and the page says so: that this lockbox belongs to the seller the buyer means to pay, since anyone can deploy the same code with a treasury of their own; and that the recorded amount and refund recipient are what was agreed. `npm run demo` makes the first three comparisons for every invoice of the recorded lockbox.

## Live on testnet

<!-- testnet:start -->
Recorded 2026-12-21: 28 transactions, 18 refused attempts, 25 checks. The full list with links is in [evidence/testnet.json](evidence/testnet.json) and on the [status page](docs/index.html).

| What | Where |
|---|---|
| Lockbox | [`CBV6TEGJR6KR2Z2KHSS67ZBC2FXRZUZVH55IUXKRKWV36SAEJZZKAZWR`](https://stellar.expert/explorer/testnet/contract/CBV6TEGJR6KR2Z2KHSS67ZBC2FXRZUZVH55IUXKRKWV36SAEJZZKAZWR) |
| Test dollar (TUSD) | [`CCRYYHH3KG6MPOILHDWXBS4VNY3NEYHIJFLRYG5PWJOK2MPA65ILYPCG`](https://stellar.expert/explorer/testnet/contract/CCRYYHH3KG6MPOILHDWXBS4VNY3NEYHIJFLRYG5PWJOK2MPA65ILYPCG) |
| Pooled payer (demo wallet) | [`CDKEW66BNZGHVDNFH3E4SAARS3ZCUNRGMJCVQHYT7PQ63JFFA4I3M35Y`](https://stellar.expert/explorer/testnet/contract/CDKEW66BNZGHVDNFH3E4SAARS3ZCUNRGMJCVQHYT7PQ63JFFA4I3M35Y) |
| Lockbox code, sha256 of `wasm/tieout.wasm` | `ba27ca032e7baa303cb1181f3c37a4f225e9b294d9f5cd48345a785388b3cc73` |
| Collector code, sha256 of `wasm/collector.wasm` | `1c75ba99bb0fd169703308ad775301433460b0169b22ef9c8ad30ae27341e2d4` |
| Storage paid until | ledger 7923555, about 90 days after the run |

The transactions that carry the main claims:

- [A plain transfer of 500 TUSD to an invoice address with nothing deployed there](https://stellar.expert/explorer/testnet/tx/24189c117797129d86669bef7e5f0841e5bc67b7a65136325463f5ea5f1c9208), then [a stranger collects it](https://stellar.expert/explorer/testnet/tx/1185a94cb1637af2e3b0df5e0490467d21f64485ae8666e4736b65b0b72a5bfa) into the right invoice with no signature from seller or buyer.
- [A second part payment to the same address](https://stellar.expert/explorer/testnet/tx/0fdbf66aa99b8792df984f8c52a84da64cc9fac3fb1462182a82aa0de7705716) is collected through the collector already there.
- [The wrong currency sent to an invoice address](https://stellar.expert/explorer/testnet/tx/b13335dcc35279771558cb327c796fee7e311592af1e891353b764feaf8251d6) goes back to that invoice's customer, not to the seller.
- [Money sent to an address for an invoice the seller never recorded](https://stellar.expert/explorer/testnet/tx/58c054cd5311d99b63ed509fbd730c8ea36c899d4bdcbf281ea43f28c1c8a02c) goes back to the customer that address was derived for. Anyone can send it; nobody can redirect it.
- [A pooled contract overpays for one of its customers](https://stellar.expert/explorer/testnet/tx/a6e6f436e0930382777295cca7e80b605595e4384c210bcd91becc1370ebaeca), and [the refund](https://stellar.expert/explorer/testnet/tx/2ff3c3a4e63c1bf0237909791a08263f9c18958c79209e11a48e9eafea43f679) lands at the pool's address carrying that customer's 64-bit number.
- [Money sent to the lockbox itself](https://stellar.expert/explorer/testnet/tx/db9fbae1aaf28a1357ecbefb50a8b30320bbe0cf521b469c94c75b919f4cb0dd) is parked until [the maker proposes](https://stellar.expert/explorer/testnet/tx/6a2fe82d6512a33507a85241378fea7a8fc835737fb6744abf2fb8014f74ad96) and [a different key approves](https://stellar.expert/explorer/testnet/tx/755c88b7732842b4c033bebbd5644a4551899a582feb859e6d3459854128af9a).
- [The issuer claws money back](https://stellar.expert/explorer/testnet/tx/cf2f74d28c94a64702491b337bf7cb3616c884f0337e80203436a5d029b7364c); nothing can leave until [the shortfall is covered](https://stellar.expert/explorer/testnet/tx/f992d58056dfdaaf53b9b44e48312de47fbbb4fe8ce8ea3d6092d829f20315a5).
- [The seller closes the period](https://stellar.expert/explorer/testnet/tx/b299f1ff20b11ef2c89c4aff612db76a53d1099801e777eec9ec633075f9edf6) and the contract stores a snapshot with the journal hash `caab9e43e0b112c3ea4dde2ccb54d40157dcc99f465eb5a44aec07af08014639`.
- Refused on chain, with a failed transaction to show for it: [a stranger calls the collector directly to divert the money](https://stellar.expert/explorer/testnet/tx/50e56b8b3893a2c7fc4ca9c167337f66cc2c69c57160186c77410fc0157fd9ad); [maker approves the maker's own proposal](https://stellar.expert/explorer/testnet/tx/1997419e9e6e0d9de05f007c42f169131258524c76bbcf11cc5f0656573f7dfc).

### What it cost

Network fees actually charged in that run, in XLM. Most of each fee is rent for the storage the call creates or renews, at testnet's current rate.

| Call | Fee (XLM) |
|---|---|
| Record an invoice | 0.1198 |
| Pay by pay link | 0.2179 |
| Plain transfer to an invoice address (the token's fee, paid by the buyer) | 0.0822 |
| Collect, first time (deploys the collector) | 0.2035 |
| Collect again from the same address | 0.1393 |
| Pay from a pooled contract | 0.1379 |
| Refund a credit | 0.0594 |
| Send a wrong token back | 0.1471 |
| Send back money paid to an unrecorded invoice's address | 0.0654 |
| Propose a release | 0.0764 |
| Approve a release | 0.1917 |
| Sweep to the treasury | 0.0009 |
| Cover a shortfall | 0.0010 |
| Close a period | 0.1606 |

Extending storage lifetimes to 90 days cost a further 174.1347 XLM in this run. Contract code is stored once per hash, so a run pays for the code's lifetime only if no earlier run with the same code has: about 200 XLM the first time, a few XLM after that.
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
| On-chain cost per invoice, beyond the buyer's transfer | Two transactions: the seller records the invoice (0.12 test XLM in fees and rent in the recorded run), and someone collects, which the first time deploys a 1.4 KB contract (0.20) | None | Owner calls to create the invoice and to record the payment |

What they have that TieOut does not. Waypoint: nothing to deploy or call per invoice, automatic refunds of unknown and wrong-asset payments, reusable per-customer IDs, webhooks and a merchant SDK. Inlet: a hosted site, passkey accounts with sponsored fees, an atomic `pay` call, and an attested build. Waypoint needs no transaction per invoice at all besides the buyer's transfer. TieOut needs two, one from the seller to record the invoice and one from anybody to collect, and it is the most expensive of the three on chain; the buyer's part is over once the transfer lands.

What TieOut has that they do not: no party's say-so stands between a payment and its invoice. A seller's backend can be down, wrong or dishonest and the invoice is still paid, by the address the buyer checked before paying.

## Limits

- **Not every payer can pay an invoice address today.** It is a contract address, and a transfer to one has to go through the asset's contract; a classic payment operation cannot name it. Wallets that hold the buyer's own keys can do this: Varial (formerly Freighter) has sent to contract addresses from its own Send screen since version 5.23.1, and the invoice page asks it to sign that one transfer. Most exchanges and banks withdraw only to account addresses, with or without a memo, and cannot. So today this suits buyers paying from their own wallet, a multisig treasury or another contract, and it does not yet solve the exchange-withdrawal case. The same holds for any design that receives into a contract: CAP-84 says a muxed contract destination "can only originate from an invocation of the Stellar Asset Contract". There is also no standard pay link for a contract destination; SEP-7 does not cover it.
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
- **Not built:** wallets other than Varial, a relayer for exchange withdrawals, accounting-system exports, a mainnet deployment.

## Layout

```
contracts/tieout        the lockbox (src/lib.rs, src/types.rs) and its tests (src/test/)
contracts/collector     the contract deployed at each invoice address
contracts/pooled_payer  a demo wallet that pays for many customers from one balance
wasm/                   the built contracts that the scripts deploy
app/                    fresh.mjs (the story), verify.mjs (demo), playground.mjs, invoice.mjs, address.mjs and journal.mjs (offline maths)
test/                   offline checks
evidence/               the recorded testnet run: testnet.json, journal.csv
docs/                   index.html (status page and playground), pay.html (one invoice, payable from a wallet), playground.js, invoice.js, DESIGN.md
```

[AGENTS.md](AGENTS.md) has exact commands and expected output for anyone, or any agent, verifying this repository.

## Building from source

`npm run build` needs Rust with the `wasm32v1-none` target and Stellar CLI 30. The build is reproducible: CI rebuilds the contracts on Linux and fails unless the result is byte-identical to the files in `wasm/`, which were built on Windows with rustc 1.100.1, and `npm test` checks that those files hash to the code deployed on testnet. A different compiler version may produce different bytes.

## How this was built

By one person during the hackathon window, with Claude Code as a coding assistant. Licensed under [MIT](LICENSE).
