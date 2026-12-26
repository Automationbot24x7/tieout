# Limits

What TieOut does not do, does at a price, or takes on trust. The most important ones first.

## Not proven yet

- **No audit.** AI reviewers who were given the files, and not my opinion of them, went over every part, some parts more than once. None found a way for a stranger to take money out of a lockbox. One found that a first version of credit notes would have let whoever steals the seller's key do it, before that version was deployed. Several found serious faults in what stands around the contract. All of them are closed. [REVIEWS.md](REVIEWS.md) lists what each found and what was done about it, including one fix that the next review showed would not have worked on a real network. That is not an audit.
- **Nothing ran on the real network.** Everything here ran on testnet, with test assets. `npm run mainnet` asks the real network, without sending anything, whether it would take the code, whether a transfer of real USDC would reach an invoice's address, and what that would cost. That is an answer from a server, not an experience.
- **No exchange took part.** Pay-in accounts were paid on testnet with classic payments from ordinary accounts, which is the operation an exchange withdrawal uses. An exchange that insists on a memo, refuses an address it has not seen before, or sends another asset than the one asked for is outside what was tested.
- **Varial was not clicked through.** Both pages load the browser wallet's own script (it was called Freighter until October 2026). The offline tests run both pages with a stand-in that answers in the documented shape and signs with a test key. The extension itself was not installed. The test wallets on the same pages were used for real, in a browser.
- **No accounting program was used.** The columns it looks for in a list of invoices come from guides on the web and from what I know of the exports of Xero, QuickBooks and Zoho, and those of its statement from guides to importing one. No file from any of them has been read, and no statement has been imported. Amounts have up to seven decimals here and usually two there: a payment of 10.0000001 is stated as that, and what a program makes of it is not known.
- **No seller was asked.** What a seller needs is taken from surveys, from guides to accounting programs, and from what the companies that serve them charge.

## Who has to be trusted, and with what

- **The seller, to record what was agreed.** A buyer can verify that an address belongs to the terms on the page. The contract cannot know whether those are the terms the two agreed on, and nobody but the seller can say that a lockbox is theirs: anyone can deploy the same code with a treasury of their own.
- **The seller's key, not to be stolen.** Whoever has it cannot take what is in the lockbox. They can record invoices that name themselves as the customer, so that what is overpaid on those, or arrives after they were cancelled, is owed to them; cancel or credit open invoices; and spend what the seller's own wallet holds.
- **Maker and checker together, for parked money.** The transaction that a proposal cites is there for the checker to look at. The contract cannot verify it. The desk looks it up and shows what it brought and from whom, which is as good as the server it asks.
- **A history server, for one check in five.** What code a lockbox was created with, and how a pay-in account was locked, is read from a public Horizon server. The page verifies the transactions it is given; that they succeeded, and that there were none before them, is the server's word. While no such server can be reached the page shows no address. Somebody who has the address already can still pay it.
- **The issuer of the currency.** A clawback is booked, not prevented. An issuer that freezes the lockbox or an invoice's address stops that money moving. Circle's USDC on the real network can be frozen; on 26 December 2026 it could not be clawed back. An asset whose issuer approves every holder one by one would need each invoice's address approved, which makes it a poor fit.

## Pay-in accounts

An invoice's address is a contract address, and a classic payment cannot name one. Wallets that hold the buyer's own keys can pay it directly; Varial has done so from its own Send screen since version 5.23.1. Everybody else needs a pay-in account, and that has limits of its own.

- 2 XLM stay in it for good (1.5 if the invoice is in XLM), on top of the fee for opening its route.
- It works for 90 days by default and about 180 at most. Money that is still in it then, because it came late or because nobody passed it on, is stuck in an account that nobody can sign for.
- It passes on one asset. Any other that is sent to it is stuck as well, and so is what arrives before its route is open.
- For XLM, the half XLM of margin over the reserve would not survive the network raising its base reserve above 0.75 XLM. After that nothing could be forwarded.
- **An older one can go out of sight.** The gateway remembers one account for each invoice, and anyone can replace it by opening a route of their own to the same invoice. That moves nobody's money. The desk and the invoice's page find every account that was opened in the last week, and keep those they have seen, and the seller's link carries the one the seller made. A browser that sees the invoice for the first time after a week, from a link without it, finds only the newest: money in an older one is not shown until somebody types that address in, which the page has a place for. So a payer should keep the address they paid.
- Somebody who watches for the transaction that makes an account can get another one that names the account into the ledger first. The account then fails its checks, and the seller makes another.
- A muxed address does not have even this way out: CAP-84 says that a muxed contract destination "can only originate from an invocation of the Stellar Asset Contract". There is no standard payment link for a contract destination either; SEP-7 does not cover it.

