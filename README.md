# TieOut

**Invoices that match their own payments.** A contract on Stellar takes in what a seller's customers pay, and knows by itself which invoice each payment was for.

**Try it in your browser:** [a tour on testnet](https://automationbot24x7.github.io/tieout/), or [the seller's desk](https://automationbot24x7.github.io/tieout/desk.html). There is nothing to install, and no wallet is needed. [A two-minute film](https://youtu.be/accwpJCLbIE) shows the same pages at work.

A business that is paid in stablecoins gets transfers that do not say what they are for. The memo is missing, the amount is a little short or a little over, a refund goes to an address the customer does not control. Somebody matches payments to invoices by hand, or a server does, and whoever does it can get it wrong, be out of reach, or send the money somewhere else.

In TieOut **every invoice has an address of its own**, worked out from the invoice's terms before anything exists there. The buyer sends money to it as to any other address: no memo, no reference, nothing to install. Where the money arrived says which invoice it paid, so the contract books it without being told. Part payments add up. What is too much is owed back to that customer and to nobody else. The rest can only go to the seller.

![An invoice's page: the invoice is open, a wallet pays its address with one transfer, anyone collects, and it shows as paid](docs/img/pay-invoice.gif)

*An invoice on testnet, from open to paid. The payment is a plain transfer: the wallet that sends it calls no contract of ours, and collecting it needs no permission.*

Built for Stellar Hacks: Full Orbit, December 2026. It runs on Stellar's testnet with test money and has not been audited.

## How to run it

You need Node 22.12 or newer, and no wallet, no keys and no Rust. No environment variable has to be set.

```
npm install
npm run serve
```

Open http://127.0.0.1:4173/desk.html and press **Open one with test wallets**. Some fifteen seconds later you are a seller with a contract of your own on testnet, called a lockbox. Type an amount and record an invoice, press its number to see the page your customer would get, and pay it there with one transfer. Then pay too much, or pay as an exchange would, and see what becomes of it. Every step is a real testnet transaction, signed in your browser by wallets made for the purpose. (Your own wallet works too, if it is Varial, the browser extension that was called Freighter until October 2026.)

The same pages are live at https://automationbot24x7.github.io/tieout/desk.html. GitHub serves the [docs](docs) folder as it is, and there is no other server. An invoice recorded there has a link that opens on any computer or phone.

To check instead of trying: `npm run demo` compares the lockbox recorded on testnet with its record, live and read-only, in about ten seconds.

![The seller's desk: what has arrived, what is booked, and the invoices behind it](docs/img/desk.jpg)

## What it does

**For the seller, a desk** ([desk.html](docs/desk.html)): a static page with no server behind it.

- Paste the list of invoices your accounting program exports, or rows from a spreadsheet, and sign once for up to twenty. Each gets a link to send. Paid ones and drafts are left out, and a customer's address is asked for once: from then on the name will do.
- See what has arrived, what is booked and what is owed back, and book it with one button. Anybody else could press it too: that needs no permission.
- Give a credit note, cancel, refund, and send a wrong currency to the only place it can go.
- Money that nothing explains is set aside until two people agree which invoice it paid, with the transfer it came by beside the proposal.
- Take each month back to your books: a statement like a bank's, with every payment under your own invoice number, and the journal as balanced debit and credit lines, checked against the hash the contract keeps.
- Open it again a year later on another computer. Every invoice, receipt and journal entry is read from the contract.

**For the buyer, the invoice's own page** ([pay.html](docs/pay.html)): it shows the address only after it has checked that the invoice, the code behind it and that code's whole history are what they should be. A browser wallet pays with one transfer. An exchange, which cannot send to a contract, pays an ordinary account that nobody can sign for and that can pass money on to this invoice only. What was too much the buyer takes back on the same page, without asking the seller.

**For other programs**, the modules behind both pages, [without any page code in them](docs/HOW-IT-WORKS.md#from-your-own-code).

## How it works

![A buyer's wallet sends a plain token transfer to the invoice's address, where nothing is deployed yet. An exchange sends an ordinary payment to a pay-in account that nobody can sign for, and anyone can pass it on to the invoice's address. From there anyone can collect it into the lockbox, whose books always equal its balance. What was owed goes to the seller's treasury, fixed when the lockbox was made. What was too much goes back to the customer the address was made for.](docs/img/how-it-works.svg)

A contract's address on Stellar is a hash, known before the contract is there, and Stellar's asset contracts hold a balance for an address whether or not anything is. So the lockbox gives each invoice the address at which it *would* deploy a small contract if it were told the invoice's number, amount and customer, and the buyer can pay first. Whoever collects has the lockbox deploy that contract, which can do one thing: hand its balance to the lockbox. The lockbox books what its own balance grew by. There is no admin key and no upgrade. [The whole story, call by call](docs/HOW-IT-WORKS.md).

## What is new about it

A contract on Stellar is not called when somebody sends it a token, and it cannot read the event that carries a memo or a customer's number. So where invoices share an address and differ in a number, somebody off chain has to read the number and say what was paid. TieOut makes the address itself the reference, and three things follow:

- **Nobody's word stands between a payment and its invoice.** The seller's computer can be off, lost or dishonest, and the invoice is still paid.
- **An ordinary payment can reach a contract**, though it cannot name a contract's address. It is what an exchange sends. The [gateway](contracts/gateway/src/lib.rs) behind the pay-in accounts is separate from the lockbox, and gives any contract on Stellar an address that takes such payments, with no one holding a key.
- **A buyer can check an address before paying it**, down to whether the contract behind it was ever anything else.

Addresses worked out before deployment are an old idea on other chains. [Who else does what, and what they do better](docs/COMPARED.md).

## Check it yourself

| Claim | Command |
|---|---|
| A plain transfer to an address with nothing there pays the right invoice, booked by a stranger. So does one ordinary payment, the kind an exchange sends, through an account nobody can sign for | `npm run playground` |
| The lockbox on testnet runs this code, its books equal its balance, and its journal gives the hash it certified | `npm run demo` |
| A seller's whole month works from the desk's own code, from an exported list of invoices to the statement: part payments, refunds, credit notes, a clawback, two people releasing money, a close. A computer that never saw the lockbox then shows the same | `npm run seller` |
| Look-alikes that pass every check but one are turned down by that one. The script then ignores it, and the thief gets the money | `npm run attacks`, which prints a link to each, to see what the invoice's page says of it |
| Six calls signed at one moment all go through, while a stranger sends dust to stop them | `npm run attacks` |
| The real network would take this code, a plain transfer of real USDC would reach an invoice's address there, and this is what it would cost. Nothing is sent | `npm run mainnet` |
| The books equal the token balance after any sequence of calls, and the seller's key takes nothing out of a lockbox | `npm run test:contracts`, 113 tests, with 1,000 random sequences against a second model |
| Neither page asks for a payment twice or hands a wallet more to sign than it was asked for, with servers that lag, fail or lie | `npm test`, 233 offline checks, most of them on a network in memory |
| The tests notice when a contract is wrong | `npm run mutants` breaks the contracts in 536 places, one at a time |
| The files in `wasm/` are what this source builds to | CI rebuilds them and compares byte for byte; `npm run build` |

[Every claim with its test, and every command with how long it takes](docs/CHECKS.md).

<!-- testnet:start -->
Recorded on Stellar testnet on 2026-12-23: 44 transactions, 26 refused attempts, 39 checks, against the lockbox [`CA4JU5BMJYMNCQBB2CCNDPQ6HQARDKYDZTCGBAR56AYBNR47ORMVA7H4`](https://stellar.expert/explorer/testnet/contract/CA4JU5BMJYMNCQBB2CCNDPQ6HQARDKYDZTCGBAR56AYBNR47ORMVA7H4). [What happened, with links and costs](docs/TESTNET.md).
<!-- testnet:end -->

## Who it is for, and what it costs

A seller whose customers pay in dollars on chain, from a wallet or from an exchange: an agency, an exporter, a software company with clients abroad. They need no server and no developer, and their customers need to know nothing about TieOut.

What such a seller can use today, as each says of itself (read on 26 December 2026):

| Way to be paid | What it means for the seller |
|---|---|
| A payment company | [Stripe](https://docs.stripe.com/payments/stablecoin-payments) takes stablecoins for businesses in the United States, up to $10,000 a payment and not on Stellar; the EU, Hong Kong, Mexico and Switzerland are in a private preview. [BitPay](https://bitpay.com/pricing) keeps 2% and 25 cents of a payment, up to $500,000 a month: $100.25 of a $5,000 invoice |
| One address and a memo | It works until a customer forgets the memo. [KuCoin](https://www.kucoin.com/support/36759439303449) asks 40 USDT to recover such a deposit, and does not guarantee that it can |
| TieOut | **1.8 US cents an invoice, whatever its amount**, to record and collect it at the real network's rates of that day, and 24 cents more if it is to be paid from an exchange. Keeping the contract's code there takes about $2 a month, once for everybody who uses it. `npm run mainnet` works all of this out again, at the rates of the moment |

A payment company does more for its fee: it turns the money into the seller's own currency, and there is somebody to call. [The longer comparison](docs/COMPARED.md#what-a-seller-can-use-today).

Businesses paid each other [$137 to $153 billion in stablecoins](https://www.allium.so/reports/state-of-stablecoins-and-payments-september-2026) between January and August 2026, more than any other kind of stablecoin payment, and of the part that can be placed on a map, 43% crossed a border. Knowing what a payment was for is an old trouble: [60% of receivables teams](https://www.cpapracticeadvisor.com/2025/10/07/report-shows-c-suite-distance-can-hinder-strategic-value-in-b2b-payments/170405/) named late or missing remittance details as their biggest, in a 2025 report made with a payments company.

It is early. Of 148 firms the Cleveland Fed asked in its part of the United States in September 2025, [one used stablecoins](https://www.clevelandfed.org/publications/economic-commentary/ec-202622-will-us-firms-adopt-stablecoins). Sellers in Europe are further along: of 100 treasurers and finance heads asked by the payments company Neo, [27% take them from customers already](https://itbrief.co.uk/story/smes-back-stablecoins-for-b2b-collections-survey-finds). The obstacle they named most often was operational complexity.

TieOut saves the hours spent matching, and the trust in whoever does it. It does not replace the invoicing system: it reads the list of invoices that one exports, and gives back a statement for it to import, as from a bank, in which each payment carries its invoice's number.

## What it does not do

- **It is not audited**, has only ever held test money, and has never run on the real network. It has only been asked there.
- **No real exchange has paid it.** Pay-in accounts were paid on testnet with the operation an exchange uses. Each keeps 2 XLM for good (1.5 if the invoice is in XLM), and works for 90 days; what is still in it after that is stuck.
- **No accounting program has taken part.** The lists it reads and the statement it writes have the columns that guides to such programs describe. A real export can hold a surprise; the desk refuses what it cannot read for certain, and says which row.
- **It does not know what was agreed.** The page proves that an address belongs to a recorded invoice of an honest lockbox. That the lockbox is your seller's, only the seller can tell you.
- **A stolen seller's key** takes nothing out of the lockbox, but can still record, cancel and credit invoices.
- **The issuer of a currency keeps its powers.** A clawback is booked and stops money leaving until somebody makes it good. It is not prevented.
- **A mistake in the contract is fixed by moving to a new lockbox.** There is no upgrade, on purpose.

[All limits](docs/LIMITS.md), with what each one means in practice.

## Find your way around

| Where | What |
|---|---|
| [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) | Every call, what a buyer can check, pay-in accounts, using it from code |
| [docs/DESIGN.md](docs/DESIGN.md) | Why it is built this way, what was tried and left, and how the tests themselves were tested |
| [docs/REVIEWS.md](docs/REVIEWS.md) | What ten reviews and the testing found, the serious faults first, and what was done about each |
| [AGENTS.md](AGENTS.md) | Each command with its expected output, for anyone or any agent verifying this |
| [contracts/](contracts) | The [lockbox](contracts/tieout/src/lib.rs), the [collector](contracts/collector/src/lib.rs) and the [gateway](contracts/gateway/src/lib.rs), and two helpers for the tests |
| [docs/](docs) | The pages, and the modules they run |
| [app/](app), [test/](test) | The `npm run` commands and the offline checks |
| [evidence/](evidence) | The recorded run: every transaction, every refusal, the journal |

`npm run build` needs Rust with the `wasm32v1-none` target and Stellar CLI 30; `npm run test:contracts` and `npm run mutants` need Rust only.

Made by one person during the hackathon, with Claude Code and Codex as coding assistants. The visual design is Codex's. The film's narrator (ElevenLabs) and its music (Stable Audio) are computer-generated. [MIT](LICENSE).
