# How TieOut works

What the lockbox does, call by call, and what a buyer can check before paying. Why it is built this way is in [DESIGN.md](DESIGN.md); what it does not do is in [LIMITS.md](LIMITS.md).

Four words come up all the time. The **lockbox** is the seller's contract. The **treasury** is the account of the seller's that everything earned goes to. To **collect** is to have the lockbox take in what has arrived at an invoice's address. To **sweep** is to send what is earned on to the treasury.

- [An invoice from beginning to end](#an-invoice-from-beginning-to-end)
- [When it does not go to plan](#when-it-does-not-go-to-plan)
- [The money rule and the journal](#the-money-rule-and-the-journal)
- [Who can do what](#who-can-do-what)
- [Checking an address before you pay](#checking-an-address-before-you-pay)
- [Paying from an exchange: pay-in accounts](#paying-from-an-exchange-pay-in-accounts)
- [Calls that overtake each other](#calls-that-overtake-each-other)
- [From your own code](#from-your-own-code)

## An invoice from beginning to end

1. **The seller records it**: a number, an amount, and the customer, who gets anything that has to go back. The customer can be a pooled wallet together with that wallet's own number for its customer. `create_many` takes up to twenty at once, and records all of the list or none of it.
2. **The address is a contract that does not exist yet.** It is the address the lockbox would deploy to with the salt `sha256(invoice number, amount, customer number, customer address)`. Change any of those terms and the address changes. Anyone can work it out offline ([app/address.mjs](../app/address.mjs)), so a buyer can check it before paying.
3. **The buyer pays it**, in one of three ways:
   - by a plain token transfer to the invoice's address, from any wallet that can send to a contract address. Stellar's asset contract holds a balance for an address that has nothing deployed at it;
   - by an ordinary payment to the invoice's [pay-in account](#paying-from-an-exchange-pay-in-accounts), from an exchange or any wallet that can send only those;
   - or by one signed call to the lockbox, `pay`. That is meant for other contracts, and the pages here do not use it. (The recorded run does, for its invoice 1.)

   In the first two the sender needs to know nothing about TieOut.
4. **Anyone collects it.** `collect(invoice)` deploys a 1.4 KB collector at that address, with code that was fixed when the lockbox was deployed and the lockbox as its only owner, and pulls the balance in. The lockbox books what its own balance grew by, not what anyone reports. `collect_many` does up to ten at once.
5. **It is booked.** Up to the amount due is applied to the invoice, so part payments add up. What is over becomes a credit on the receipt, refundable only to the recipient recorded there: the invoice's customer, or, for a `pay`, whoever paid.
6. **What is booked leaves in two ways only.** `sweep` sends what was applied to the treasury, which was fixed when the lockbox was deployed. `refund` sends a credit to its recorded recipient, with the customer number if there is one. Anyone may call the first; the seller or the recipient may call the second. Neither can change where the money goes.

There is no admin key and no upgrade. Seller, treasury, token, maker, checker and the collector's code are set at deployment and cannot change.

## When it does not go to plan

**Money sent to the lockbox itself** says nothing about what it was for, so it is parked. A maker proposes an invoice for it and a different key, the checker, approves, naming the invoice and the amount, so that the proposal cannot be swapped underneath. A release is capped at what the invoice owes and never creates a credit that could be paid out.

**The wrong currency, sent to an invoice's address,** goes back to that invoice's customer with `rescue`. Sent to the lockbox itself, it goes to the treasury with `sweep_other`. Neither touches the books. Anyone may call either, and neither can be aimed: a different customer is a different address, and the treasury is fixed. Both pages can do it: the invoice's under "Sent the wrong currency?", the desk under "The wrong currency was sent".

**Money sent for terms nobody recorded**, such as a mistyped amount, sits at an address no invoice owns. `rescue` returns it to the customer that address was derived for.

**An invoice that turns out to be too much** gets a credit note. What is still owed goes down first. If more than that has been paid already, the rest becomes a credit for the invoice's customer, **and the seller's own wallet pays it**, up to a limit the seller signs. What an invoice was paid still goes to the treasury, whatever is credited later, so a credit note cannot take money out of a lockbox. An invoice credited in full is cancelled.

**An invoice that is called off** can be cancelled while it is open. `cancel_invoice` first collects what is waiting at the address. If that pays the invoice off the cancellation is refused, so nobody cancels an invoice that has just been paid. What comes later is a credit for the customer.

**The issuer takes money back.** A regulated asset can be clawed back from any holder. The lockbox books the gap as a shortfall in its journal and lets nothing leave until somebody covers it with `cover`, which keeps what is missing and returns anything more. A customer's stray payment is never used to fill the hole.

**The period ends.** `close` stores a snapshot worked out by the contract: the books, the number of receipts and the journal's hash.

## The money rule and the journal

After every call:

```
token balance + shortfall = applied + credits + parked + reserved
```

`shortfall` is zero unless an issuer has clawed money back, and `reserved` is parked money with a proposal waiting. Every call that changes anything first brings the books into line with the balance, so stray transfers and dust can neither block a call nor pass as money applied to an invoice.

The contract posts one journal entry for every movement of money, keeps all of them, and keeps a running hash:

```
next = sha256(previous[32] || number[8] || kind[1] || reference[8] || amount[16] || applied[16] || time[8])
```

Big-endian, 89 bytes. The kinds are 1 receipt by `pay`, 2 receipt at an invoice's address, 3 receipt by release, 4 refund, 5 sweep, 6 parked, 7 clawback booked, 8 clawback covered, 9 credit note. `npm run demo` and the front page rebuild the hash and compare it with what the contract stored. [evidence/journal.csv](../evidence/journal.csv) is the recorded run's journal as balanced debit and credit lines.

**All of it can be read back from the contract**, by anyone, at any time: the list of invoices, the proposals that wait, every receipt, and the journal, fifty entries to a record. The books do not depend on events, which the network's servers keep for a week. A seller who opens the desk on a new computer a year later finds everything there but their own notes. Three things around the books do come from events, and are lost to a browser that did not look in time: which transaction an entry was made in, who sent money that nobody can explain, and which [pay-in accounts](#paying-from-an-exchange-pay-in-accounts) were opened for an invoice before its newest.

## Who can do what

| Who | What they can call | What they cannot do |
|---|---|---|
| Anyone | `collect`, `collect_many`, `sweep`, `sweep_other`, `rescue`, `park`; `pay` and `cover`, with their own money | Choose where any of it goes |
| The customer of an invoice | `refund`, for a credit that is theirs | Take anybody else's |
| The seller | `create_invoice`, `create_many`, `cancel_invoice`, `credit_note`, `close`; `refund`, to the recorded recipient | Take money out of the lockbox, or change the treasury |
| The maker (on the desk, the seller) | `propose`, `withdraw` | Approve |
| The checker, always a different key | `approve`, `reject` | Propose |

**A stolen seller's key** cannot take what is in the lockbox. It can do harm all the same. Whoever has it can record invoices that name themselves as the customer, so that what is overpaid on those, or arrives after they have been cancelled, is owed to them. They can cancel or credit invoices that are open. And they can spend what the seller's own wallet holds, by credit notes or directly. A seller's wallet that needs more than one signature is worth having.

## Checking an address before you pay

A buyer who is handed an invoice does not have to trust it. The invoice's page makes five comparisons in the buyer's browser and shows the address only once all five have been made and have passed. `npm run invoice -- "<the link>"` makes the same five in a terminal:

1. **The address is what the recorded terms imply**: worked out again ([docs/base.js](base.js)) from the lockbox's address, the invoice number, the amount and the refund recipient.
2. **The lockbox is this code**: the hash of the code at its address is the sha256 of [wasm/tieout.wasm](../wasm/tieout.wasm), which CI rebuilds from source. A contract whose code is a reference that another contract can rewrite, which Protocol 30 allows, never counts as running the published code.
3. **It has never been any other code.** A contract can replace its own code, so one that ran something else for a while could have left an approval behind at an invoice's address and then become the published lockbox, and nothing in its state today would show it. The published code cannot replace itself; `npm test` checks the files for the two host calls that could. So it is enough that the lockbox was *created* with the published code, and the transaction that created it says so. The seller's links name that transaction; the page fetches it, hashes it to confirm it is the one named, and reads what it created. If this cannot be shown, because no history server answers or nothing says which transaction it was, the page keeps the address back and says why. Not knowing is as good as a failure here: a thief who has somebody else's account create the look-alike gets exactly that far.
4. **The only contract the lockbox can put at the invoice's address is the published collector**, and nothing else is there now.
5. **The token is one of Stellar's built-in asset contracts** and not code somebody wrote. A lockbox can be deployed for any token contract, and a hostile one could do anything when asked to transfer. The page shows the asset's issuer, because anyone can issue an asset with a familiar code.

When the page prepares the payment it also refuses any transaction whose simulation asks the wallet to authorise more than `transfer(wallet, invoice address, amount)` on that token. It says what the network fee can come to before the wallet is asked, and asks first if that is more than 1 XLM; the usual is a few hundredths of one.

Two things no program can check, and the page says so: that this lockbox belongs to the seller the buyer means to pay, since anyone can deploy the same code with a treasury of their own; and that the recorded amount and refund recipient are what was agreed. `npm run attacks` builds a lockbox that passes every one of these checks but the third, and takes the money of a payer who goes ahead anyway.

## Paying from an exchange: pay-in accounts

An exchange withdrawal is a classic payment to an account address, and a classic payment cannot name a contract address. That rules out an invoice's address, and a muxed `W` address just the same. The usual answer is a deposit account whose owner reads memos and passes the money on, which brings back the trusted party this design removes.

A pay-in account is an ordinary `G` account made for one invoice:

1. One transaction creates it and, in the same transaction, sets its own key's weight to zero and makes the hash of one prepared transaction its only signer. The account's key signs that once and is thrown away.
2. The prepared transaction calls `open` on the gateway contract ([contracts/gateway](../contracts/gateway/src/lib.rs)): the account approves the gateway as a spender of its balance, and the gateway writes down the account's route, which is the invoice's address. A route cannot be changed while it lasts, and an account that cannot sign cannot open another. Running that transaction uses up the signer, so the account now has no signers at all.
3. Anyone can send the account money with an ordinary payment. Anyone can then call `forward(account)`, which moves whatever has arrived to the route's destination and nowhere else. `collect` books it as usual.

There is no memo to read and nobody to read it. Nothing can sign for the account, and the only contract with a claim on its balance can send it to one place. The gateway has no admin and no upgrade, holds nothing itself, and is not specific to TieOut: it gives any contract address a way to be paid from an exchange.

The seller makes one with a button on the desk, and it then goes with the invoice's link; or the buyer makes one on the invoice's page. A buyer does not have to take it on trust either. The page shows a pay-in address only after five checks, and `npm run invoice` prints them:

1. Nothing can sign for the account: its own key has weight zero and it has no other signer.
2. Its route in the gateway leads to this invoice's address, in the invoice's token, the account can receive that token, and what the route holds back is no more than the account has and no less than it must keep, so a payment is passed on in full.
3. The gateway runs the published code, [wasm/gateway.wasm](../wasm/gateway.wasm), which has no way to change itself.
4. The account was locked by the transaction that created it, and the one transaction it could still authorise was its own call of `open` for this route, authorising one approval, of the gateway, and nothing else. This is the only check that needs history. The page reads the two transactions from a Horizon server and checks their contents itself, including that the second hashes to the signer named in the first. Without this check an account could approve a second spender first and lock itself afterwards. `npm run attacks` builds exactly that account on testnet: it passes the first three checks, fails this one, and the money sent to it is taken. The authorisation is checked, and not only the call, because check 3 says what the gateway's address runs now and not what it ran then. The same script builds that case too, with [contracts/lookalike](../contracts/lookalike/src/lib.rs): a contract that approves a thief inside `open` and then replaces its own code with the gateway's.
5. The route has at least four days left: a day to pay in, and three more to pass the money on.

Check 4 is as good as the history server. The page verifies everything inside the two transactions, but it has to take the server's word that the first one it is given is the first there was, and it accepts that only from a server whose records go back as far as an approval can live (on a network younger than that, to within its first 1,024 ledgers). A server that lied about that, or that had dropped an earlier life of the account, would defeat this check. If the server cannot be asked, the address is not shown, and the page goes on trying.

**What it costs**: the account keeps 2 XLM for good, the reserve the network requires (1.5 when the token is XLM), and whoever makes it pays for opening the route, which is mostly rent paid up front for the route's whole life. [TESTNET.md](TESTNET.md) has the figure from the recorded run, for the default of 90 days. The network's limit is about 180.

**When it ends**: whatever is still in the account when its route runs out stays there for good, whether it arrived late or arrived in time and was never passed on. So the page asks for payment three days before the route ends, shows that time, and stops offering the address a day before that, by its own clock as well as by what it last read. The times are worked out from ledger numbers at the pace the network reports, five seconds a ledger today, which its validators can change.

A payment does not move by itself. Someone has to call `forward` and then `collect`; anyone can, with the button on the invoice's page, with "Collect" on the desk, which does both, or with any tool that can call a contract. Both pages find every account that was opened for the invoice in the last week, besides those they have seen before and the one in the seller's link. The invoice's page shows the money waiting in any of them whether or not the account passes the checks for being offered to a payer, because forwarding can only send it to the invoice. What waits there is not asked for again.

## Calls that overtake each other

A transaction on Stellar names the records it will write and how much work it will do, and fails if it then needs more. That is filled in for the state the network was in when the call was prepared. Lockbox calls all touch the same books, so without precautions the second of two buyers who collect in the same few seconds would fail, and anyone could make other people's calls fail by sending the lockbox dust.

Two things prevent that. The contract keeps the page of the journal that is being filled inside its own instance, at the size of a full one, so that one more entry never needs one more byte or record. And the pages name the next eight receipts in every call that writes one, and the journal page in every call if it is nearly full. That costs about a thousandth of an XLM. So eight receipts and eight entries of others can come first. A call that is overtaken by more than that fails and has moved nothing. The pages then say so and show how things stand, with the same button; the scripts prepare the call again by themselves, up to three times.

`npm run attacks` does this on testnet: five collections and a close are signed for the same state, five entries short of a full page; a stranger sends dust twice, has it booked once; and all six go through.

## Lists in, statements out

**In.** The desk takes rows of number, amount, customer and note, or a whole list of invoices as an accounting program exports it, by its headings. It looks for the invoice's number, for what is still due on it or else what it comes to, and for the customer; and, where there are any, for a note, the currency, the status, the kind of document and a Stellar address. What is paid, void or a draft, or no invoice at all, is left out and counted. Whatever is unclear is named by its row, and nothing is recorded until it is settled: an amount that can be read two ways, another currency, two invoices whose numbers differ only in letters, more left to pay than the invoice comes to, as in a report with a running balance.

Two things an accounting program and a contract do not have in common. The contract numbers its invoices with whole numbers, so INV-2026-0042 is 20260042 there. And no accounting program knows its customers' Stellar addresses, so the desk asks for each one's once, and then goes by the name. What the seller calls an invoice, the names and the notes stay in the browser. The desk's own list, downloaded and pasted in another browser, brings them there.

**Out.** A statement for each period, in the columns that accounting programs take from a bank: date, amount, payee, description, reference, balance. What paid an invoice is one line, under the seller's own number for it, and what was too much is another. Money that nobody could place comes in, goes out again on the day two people release it, and comes in for its invoice. The last balance of a closed period is what the contract certified. Beside it there is the journal, as debits and credits, with the transaction behind each entry.

## From your own code

The pages contain no logic of their own that matters: [desk.js](desk.js), [sheet.js](sheet.js), [invoice.js](invoice.js) and [payin.js](payin.js) have no page code in them, take the Stellar SDK as an argument, and run in Node as they do in a browser. They are never given a key. Every call comes back as an unsigned transaction, and only if signing it would authorise that one call and nothing else, and could not cost far more in network fees than such a call does: 1 XLM, a tenth more for each invoice collected at once, 5 for a seller's calls and for opening a pay-in account's route, 10 for putting the contracts' code on the network. (`createInvoiceDesk` takes a function, `dear`, that is asked about a dearer one.) The one key they need, a new pay-in account's, they make themselves: it signs once, to lock itself out, and is forgotten.

```js
import { readFile, writeFile } from "node:fs/promises";
import * as S from "@stellar/stellar-sdk";
import { createSellerDesk } from "./docs/desk.js";
import { createInvoiceDesk } from "./docs/invoice.js";
import { parseInvoices, statementCsv } from "./docs/sheet.js";

const desk = createInvoiceDesk(S, { loadWasm: (name) => readFile(`wasm/${name}.wasm`) });
const box = createSellerDesk(S, desk).follow(lockbox);        // "C…"

// What your invoicing system exported, with its headings. Give it what is recorded already, and the same
// export can be handed in again after it has grown. `names` has each customer's address: { "Acme Ltd": "G…" }.
const { invoices: recorded, token } = await box.read();
const { rows, strangers, problems } = parseInvoices(S, csv, { recorded, names, symbol: token.symbol });
const unclear = [...problems.map((p) => `Row ${p.row}: ${p.text}`), ...strangers.map((s) => `No address yet for ${s.name}`)];
if (unclear.length) throw new Error(unclear.join("\n"));
for (let i = 0; i < rows.length; i += 20) {                    // twenty to a signature; `sign` is your wallet
  await desk.submit(await sign(await box.record(seller, rows.slice(i, i + 20))));
}

// Any time later, from the ledger: what was paid, part paid, overpaid, or came with no explanation.
const now = await box.catchUp();                               // { invoices, credits, strays, journal, … }
await writeFile("statement.csv", statementCsv(now, now.books.period));
```

[app/seller.mjs](../app/seller.mjs) uses all of it. Nothing has to run for payments to be booked, but if you want them booked as they come, `npm run collect -- <lockbox> --watch` does that from an account with no authority over anything.