## What the contract cannot do

- **Send parked money back by itself.** It does not know who sent it. If the seller does, there is a way: record an invoice in the sender's name, have it released to that invoice, and give a credit note for it. The sender is then owed the amount, the seller's own wallet pays it, and the treasury receives what had been parked.
- **See a clawback before somebody calls it.** A contract learns its balance only when it is called, and a call that fails leaves no trace. Until some call succeeds, a stray transfer of the same size would cancel a clawback out, and neither would be recorded. Anyone can make that call at any time with `park`, and `status` shows the gap without it.
- **Give back more than the seller's wallet holds.** What a credit note gives back comes out of the seller's own wallet. If it is not there the call fails and nothing changes.
- **Hold more than one currency, or more than twenty proposals at a time.** A lockbox is opened for one token. Amounts are in its smallest unit.
- **Refund a pooled customer in a token that knows no muxed recipients.** Stellar's asset contracts do. A custom token whose `transfer` takes only a plain address would fail that refund.
- **Change.** No upgrade and no new treasury. A mistake in the contract, or a lost treasury, means opening another lockbox and moving to it.
- **Say what an invoice was for.** It has a number, an amount and a customer. The page can carry the seller's own number and a one-line note in its link, which are not on chain and not checked. There are no line items, tax fields or due dates: those stay in the program that wrote the invoice.

## Calls and storage

- **A call can still be overtaken.** Every call that the pages prepare leaves room for others to come first: for eight receipts if it writes one itself, and for eight entries in the journal. If more than that land before it does, it fails, has changed nothing, and the page says so and offers it again. Somebody who pays for enough transactions can delay others this way, and can neither redirect nor misbook anything. A call prepared by other software, without that room, fails as soon as one receipt comes first.
- **Storage costs rent, at a rate that moves.** Stellar charges by the size of what is stored, by the day, and by how much the whole network stores. In the recorded run of 23 December 2026 a day of the lockbox's code cost 0.98 XLM. Three days later it was 0.44, on testnet as on the real network. Every figure in these documents has its date for that reason.
- **What nobody uses is archived**, not deleted: the next transaction that needs it brings it back, at a cost to whoever sends it. Every call pays for what it writes to be kept for 30 days. The seller's own calls pay for the lockbox and its code to be kept for 120. The code is much the dearest thing to keep, and is stored once for all lockboxes. So whoever makes the first seller's call after some days pays for all of them, and a seller who is the only one always does; the desk asks first if a call comes to more than 5 XLM. If no seller made one for 120 days, the next caller would pay to bring the code back. The gateway's code is paid for by those who open pay-in accounts, 30 days ahead. [TESTNET.md](TESTNET.md#what-it-costs-to-keep) has the figures.
- **The desk reads every invoice each time it looks**, settled ones too, because money can still arrive for those. It reads two hundred ledger entries to a request, which suits hundreds of invoices. For tens of thousands it would have to look at the settled ones less often, which it does not.
- **Three things are known only for a week.** Which transaction a journal entry was made in, who sent money that nothing explains, and which pay-in accounts were opened for an invoice come from events, which the public servers drop after seven days. The desk keeps what it has read, in the browser it read it in. The invoices, the receipts and the journal, with amounts and times, can be read from the contract at any time.
- **Names, notes and the seller's own numbers stay in the browser they were typed in**, and so do the keys of test wallets, which hold test money and nothing else. Another browser learns them from the list the desk downloads, or from the one that was pasted in the first place.
- **`npm install` reports two advisories**, both on axios, which the Stellar SDK pins at 1.20.0. One needs an address of a server that is only a slash, the other an object prototype that some other code has polluted. Neither happens here, and the SDK's next version will decide which axios it brings.

## Not built

Wallets other than Varial, a way to get a pay-in account's reserve back, a direct connection to an accounting program (lists come in and statements go out as files), and a mainnet deployment.
