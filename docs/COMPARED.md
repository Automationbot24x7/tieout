# What already exists, and what is different here

- [What a seller can use today](#what-a-seller-can-use-today)
- [Others who have worked on the idea](#others-who-have-worked-on-the-idea)
- [Against a muxed address per invoice](#against-a-muxed-address-per-invoice)

## What a seller can use today

Read on the companies' own pages on 26 December 2026.

| Way to be paid | Who can have it, and for what | How a payment finds its invoice | What it costs |
|---|---|---|---|
| **[Stripe](https://docs.stripe.com/payments/stablecoin-payments)** | Businesses in the United States; the EU, Hong Kong, Mexico and Switzerland in a private preview. Up to $10,000 a payment. USDC on Tempo, Ethereum, Solana, Polygon and Base, not on Stellar | Stripe matches it. The money arrives in the seller's Stripe balance, in local currency | See its price list |
| **[BitPay](https://bitpay.com/pricing)** | Businesses it accepts | BitPay matches it | 2% and 25 cents of each payment up to $500,000 a month, 1% and 25 cents from $1,000,000. For an invoice of $5,000 that is $100.25 |
| **One address and a memo**, which is how services on Stellar take deposits | Anybody. [Bridge](https://apidocs.bridge.xyz/get-started/guides/move-money/supported-blockchains): "For Stellar deposits, a memo is a required field." It has muxed addresses as well, which need no memo | By a memo that the payer has to copy. If it is missing or wrong, somebody has to look for the money. [KuCoin](https://www.kucoin.com/support/36759439303449) asks 40 USDT for that, 80 if the money cannot be sent back, and guarantees nothing. [Bitwage](https://support.bitwage.com/why-do-i-need-a-memo-for-usdc-stellar) warns that it can be lost | Next to nothing, until a memo is missing |
| **An ordinary account for every invoice** | Anybody who can keep the keys | By the address. Every kind of payer can pay it | A key to keep for each, some software to watch and empty them, and 1.5 XLM in each, which comes back when it is closed |
| **TieOut** | Anybody. On testnet only, so far | By the address, booked by a contract | 1.8 US cents an invoice, whatever its amount |

**What TieOut costs, in full.** At the rates of the real network on 26 December 2026, with an XLM at $0.116: recording an invoice $0.0074, collecting it $0.0111, and its buyer's own transfer $0.0044. A pay-in account, for a buyer who pays from an exchange, $0.24, nearly all of which is 2 XLM that stay in it for good. Keeping the contracts' code on the network $0.064 a day, once for everybody who uses it, and putting it there in the first place $7.66 with the first 120 days. Rent on Stellar rises with what the whole network stores. If that were as much as the network is meant to hold, an invoice would come to 18 cents. `npm run mainnet` asks the network for its rates and works all of it out again.

**What the companies have that TieOut does not.** They turn what comes in into the seller's own currency and pay it out to a bank. They take many coins on many networks. They answer the phone, they have licences, and they have done this with real money for years. If one of them takes your business and its price does not matter to you, use it.

**What TieOut has that they do not.** It keeps no part of a payment. Nobody has to accept the seller first, and nobody can hold the seller's money back, close the account or go out of business with the money inside: what was paid goes to the seller's own treasury, and anyone can send it there. It has no limit on an amount. And the buyer can check where the money will go before sending it.

## Others who have worked on the idea

- **One address per payment** is how exchanges have always taken deposits, with a key behind every address. Working an address out before anything is deployed there is a known pattern on EVM chains, with `CREATE2`. [Stablevoy](https://dev.to/stablevoy/one-deposit-address-per-invoice-with-create2-1i6p) wrote in November 2026 how its product does it for invoices on Base and Arbitrum: a random number for the invoice, the merchant's address and the fee make the address, and anyone may trigger the sweep to the merchant. By that article the amount and the customer are not part of the address, and it does not say what becomes of a payment that is short or over.
- **[Mavalt](https://devpost.com/software/mavalt)** takes plain transfers to muxed addresses and has an off-chain keeper attest which invoice each one paid. Its own write-up says that payment by transfer cannot be trustless.
- **Muxed contract addresses.** Since Protocol 30 (CAP-84) a contract can be paid at a `W` address that carries a 64-bit number. Two other entries in this hackathon give each invoice one, and both are good work: [Waypoint](https://github.com/0xChintan/waypoint-stellar) and [Inlet](https://github.com/nurettebayosa/inlet).

What I did not find on Stellar, searching in December 2026, is a project that gives each invoice the address of a contract that is not there yet, or one that lets an exchange's ordinary payment reach a contract without anybody holding a key.

## Against a muxed address per invoice

All three designs let a buyer pay with one plain transfer and no memo. They differ in who decides which invoice that transfer paid. CAP-84 says the number in a `W` address serves "only to convey off-chain routing information in the event payload", and a contract cannot read events. So with a muxed address something off chain has to read the token's event and act on it. With an address of its own for each invoice, the destination is the reference, and the contract can read its own balance.

The two right-hand columns are my reading of their source: Waypoint at commit `38ee1db`, Inlet at `64a27aa`, both on 21 December 2026. On 24 December Waypoint had not changed, and Inlet only in its documents. Corrections are welcome.

| | TieOut | Waypoint | Inlet |
|---|---|---|---|
| Who decides which invoice a plain transfer paid | The contract, from the address the money arrived at | The merchant's backend, reading token events. The vault contract holds no invoices | The owner's browser reads the event, then the owner calls `record_external` |
| What the contract checks at that point | The invoice's address held the money; it books what its own balance grew by | Nothing: matching is off chain | That the vault holds enough money not booked yet. It cannot check that the transfer carried this invoice's number, as its own comment says |
| Where "paid" is recorded | On chain | The merchant's database, plus a signed webhook | On chain, on the owner's word |
| What must keep running | Nothing. Anyone can collect, at any later time | The merchant's indexer | The owner's browser, while the event is still within the RPC server's week |
| Part payments and overpayments | On chain: part payments add up, and what is over is a credit, refundable only to the customer the address commits to | In the backend: part payments add up, and an overpayment goes back to the sender after a grace period | What is over stays unbooked; an underpayment is not recorded |
| Who can move money out | Anyone, and only to the fixed treasury. Refunds go only to the recorded recipient | Anyone, to the treasury, once the admin has set how much is to stay (`settle`). The operator to the treasury, and, within a daily cap, refunds and payouts to any destination. The admin can change the treasury | The owner, to any destination |
| Admin or upgrade keys | None | Admin can replace the operator and the treasury; code upgrades behind a timelock, with an opt-out | None |
| A payer who can only send an ordinary payment, such as an exchange withdrawal | Pays an ordinary account that has no signers and one route, to the invoice's address. Nobody reads a memo or holds a key. A little over 2 XLM an account, 2 of which stay in it, for up to about 180 days | Cannot pay: a `W` address has to be paid through the asset's contract | Cannot pay. Its README says exchanges still have to add withdrawals to `W` addresses |
| What it costs on chain for each invoice, besides the buyer's transfer | Two calls: the seller records it, up to twenty to a transaction, and anyone collects it, up to ten to a transaction, which deploys a 1.4 KB contract the first time. 1.8 US cents on the real network, as above; nearly all of it is rent for the records | Nothing | The owner's calls to create the invoice and to record the payment |

**What they have that TieOut does not.** Waypoint has nothing to deploy or call for each invoice, returns unknown and wrong-asset payments automatically, reuses a number for a returning customer, and comes with webhooks and an SDK for merchants. Inlet has a hosted site, passkey accounts with sponsored fees, and an attested build. TieOut needs the seller to record each invoice and somebody to collect it, and it is the most expensive of the three on chain. The buyer's part is over once the transfer lands.

**What TieOut has that they do not.** No party's say-so stands between a payment and its invoice. A seller's backend can be down, wrong or dishonest, and the invoice is still paid, by the address the buyer checked before paying. And it can be paid by a classic payment, which is all an exchange sends, without anyone matching it afterwards.
