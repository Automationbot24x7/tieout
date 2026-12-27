# Design notes

Why TieOut is built the way it is, what was tried and dropped, and how it was tested. What it does, call by call, is in [HOW-IT-WORKS.md](HOW-IT-WORKS.md); what the reviews found, in [REVIEWS.md](REVIEWS.md).

- The contract: [one address per invoice](#one-address-per-invoice), [pay-in accounts](#pay-in-accounts), [the collector](#the-collector), [booking](#booking-by-balance-change), [two keys](#what-cannot-be-attributed-needs-two-keys), [credit notes](#credit-notes-are-paid-by-the-seller), [clawback](#clawback), [the journal](#the-journal), [calls prepared at the same moment](#calls-prepared-at-the-same-moment), [no upgrade](#no-upgrade-no-admin), [storage](#storage-lifetime)
- The pages: [the invoice's](#the-invoices-page), [proof of the code](#proof-that-a-lockbox-was-always-this-code), [the seller's desk](#the-sellers-desk)
- [Testing the tests](#testing-the-tests), [testing the pages](#testing-the-pages), and [what was left out](#left-out-on-purpose)

## The constraint everything follows from

A Soroban contract is not called when someone transfers a token to it, and it cannot read events. So it cannot see the memo or the number on a plain transfer. The first check made on testnet for this project shows where such a number ends up: a transfer to a lockbox's `W` address with the number 9007199254740993 put it in the token's event, and raised the lockbox's balance, which is all that the lockbox can see ([evidence](../evidence/protocol-checks-2026-12-21.json), first result).

That leaves two ways to tell which invoice a plain transfer paid:

1. Somebody off chain reads the event and tells the contract. The first version of this design did that, with two of three observers attesting each transfer. It was dropped: the observers end up holding exactly the power the contract was meant to remove, and [Mavalt](COMPARED.md#others-who-have-worked-on-the-idea) had already built that shape.
2. The destination itself identifies the invoice. This is what TieOut does.

## One address per invoice

A contract's address on Stellar is a hash of the network, the deployer and a salt. It is known before anything is deployed, and Stellar's asset contracts hold a balance for it. So the lockbox gives each invoice the address it would deploy to with a salt derived from the invoice's terms, and deploys nothing until money is there. An unpaid invoice costs nothing beyond its own record.

```
salt = sha256(invoice[8] || amount[16] || has_id[1] || customer_id[8] || XDR(customer address))
```

Why the salt holds more than the invoice's number:

- **The amount.** A seller cannot record another amount for a number already quoted to a buyer and keep the same address.
- **The customer.** Money sent to an invoice's address has no payer the contract can see, so who gets a refund has to be fixed in advance. In the address, the seller cannot change it after the buyer has paid, and a buyer can check it before paying.
- **`has_id`.** A customer number of zero and no customer number are different recipients.

**Terms nobody recorded.** The lockbox can work out an address for any terms, and the token will hold a balance at any of them. So a buyer who is given the wrong amount can send money to an address that no invoice owns. `rescue(invoice, amount, customer, token)` is the way out: it derives the address from the terms it is given and sends whatever is there to the customer named in them. Anyone may call it, and it cannot be aimed, because another customer is another address with nothing at it. It refuses only the lockbox's own token at a recorded invoice's address, which is a payment. The same call returns a wrong currency sent to a real invoice's address. A wrong currency sent to the lockbox itself names no customer, so `sweep_other(token)` sends it to the treasury, and whether to return it is up to the seller.

**Who can pay such an address.** A classic payment cannot name a contract, so a transfer has to go through the asset's contract. Any wallet that can submit that one call can pay an invoice, and needs no knowledge of TieOut to do it. Varial (called Freighter until October 2026) has done this from its own Send screen since version 5.23.1. Most exchanges withdraw only to account addresses, and cannot. A muxed contract address does not avoid this: CAP-84 says that a muxed contract destination "can only originate from an invocation of the Stellar Asset Contract".

## Pay-in accounts

For most of this project the exchange case was written down as a limit, on the reasoning that an account which forwards to invoices needs someone to hold its key and decide where each payment goes. That is true of one shared deposit account with memos. It is not true of one account per invoice, if the account can be left with no key at all and still have its money moved, to one fixed place, by a contract.

Stellar has the pieces. An account can give up its own key. A transaction's hash can be a signer, good for that one transaction. And the asset contract lets an account approve a spender, who can then move its balance with no further signature. So:

1. **Lock.** One classic transaction creates the account, adds a trustline if the token is not XLM, and sets the weight of its own key to zero and the hash of the transaction in step 2 as its only signer. The new key signs this for the account's own operations and is thrown away.
2. **Open.** That one transaction calls `open(account, token, to, expires)` on the gateway: the account approves the gateway as spender until `expires`, and the gateway writes the route. It refuses if the account has one already. Applying the transaction uses up its hash, so the account now has no signer at all. Another account pays the fee, by a transaction around this one.
3. **Forward.** `forward(account)` takes no destination. It moves everything above what the account must keep to the route's destination. Anyone may call it, any number of times.

The transaction in step 2 has to exist, and be hashed, before the account does, and the network cannot try out a call from an account that is not there. So the call is tried out for one that is (the payer for XLM, the asset's issuer otherwise), and that key is then replaced by the new account's everywhere in the result. The resources are padded, because if this one transaction fails the account can never be opened. An account's first sequence number depends on the ledger that creates it, so the transaction's is set to 2^62, with the precondition that it may follow any lower number.

**Why a payer can rely on it.** The account's signers, its route, the gateway's code and the time left can be read from the present. That is not enough. An account could approve a second spender with its own key first, and only then open a route and switch the key off. It would look the same, since approvals cannot be listed. So the fifth check reads history. The first transaction that ever involved the account must be exactly its creation and its locking, and the one transaction it could still authorise must be its own call of `open` for this route, authorising one approval, of the gateway, and nothing else.

What that transaction *authorised* is checked, and not only what it called, because the gateway's code is read today, and a contract can replace its own code: a look-alike could have approved a thief when `open` ran, and become the published gateway afterwards. For the same reason every field of the route it left is checked. A review found one that had been missed: a route that holds back an amount of minus one makes every `forward` ask for more than there is. `test/payin.test.mjs` runs 21 wrong creating transactions and 23 wrong opening ones past this check, and `npm run attacks` builds a rigged account and a look-alike gateway on testnet, shows that the check fails for both, and that the money sent to them is taken.

The history comes from a Horizon server. The page trusts it for which transaction was the first and that it succeeded, and verifies everything else on the bytes. A server that had dropped an account's earlier life could present its second as its first. So the answer is taken only from a server whose records reach back at least as far as an approval can live, some 180 days. (On a network younger than that they must reach to within its first 1,024 ledgers.) If the server cannot be asked, the check counts as not made, and the address is not shown.

**What the gateway stores.** The route, and a pointer from a destination to the newest account with a route to it, are in temporary storage with exactly the life of the approval. A first version kept them in persistent storage, and opening one route for 180 days cost 1.74 XLM at that day's rate. Temporary entries cost half as much, and nothing is lost when one disappears together with its approval. Anyone can pay to keep any stored entry alive, so `forward` also compares the ledger with `expires`. Only `open` pays for the gateway's own code, to 30 days, so that what anyone can call costs the same whenever they call it.

The pointer is a convenience, and anyone can overwrite it by opening a route of their own to the same invoice. So the pages also read a week of openings from the network's events, remember those they have seen, and check whatever they find.

**What was considered and left out.**

- *One shared account with memos* needs a key holder who reads memos.
- *Sponsoring the account's reserve*, so that nothing is locked in it. The sponsor can take that back, which would push the reserve onto the account while a payment sits in it, and stop that payment from being passed on in full.
- *A second prepared transaction that merges the account away when the route ends*, returning the reserve. A merge sends the whole balance to one place, the funder, so a payment that came late would go to the seller outside the books.
- *Renewing a route* would need further prepared transactions, each a signer that costs reserve. An invoice that is still unpaid when its route ends can be given a new account.

What this leaves is in [LIMITS.md](LIMITS.md#pay-in-accounts): whatever is still in the account when the route ends stays there. So the page asks for payment three days before that, and stops offering the address a day earlier still, also when it cannot read how things stand any more.

## The collector

The contract at an invoice's address is 1.4 KB and has one function: send this address's whole balance of a token to its owner, which only the owner may call. The owner is the lockbox. Its code is identified by a hash stored when the lockbox is deployed, and the lockbox deploys exactly that. Two alternatives were rejected:

- **Letting the seller pass the code at collection time**, or making the hash changeable, would let the seller swap in a collector that sends money elsewhere.
- **Pointing every address at one shared, replaceable implementation** would save a little rent and add an owner who could replace the code under every address at once.

The lockbox does not trust the collector's return value. It measures its own balance before and after.

## Booking by balance change

`pay`, `collect` and `cover` book the difference in the lockbox's own balance across the transfer, never the amount requested or reported, and `rescue` passes on that difference and nothing else. A token that keeps a part of each transfer is booked at what arrived.

Every call that changes anything starts by comparing the balance with the books. More than expected is parked, less than expected is a shortfall, each with a journal entry. This is why dust cannot block anything, and why the money rule holds after every call rather than only when nobody has interfered.

## What cannot be attributed needs two keys

Money sent to the lockbox's own address cannot be tied to an invoice by anything the contract can see. It is parked. Releasing it takes a proposal by the maker and approval by a different key.

- **A release is capped at what the invoice still owes.** One that created a credit would be refundable to the invoice's customer, which would let maker and checker pay parked money out to anybody by recording an invoice for them. A credit note opens no way around that: it is paid from the seller's own wallet.
- **Evidence is cited, not verified.** The proposal names a transaction and an index. The contract cannot check them; they are there so that the checker and an auditor can. The first amount approved against a transfer is taken as its size, and nothing beyond that can be released under it.
- **The checker approves terms, not a slot.** `approve` names the invoice and the amount, and does nothing if the stored proposal differs. Otherwise a maker could swap the proposal after the checker had looked at it.
- **The maker can withdraw.** Otherwise a lost checker's key would leave money reserved, and a period could never close.

## Credit notes are paid by the seller

A credit note says that less was owed than the invoice says. If more than that has been paid already, money has to go back, and the question is whose.

The first version took it from what the lockbox held for the treasury. That is what a seller would expect, and it undid the best property the lockbox had, which is that the seller's key takes nothing out. Whoever stole it could record an invoice naming themselves as the customer, let a buyer pay it, credit it in full and draw the refund, in one transaction. The [ninth review](REVIEWS.md#ninth-review-the-contract-with-credit-notes-and-lists) found it before it was deployed.

So a credit is always paid by the seller's own wallet, whatever the lockbox holds. A thief with the seller's key can give away only what that wallet has, which they could do without a lockbox. The price is that a seller needs the money at hand to give it back. Asking a second key to agree was the other way out, and would have made the ordinary case, taking something off an open invoice, need two people as well.

- **The total is named, not the step.** `credit_note(invoice, total, limit)` says what is to have been taken off the invoice in all. If an answer is lost and the call is made again, it fails instead of taking the same amount off twice.
- **The seller signs a limit.** How much has to come from their wallet depends on what has been paid by the time the call lands. As in `cover`, the lockbox pulls what was signed for and sends back at once what it did not need, so a payment that arrives first cannot spoil the signature. The desk names the exact amount it has shown, and refuses to prepare the note if that is no longer right.

It also makes it possible to return money that nobody could place, once somebody knows who sent it: an invoice in the sender's name, a release to it, and a credit note for all of it.

## Clawback

Regulated assets on Stellar can be clawed back by their issuer, also from a contract. The contract cannot stop that. What it can do is refuse to pretend it did not happen. The missing amount is recorded as a shortfall; `sweep`, `refund` and `close` fail while there is one, so the loss is not passed on to whichever customer asks for a refund last; and only `cover`, a signed payment, clears it. An earlier version let any incoming transfer fill the gap silently, so that a customer who mis-sent money would have paid for the clawback. The [first review](REVIEWS.md#first-review) caught it.

One thing remains, and it is a property of contracts on Stellar rather than of this one. The contract sees its balance only when it is called, and a call that fails leaves no trace. So a clawback is booked by the next call that succeeds, and until then a stray transfer of the same size would cancel it out. `park` exists for exactly this: it takes no arguments and anyone can call it. `status` reports the gap at any time without booking it. A test pins this behaviour down so that it cannot change unnoticed.

## The journal

```
next = sha256(previous[32] || number[8] || kind[1] || reference[8] || amount[16] || applied[16] || time[8])
```

Fixed-width big-endian fields, so there is one encoding and no parser. `applied` is the part of a receipt that went to its invoice. With it in the hash the journal alone determines the books; without it, paying an invoice and paying a cancelled one hashed the same while booking differently.

**The contract keeps the entries as well as the hash.** At first an entry was only an event. After a week, whoever had not been listening held a hash of something nobody could show them any more. Now each entry is stored, in 49 bytes, fifty to a record. A full page is written once and never again. The page being filled is part of the contract's instance and always has the length of a full one.

Recording and cancelling an invoice, and proposing and rejecting a release, are events but not journal entries: they move no money.

## Calls prepared at the same moment

A transaction on Stellar lists the records it may read and write, and how many bytes it may write. The list is made by trying the call out on the state of that moment, and the network turns the transaction down if it then needs anything more. A lockbox is one contract with one set of books, so its calls get in each other's way: two buyers who collect in the same few seconds both expect receipt 12, and the second one's is 13, a record it did not list. And since every call books whatever it finds first, anybody can make somebody else's call write more than it said, by sending the lockbox a speck of dust.

Preparing such a call again, up to three times, was the first answer. That is none for a call that two people have to sign, or for a stranger who does it on purpose. What prevents it now is in two places:

- **In the contract**, the open page of the journal is in the instance and never changes its length. One more entry, or three, write the same records and the same bytes.
- **In whoever prepares the call**, `makeRoom` in [invoice.js](invoice.js) names the next eight receipts too if the call writes one, and the journal's page if it is within nine entries of being full. Every record that is named counts as written if it exists, whether the call touches it or not, so it pays for the bytes of all of them. That comes to about a thousandth of an XLM.

I learned that last rule from the network. In the first version of `npm run attacks` that tried this, the calls that had named spare receipts were the ones that failed: 5,204 bytes where 4,824 had been declared. The network in memory had let them through. It counts as the real one does now, and taking away any one of the margins makes a test fail.

## No upgrade, no admin

There is no function that changes the seller, treasury, token, maker, checker or collector code, and none that replaces the contract's code. Anyone reading the contract once knows what it can do for good. The price is that a bug is fixed by deploying a new lockbox and moving to it.

## Storage lifetime

Stored entries on Stellar pay rent and are archived when their lifetime runs out. Each call tops up what it writes, and the lockbox itself, to 30 days once they fall below 29. A call therefore pays for the time since the previous one, and nothing more.

**Who pays for the code.** A contract's code is an entry like any other, shared by all its instances, and by far the dearest: in the recorded run 0.98 XLM a day for the lockbox's 47 KB, against 0.001 for an invoice. The SDK's usual way of extending an instance extends its code as well. Extending both to the network's maximum on every call was tried first, and one call cost some 475 XLM. Extending both to 30 days hid the same mistake better: whoever came first after a quiet month, perhaps a customer taking back 5 XLM, would have paid 29 for it. Now only the calls that a seller signs pay for the code, and they pay for up to 120 days, so that a lockbox whose seller has gone away stays cheap to use for that long. The other two codes are small, and each is paid for by whoever gets the use of it.

Archived entries are not lost: the network restores them in the next transaction that needs them. `every_call_tops_up_the_lifetime_of_what_it_touches` moves the ledger forward twenty days and checks what the next calls top up, and `only_the_seller_pays_for_the_code` who pays for the rest. Two other tests leave a lockbox and the gateway alone for months, until the SDK's test ledger has archived them, and check that the next call brings back what it needs and carries on.

## The invoice's page

[pay.html](pay.html) is the buyer's side. It reads one invoice's terms from the lockbox, works the address out of them itself, and shows it only after [five comparisons](HOW-IT-WORKS.md#checking-an-address-before-you-pay) that it makes in the buyer's browser. One of them is less obvious than the others: the token must be one of Stellar's built-in asset contracts. A lockbox can be deployed for any token contract, and one whose `transfer` asks the payer's wallet for something more would otherwise pass.

**A check that could not be made counts like one that failed**, because a thief can choose which of the two a look-alike gets. The wording differs, since a server that is out of reach for a minute is no reason to call an honest seller's address bad, and the page goes on trying.

**What a wallet is given** is checked against what it was asked for. The server that tries a call out says what it authorises, what it will cost, and which archived entries it pays to bring back, and that server may lie. So the page refuses a payment that authorises anything but the one transfer, and asks first if the fee can come to more than 1 XLM. A payment comes to a few hundredths of one.

**Not asked for twice.** A signed payment that the server has not reported on is not a failed one. The page waits until it can no longer go through, and sends the same transaction again if the server was busy, before it says that nothing was paid. It shows nothing older than what it knows already, and asks for no money that is waiting in a pay-in account.

What it still trusts: the lockbox's address in the link, the servers it reads from, and three scripts from a CDN, each pinned to a version and to the sha384 of its bytes. It cannot check that the lockbox belongs to the seller the buyer means to pay, and says so.

If more arrives than was owed, the page offers it back to whoever it belongs to. The contract lets the recipient recorded on a receipt call `refund` for itself, so the customer needs nothing from the seller.

### Proof that a lockbox was always this code

What runs at an address today says nothing about yesterday, because a contract can replace its own code. A lockbox that ran something else for a while could have put a contract at a future invoice's address, had it approve a spender, and then turned both into the published ones. Every reading of the present would be in order, and the spender could take whatever the buyer sends. `npm run attacks` does exactly that on testnet.

Two facts close it. The published lockbox, collector and gateway import neither of the two host functions that replace a contract's code (`npm test` reads the import section of each file), so a contract that runs one of them runs it for good. And the transaction that creates a contract names both the address and the code it starts with. So one successful transaction that creates this address with the published code settles the whole history.

The difficulty is finding it. No public server goes from a contract to the transaction that created it, and an RPC server forgets transactions after a week. So the desk puts the transaction's hash in every link it makes. The hash is only a hint: the page fetches the transaction from a Horizon server, hashes it to confirm it is the one named, works out from its bytes which address it created, and ignores it unless that is this lockbox. Without a hint, or with a wrong one, it looks through the contracts the lockbox's seller has deployed. What is taken on trust is the server's word that the transaction succeeded.

A lockbox deployed by another contract cannot be shown to have a clean history this way, and neither can one deployed by somebody other than its seller and linked without the hash. The page does not show where to pay their invoices, and says what is missing. The second case is exactly how a careful thief would do it.

## The seller's desk

[desk.html](desk.html) is a static page over [desk.js](desk.js). There is no server behind it, so everything it shows comes from the chain, and everything it does is a transaction somebody signs.

**State first.** Invoices, payments, balances, receipts, proposals, closed periods and the journal are ledger entries. The desk reads the entries themselves, two hundred to a request and each request as of one ledger. Only [three things](LIMITS.md#calls-and-storage) are looked up in events, which the network forgets after a week.

**What "ties out" means.** The contract keeps running totals. The desk adds up the other side: what every invoice says it was paid, and what every receipt still owes. The two are written by different lines of the contract and read from different entries, so if they ever differ a person should know. The first version compared the books with the balance after putting the difference between them in a column of its own, which could not come out false.

**Lists, kept by the contract.** A contract's records cannot be listed from outside. For most of this project the desk counted along from invoice 1 until a hundred numbers in a row were free. A reviewer who numbered invoices from 2026-0001 and came back after a week in another browser was told that there were none, while 205 test dollars waited at their addresses. So the contract keeps three lists: the invoices, the proposals that wait, and the journal. An invoice's place in the list takes a dozen bytes.

**Finding the sender of unexplained money.** To release parked money the maker has to cite the transfer it came by. The desk searches the token's events for it, only while the lockbox holds more unexplained money than the transfers found so far account for, from the newest ledger back, in stretches that are halved when the server refuses one. A transfer is unexplained if no event of the lockbox's accounts for it, and an event accounts for the last transfer before it in the same transaction. Only that order is compared. Senders and amounts are chosen by whoever writes the transaction, and a rule that went by them could be made to pass off money that came with a `cover` as money nobody had explained, as [the seventh review](REVIEWS.md#seventh-review-the-sellers-desk) showed.

**What the second person is told.** The contract cannot check that a proposal cites the right transfer, so two people have to, and they can only be as right as what they are shown. Beside a proposal the desk puts what the cited transfer brought, how much of it is not released yet, who sent it, when, and any reference it carried. It says so when that is less than is proposed, and when it cannot find the transfer at all.

**Pay-in accounts of friends and strangers.** Anyone can open a route to an invoice's address from an account whose key they keep, and take the money out again. So money in an account counts as arrived only if nothing can sign for the account. When one cannot be passed on, because the issuer has frozen it or somebody else was quicker, the rest is collected all the same.

**Addresses that a refund would be lost at.** What is overpaid can go nowhere but to the address the invoice was made for. If that is one an exchange gives to all its customers, a refund arrives there without the memo that says whose it is. Exchanges that follow [SEP-29](https://stellar.org/protocol/sep-29) mark such accounts, so the desk looks for the mark, and refuses to record an invoice for one unless it comes with the customer's own number.

**Cancelling.** What waits at an invoice's address is collected before the invoice is cancelled, in the same call, and if that pays it off the call fails. Money in a pay-in account is one step further away, where the contract cannot see it. So the desk passes it on and collects it first, and does not cancel if it cannot.

**Buttons.** The contract takes each refund request number once, and the desk uses the credit still owed as the number, which only goes down: asking for the same refund again asks for one that has been paid. The desk names the period it means to close, and prepares nothing if that is closed already. The page draws itself again when something arrives, so a press counts only if the button has stood in its place for 0.7 seconds with the same words around it. Cancelling, which is for good, takes a second press on a button that names the invoice.

**Lists of invoices.** The desk takes the list as an accounting program exports it, and a customer is a name that has been given an address once. A connection to the program itself would need a server that holds the key to somebody's books, and this has none. An invoice's amount cannot be changed once it is recorded, so in doubt a row is refused:

- *How amounts are written.* Half the world writes 1.25 as 1,25. An amount that can be read two ways is refused, unless others in its column show which way the list is written.
- *Lines.* Many programs export one row for each line of an invoice. Rows that agree are taken for one invoice only if the list has a column for what is still due, because that is never said of a single line.
- *Balances.* In some reports the balance is what is left of the invoice, in others a running total. One that is larger than the invoice gives the second kind away.
- *Numbers.* The contract knows an invoice by a whole number, and A-12 and B-12 have the same digits. The second is turned away with both names, also when the first was recorded months before.

A row that matches a recorded invoice has nothing left to do and is left out, so a list that has grown can be handed in whole. What the seller calls an invoice, the note and the customers' names stay in the browser.

**A statement instead of an integration.** Accounting programs take a bank's statement as a file and offer to match its lines with open invoices by reference and amount. So what paid an invoice is a line of its own, with the invoice's own number, and what was too much is another: one line for both would match nothing. A closed period's statement never changes, so that nothing is brought in twice.

**What a wallet is asked to sign.** Every transaction is tried out and then compared with what it is for: the one call, with exactly the nested calls it needs. If more would be authorised the desk returns an error and not a transaction. Above a limit on the network fee it asks first. The limit goes by the call: 1 XLM, a tenth more for each invoice collected at once, 5 for the calls that also pay for keeping code on the network, 10 for putting code there. Before a lockbox is opened the desk also looks at what cannot be changed afterwards: that maker and checker are different, that the treasury can receive any amount of the currency, and what its issuer can do to it, today or whenever it likes.

**Servers that are slow, behind or down.** The public testnet address is several servers, which are not all at the same ledger and now and then fail. Every answer says which ledger it is as of. One that is older than the newest ledger heard of when the question was asked is asked for again, a second later and up to twenty times, for every page and command in one place, `inOrder` in [base.js](base.js). A question that gets no answer is asked again too, by a page for some seventeen seconds and by the scripts for a minute. Only questions are repeated, and a transaction already signed, which can go through only once. And no answer is not taken for an answer: the SDK's own way to look an account up says that there is none, whatever went wrong, so the pages read the account's ledger entry instead.

## Testing the tests

A test suite that passes says that the contracts and the tests agree. Whether the tests would object to anything is another question, and `npm run mutants` asks it. The script reads the source of the three contracts and breaks it by rule: each `if` is made never and always true, each comparison and sum turned into its neighbour, each statement left out, which covers storage writes, signature checks and events, each number and each returned amount raised by one, each error replaced by the next, and each address dropped in turn from the list of those the lockbox must not be. All 536 broken versions are compiled into one build with a switch, so checking them takes one compilation and a run of the tests for each. With one of them the journal has no last page, and the tests read on for ever, taking more memory with every page. So a run that takes ten times as long as all the tests do with nothing broken is stopped, and counts as noticed.

The first run left 66 of what were then 443 unnoticed, after five reviews and with 78 tests passing. No test looked at the events, on which any indexer depends. None used an amount of one, where "more than zero" and "more than one" part ways. Several accepted any error where one was meant. And one rule had no test at all: a token that says a transfer went through and moves nothing must not be booked. None of it hid a fault in the contracts, but any of it could have hidden the next one. Six breaks remain that no test can notice because they change nothing, and the script holds the reason for each and fails if one of them is noticed after all.

What this does not show: rules of this kind produce small mistakes in code that is there. They say nothing about a check that nobody thought of, which is what [the reviews](REVIEWS.md) are for. The way out for money in the first version of credit notes was one of those: every test passed.

## Testing the pages

Six [reviews](REVIEWS.md) had been made before one looked at the seller's desk, and the desk is where the next serious fault was. Its functions had tests. What went wrong went wrong between them: two readings at once, a press while the page redrew itself, one transaction that held an attacker's call beside an honest transfer, a server that was behind.

So there is a network in memory, [test/model.mjs](../test/model.mjs): an asset, accounts with signers and trustlines, lockboxes, the gateway, an RPC server and a history server. The lockbox in it is the contract's rules written a second time, in JavaScript. It stands in for the servers and for nothing else. Transactions are prepared, vetted, signed, sent and read back by the code that does so on testnet, in the network's own encoding. Like the real one it turns away a transaction with the wrong sequence number or a signature missing, and fails a call that touches an entry the transaction did not name, or writes more bytes than it declared.

- **Random lives.** In [test/life.test.mjs](../test/life.test.mjs) a lockbox lives through a hundred random events, with weeks going by: every kind of payment, dust, clawbacks, pay-in accounts with and without a key, refunds by either side, releases, closes. Questions go unanswered, servers are behind, and two tabs and a second computer look on. At the end each has to show what is there, and nothing may be offered for an invoice that came for another. `npm test` runs eight lives, and `LIVES=1000 node --test test/life.test.mjs` a thousand.
- **The pages as they are.** [test/browser.mjs](../test/browser.mjs) parses a page's markup and runs its own scripts, with a clock that a test can move on. [test/desk-page.test.mjs](../test/desk-page.test.mjs) and [test/pay-page.test.mjs](../test/pay-page.test.mjs) use the desk and an invoice's page, and [test/playground.test.mjs](../test/playground.test.mjs) the tour, from the first press to the last. They can press a button in the very moment something takes its place, or have the servers fail while a payment is on its way.

This found what the six reviews had not. If the server that answered was behind the one that had taken a payment, the invoice's page showed the invoice as unpaid and offered to pay it again. Money in a pay-in account whose owner could still take it out was shown to the buyer as arrived.

Then I broke the JavaScript by rule as well, the way the contracts are broken above, in every module and page. The first time 1,501 of 3,371 breaks went unnoticed. Most were in the making of a pay-in account, which only the testnet scripts had ever run, in words that no test read, and in what a page does while something else is under way. Since then I have gone through them one by one, writing the test that was missing or taking out code that nothing needed, until 33 of 3,788 were left. Those are where a limit lies to the last unit or moment, which of two equals comes first, or a question asked once more than needed. The script that does this is not in the repository: a full run takes hours, and nothing in it says which breaks are harmless.

Nine of the unnoticed breaks were in the one guard between a dishonest server and a wallet: the comparison of what a call authorises with what was asked for. It was right, and it could be taken out in any of the nine places without a test failing. Now one test has the server add an authorisation to every call the pages prepare, and none of them reaches the wallet.

Some of what I looked at because of this was not only untested but wrong. When a server did not answer in time, the page said that an honest pay-in address had not passed its checks. After a refund, a server that had not heard of it yet made the desk say that its books did not tie out. When every receipt was missing, the desk said that the books did not match and not why. The desk read once which gateway the site had published, and if that one request failed it left out every pay-in account and said nothing about it. And each time a page drew itself again, whoever worked with a keyboard lost their place.

**What the network in memory cannot find** is what I do not know about the real one, and that has mattered twice. With every test passing, the desk could not open a single lockbox that holds XLM: it named an account twice in one request, which the public server answers with an internal error and the one in memory had answered as asked. And the first thing a seller saw at the desk was a warning that the server might be lying, because opening a lockbox had come to cost more than the page's limit; the network in memory charged a third of what testnet does, and the browser in memory answered every question with yes. Both now behave as the real ones do, and the scripts that run on testnet use the same modules as the pages. CI runs them with every push, `npm run fresh` included, because two of them have stopped working without any offline test noticing.

## Left out on purpose

- **Returning parked money to its sender.** The contract does not know the sender. Adding one supplied by the maker would turn the release path into a way to pay parked money to any address. A seller who knows the sender can still make it good, with an invoice, a release and [a credit note](#credit-notes-are-paid-by-the-seller).
- **Taking a credit note back.** Once given, it is owed to the customer. The seller can record another invoice.
- **Signing the close with a second scheme, publishing to a contract registry, invoice documents.** None changes what the contract guarantees.
