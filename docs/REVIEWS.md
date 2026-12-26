# What the reviews found

Every part of this project was given to reviewers while it was being built: AI models, each with the files and the rules they are meant to keep, and without my opinion on whether they do. This is what each found, and what was done about it. None of it is an audit.

In short: no reviewer found a call, or an order of calls, by which a stranger could take money out of a lockbox or make its books disagree with its balance. One found an order of calls by which whoever stole the seller's key could, in a first version of credit notes that was never deployed ([ninth](#ninth-review-the-contract-with-credit-notes-and-lists)). Five found something serious in what stands around the contract:

- a token that asks the payer's wallet for more than the payment ([fourth](#fourth-review-the-invoice-page));
- a gateway that was something else before it became the published one ([fifth](#fifth-review-pay-in-accounts));
- a look-alike lockbox whose past could not be shown ([sixth](#sixth-review-the-proof-of-creation-and-recording-many-at-once));
- a desk that could be made to mislead the two people who release money ([seventh](#seventh-review-the-sellers-desk));
- and pages that could cancel an invoice while money for it was out of reach, or ask for a sum that was there already ([tenth](#tenth-review-the-pages-when-servers-and-people-misbehave)).

All six are closed. `npm run attacks` or `npm test` carries each of them out, or the test is named below.

## First review

Before the first deployment the contracts were given to a separate AI reviewer with the code, the money rule and no other explanation of intent. It found no call sequence that moves the lockbox's token anywhere except the treasury or a recorded refund recipient, including with a hostile token passed to `rescue`. It did find these, all fixed:

| Finding | Fix |
|---|---|
| Refund request numbers were shared across receipts, so anyone holding one unit of credit could use up a number and make someone else's refund fail | Request numbers belong to their receipt |
| The journal hash did not cover how a receipt was split between invoice and credit | `applied` is hashed |
| A shortfall silently absorbed later stray money and left no record | Shortfall is stored and journalled; only `cover` clears it |
| A one-unit payment to an invoice made a pending release fail for good | Approval applies up to what is owed and returns the rest to parked |
| Only the checker could clear a proposal | The maker can withdraw |
| Approval published no event naming the evidence used | `Approved` event |

The first five each have a test named for what it prevents.

## Second review

After that deployment the contracts went to a second reviewer, again with the code and the rules and nothing else. It also found no way to move the lockbox's token anywhere but the treasury or a recorded refund recipient. It found the following. Each one that was fixed in the contract has a test in [review.rs](../contracts/tieout/src/test/review.rs).

| Finding | What was done |
|---|---|
| `approve` named only the evidence, so a maker could swap the proposal after the checker had looked at it | `approve` names the invoice and amount and fails with `ProposalChanged` if the proposal differs |
| Money sent to an address derived from terms that were never recorded, or recorded differently, could never be moved | `rescue` sends it back to the customer those terms name; anyone may call it |
| `cover` and `refund` failed if asked for more than was missing or owed, so paying in one unit first made the real call fail | `refund` sends what is left; `cover` keeps what is missing and returns the rest (see the third review for why not simply less) |
| Seller and recipient shared one set of refund request numbers per receipt, so either could use up a number the other was about to use | Request numbers belong to a receipt and a caller |
| A release capped at what the invoice owed used up its evidence, leaving the rest with nothing to cite | Evidence backs releases up to the amount first approved against it |
| Cancelling an invoice turned a payment already waiting at its address into a credit | `cancel_invoice` collects first |
| The constructor accepted the lockbox itself as token, maker or checker | Refused, with seller and treasury |
| Recording or cancelling an invoice did not bring the books into line with the balance first | Both do now, so they also book a clawback |
| A clawback seen only by calls that fail is not booked, and a stray transfer can cancel it out meanwhile | Not fixable in a contract; documented under [Clawback](DESIGN.md#clawback) and pinned by a test |
| Whether ten first-time collections fit in one transaction was untested | Measured in a test, and done in one testnet transaction by `npm run playground -- --batch` |
| A buyer checking an address was not told to check the lockbox's token and collector code too | [HOW-IT-WORKS.md](HOW-IT-WORKS.md#checking-an-address-before-you-pay) says what to check, and why |
| The offline scripts read an empty customer number as zero and wrapped out-of-range integers | They refuse both |

## Third review

The fixes above were then reviewed by a third reviewer, given the old and new code side by side. It confirmed each fix from the code, traced what the network does when a collector's storage has been archived, and found no way to steal, redirect or misbook money. It found these:

| Finding | What was done |
|---|---|
| The first fix to `cover` reduced the amount before calling the token. The payer's signature covers a transfer of the amount they named, so on a real network the reduced transfer would have been refused and the call would still have failed. Tests with mocked signatures passed anyway | `cover` pulls the signed amount and returns the excess. A test signs exactly `cover` and its transfer and nothing else |
| Receipt numbers are storage keys. A transaction lists the entries it will touch when it is simulated, so if another receipt lands first, a payment or collection simulated earlier fails and has to be simulated again | The scripts do that by themselves, up to three times; the pages say what happened and offer the call again. A contract call can be delayed this way, never redirected. Since the ninth review such a call leaves room for eight others |
| The random test's money-rule assertion was true by construction | It now compares the token's own balance with the model's books |
| The hostile-token tests never reached the lockbox's own outgoing call | A fourth hostile mode waits for that call and tries to take what the lockbox holds |
| The random test never asked for too large a refund, never had the recipient ask, never reused a request number, and accepted any error for a changed proposal | It does all four, and checks the exact error |
| An invoice's `collector` flag was wrong if its address had been emptied by `rescue` before the invoice was recorded | Set from the address when the invoice is recorded |
| To split one stray transfer across two invoices, the first proposal has to name the whole transfer | Documented on `propose`; not a safety matter |
| Before an invoice is recorded, money at its address can be taken back by anyone on the buyer's behalf, or turned into a payment by the seller recording exactly those terms | Documented on `rescue`. Either way it reaches only the books or the customer the address names |

None of the three reviews is an audit.

## Fourth review: the invoice page

The invoice page and its module were written after the three reviews above and had one of their own, by a reviewer given the files and not my opinion of them. The contracts were not changed.

| Finding | What was done |
|---|---|
| The page never checked the token. A lockbox running the published code can be deployed for any token contract, so one whose `transfer` also asks the payer's wallet to send real XLM elsewhere would pass every check, and the wallet would sign whatever the simulation asked for | The page now checks that the token is a built-in asset contract and refuses to pay with anything else, shows the asset's issuer, and refuses to prepare a payment whose simulation asks for any authorisation other than the one transfer |
| With a failed check the refusal appeared only in the side panel; the invoice still showed "Open", the QR code and a copy button | A failed check stamps the invoice "Do not pay" and removes the QR code and the copy buttons |
| After a failure the panel kept the state it had. A collection done from another tab left a Collect button that failed on every press | The page reads the invoice again after any failure and whenever the tab comes back into view |
| A cancelled invoice with money at its address offered nothing, and a paid one with more money waiting said only "paid" | Both now offer the collection and say that the money becomes a credit for the refund recipient |
| Two of the five "checks" were always true, and the text said the page verifies an address the buyer was sent, which it never receives | Four real comparisons remain, the treasury is shown as read and not checked, and the wording says what the page compares with what |
| The README said the page retries an overtaken transaction and that CI runs the page; the comparison table left out the seller's own transaction per invoice | Corrected. The table now says TieOut costs the most on chain of the three |
| Scripts from the CDN were pinned by version only | Each is pinned to the sha384 of its bytes, and a test checks the SDK's hash against the copy in `node_modules` |
| Keyboard focus was lost after each step and errors were not announced | Focus moves to the next action; errors are alerts |

The reviewer could not verify the columns about the other two projects, the wallet's version history, or the quotations from CAP-84. Those rest on my own reading on 21 December 2026.

## Fifth review: pay-in accounts

The gateway, `docs/payin.js` and the page's pay-in panel were given to a reviewer with the rules they are meant to keep and no opinion of mine on whether they do. The gateway contract held: the reviewer found no call sequence that moves an account's money anywhere but its route's destination. The checks did not.

| Finding | What was done |
|---|---|
| The checks could be passed by an account whose money a thief could take. A link could name a different gateway. A look-alike contract there approves the gateway and a thief when `open` runs, then replaces its own code with the published gateway's. The code check passes, because it reads today's code, and the history check passed, because it looked at the call and not at what the call authorised | The history check now requires the opening transaction to be the account's own, with one authorisation covering `open` and a single approval of the gateway for everything until the route's last ledger, and nothing else. A link can no longer name a gateway. The route's held-back amount is checked against the account's balance and reserve, and the route's end is the earlier of what it says and how long its record is kept. Ten offline cases cover the authorisation, and `npm run attacks` builds the look-alike on testnet (`contracts/lookalike`): the page's code refuses to make an account through it, an account made anyway fails this one check and no other, and the thief does take the money sent to it |
| The same weakness in the invoice's own checks: a lockbox that once ran other code could already have deployed something else at an invoice's address | The check now also requires that nothing, or the published collector, runs at the address |
| The page offered a `G` address, a QR code and a wallet link with nothing beside them saying testnet. The wallet link named no network, which wallets read as the public one. An account with this address does not exist there, and a payment that created it would be lost: nobody has its key | A testnet-only warning sits beside the address and on the printed line, and the link names the test network |
| Time: the page showed a date with no time, checked the remaining life once, and went on offering the address in an open tab. Money that arrives in time but is not passed on before the route ends is stuck, which the documents did not say. Anyone can replace the gateway's pointer with an account whose route is nearly over | Payment is asked for three days before the route ends, with the time; an address is offered only while a further day remains; the account is read again every ten seconds and the address withdrawn when that fails; the documents say what happens to money not passed on |
| Making a pay-in account from the page failed for an invoice in an issued asset, because the call was rehearsed for the paying wallet, which did not hold the asset. Rehearsed for the issuer it would have produced an account that could never be opened | The call is rehearsed for XLM with the paying wallet and for an issued asset with the issuer, the new account's own trustline is added to what the call may read, and before anything is sent the prepared transaction is put through the payer's own check |
| The history check took the server's word that the first transaction was the first, and did not read whether it had succeeded | It reads that, and accepts the answer only from a server whose records go back as far as an approval can live. The documents say that this check trusts the server |
| The creating transaction was accepted with settings it had no need for: a tiny trustline limit, other thresholds, flags | Only what locking an account needs is accepted, and the trustline is read: an account the issuer has not authorised, or that limits what it can hold, is turned down |
| The wallet paying to open a route signed for a fee far above what was charged | The offer for inclusion is now a fixed small amount on top of what the resources cost. If the opening transaction does not get into a ledger it is sent again, for as long as the account still names it |
| `forward` extended the gateway's own lifetime, so whoever forwarded first after a quiet spell paid rent for everyone, in one run 15 XLM. This one was mine, found from the fees of the recorded run | Only `open` tops the gateway up. The rent of the gateway's code is reported separately |
| Comments and documents said a route can never be changed, that a route record disappears when it runs out, and gave the cost per account as about 2 XLM | A route cannot be changed while it lasts, and an account that cannot sign cannot open another; a record can be kept alive by anyone, which is why `forward` compares ledgers; the cost is given with the opening fee and the gateway's rent |

A second reviewer was then given the fixes. With the real gateway they found no account that passes the five checks and loses a payer's money, and confirmed from the host's source that an authorisation of `open` with one approval inside it permits exactly that one approval. What they did find:

| Finding | What was done |
|---|---|
| Money already in a pay-in account vanished from the page once the account stopped passing every check: in the last four days of its route, when the history server could not be reached, or when someone else's account replaced it as the one the gateway remembers. `forward` still worked, but the page is what calls it | Showing money and offering an address are now separate. Any account the page knows of with a route to the invoice and money in it is shown with a button to pass it on. The page also remembers accounts it has seen and takes one pasted in |
| A look-alike gateway could leave a route with a negative held-back amount, which passes the checks and makes every `forward` fail | The held-back amount must lie between what the account must keep and what it has. Offline test added |
| The new check on what sits at an invoice address does not close the look-alike case for lockboxes | Closed since, by the [proof that a lockbox was always this code](DESIGN.md#proof-that-a-lockbox-was-always-this-code). `npm run attacks` carries the attack out |
| Reading an account turned any failure to read its balance into zero, so one failed request could withdraw an address for good | Only "this account cannot hold the asset" counts as zero. A route's token is never asked anything unless it is the invoice's token |
| Dates were worked out at five seconds a ledger, which the network can change | The pace is read from the network, and the wording says the times are worked out from ledger numbers |
| An open tab that could not read went on offering the address | It withdraws by its own clock, and after five minutes without a reading |
| For an asset whose issuer approves each holder, only the account was checked, not the invoice's address | Both are |
| The retry when opening a route could give up on an account that was still good, and left little room for the gateway's own top-up | It gives up only when the account's signer is gone, keeps the signed transaction with the error, and allows two XLM more, returned when unused |

Not done: the reviewer suggested a second history source to cross-check the first; and noted that someone watching for the creating transaction can spoil an account by getting another transaction that names it into the ledger first. Both are described as [limits](LIMITS.md). What the reviewer could not verify: how Horizon decides which transactions name an account, and anything particular to Protocol 30.

## Sixth review: the proof of creation, and recording many at once

The [proof that a lockbox was always this code](DESIGN.md#proof-that-a-lockbox-was-always-this-code), `create_many` and the checks around them went to another reviewer, who worked on testnet and in a browser. `create_many` held: over 600 random lists it did exactly what the same calls of `create_invoice` do, and all of it or none. The proof held as well. What the page made of a missing one did not.

| Finding | What was done |
|---|---|
| A look-alike lockbox created by another account than the seller it names leaves the check of its creation without an answer, and the page took "could not be checked" as good enough. The address, the QR code and the way to pay were all there, with a caveat only for someone who had already connected a wallet. The reviewer built one and took the 10 XLM it was paid through the page | A check that could not be made counts as one that failed: no address, no QR code, no pay-in address and no button until all have been made and have passed. `npm run attacks` builds its look-alike that way now. `npm run invoice` ended with exit code 0 in the same case, and ends with 1 |
| The address was shown while the checks were still running, a tab switch in that time brought up the buttons as well, and a history server that never answered kept it so for good | One value says how far the checks have come, and everything that helps somebody pay depends on it. A history server has fifteen seconds to answer |
| The fee, and the archived entries a transaction pays to bring back, were taken from the server's simulation as they came. The reviewer had a lying server make a payment of 0.1 XLM cost 9.16 XLM in fees | A transaction that could cost more than 1 XLM is not prepared, or on the pages only after the person has said yes. What it can cost is shown before the wallet is asked |
| Errors were explained by which button was pressed and not by which contract had refused. Somebody else having collected first was shown as "This pay-in address has run out" | The explanation goes by the contract that raised the error, which the simulation reports |
| A history server that answered with something else, such as a login page, made a good invoice fail its check | That is no answer: the check is not made, and can be made again |
| Two messages were wrong. A seller with more than a thousand transactions was told that the creation was not among them, and an account at the limit of its trustline that it held too little | Each case has its own |
| A transaction was given up after ninety seconds while it could still go through for three and a half minutes more, so somebody who then paid again could pay twice | The page waits until it can no longer go through, and only then says so |

## Seventh review: the seller's desk

The desk, its module and `npm run collect` went to a reviewer who worked on testnet, in a model of the chain and with the page's own script. Most of it held. Refunds, collections, approvals and the rest did the same pressed twice, or in two tabs, as once. Some 1,300 random lives of a lockbox left right books, and nobody could be refunded twice. But the first finding is the most serious of all seven reviews. The contract did what it was told by the two people it requires, and the desk had misled them both.

| Finding | What was done |
|---|---|
| **One customer's money could be released to another customer's invoice.** The desk recognised the transfer that belongs to a `cover` by its sender. After a clawback of 1 that nobody had covered yet, the reviewer's contract sent 0.0000001 and called `cover` with 5,000 in the same transaction, and got all but 1 of that back. The desk listed 5,000 from the attacker as unexplained and suggested the attacker's own invoice, for 5,000. Two people who went along paid it with the 7,000 an honest customer had sent to the lockbox by mistake. Done on testnet | An event accounts for the last transfer before it in the same transaction, whatever senders and amounts say. `test/life.test.mjs`, "money that came for one invoice is never offered for another, whoever arranges the transaction it came in" is this attack |
| With a mistaken transfer and a collection of the same amount in one transaction, the desk offered the one that was booked already | The same rule |
| Unexplained money could stay hidden for good: after fifty transfers had been listed and released, when a browser first opened the desk while a proposal was waiting, and when the page read twice at the same time | What is released makes room, a proposal's transfer counts as found only once it has been, and there is one reading at a time. The desk says how much is still being looked for, how much came in transfers too small to list, and how much the network no longer remembers |
| A stranger's account with a route to an invoice showed its money as arrived. Once the stranger withdrew the approval, "Collect" and `npm run collect` failed at every try, with honest money waiting. A stranger's newer route hid a customer's real account | An account counts only if nothing can sign for it, and the desk looks at every one that was opened for an invoice, not only the newest, as long as the network remembers its opening: a week, or for good in a browser that has seen it |
| When the page redrew itself, the invoice picked for a transfer fell back to another one, "Approve" approved whatever was proposed by then, "Cancel" cancelled the invoice that had moved into its row, and "Put it back" took the amount missing by then from the wallet | A choice stays with its transfer, a button names what it does and does what it named, and a press needs a button that has stood still for 0.7 seconds |
| `0,125` was recorded as 125, and in a file with semicolons `1,250` as 1250 | Refused if it can be read two ways |
| A secret key pasted into the wrong column became a note, and went from there into the link for the customer | Refused wherever it is, and not repeated in the message |
| "Its issuer cannot freeze it or take it back" was shown for every asset whose issuer merely had not started to. The reviewer's issuer then did both | The desk says what the issuer does today and what it can start doing at any time. "Cannot" is kept for one that has given the power up |
| The treasury can never be changed, and was only asked whether it had a trustline. One with a limit of 10 passed, and so did one the issuer had frozen | The limit and the approval are read before the lockbox is opened. If the treasury becomes unable to receive later, the desk says so and why |
| "Ties out" could not come out false | It compares two sums [made separately](DESIGN.md#the-sellers-desk) |
| The second person was not told what the cited transfer had brought. A proposal of 4,000 that cited a transfer of 5 looked like any other | The desk puts all of that [beside the proposal](DESIGN.md#the-sellers-desk) |

The seventeen smaller findings are dealt with as well. A sheet without numbers, pasted a second time, was recorded a second time: rows that look like a recorded invoice are now pointed out. Closing a period in two tabs closed two. A lockbox whose opening was not answered was opened again as another. Money in a pay-in account whose time had run out vanished from the page without a word. A browser that keeps nothing did not say that the journal would be gone in a week. The largest invoice numbers the contract takes were refused or taken for others. One finding cannot be fixed in the desk, because the contract cannot see it either: a clawback followed by a stray transfer of the same size, before any call to the lockbox, shows as neither. It is described under [Clawback](DESIGN.md#clawback).

While fixing these I found one of my own. A treasury with no account was turned down for XLM as well, though XLM sent to an address with no account creates it, from 1 XLM up. That is now said only of smaller amounts.

## Eighth review: the whole project, from outside

A reviewer was asked to judge the project as somebody who is handed the repository for a quarter of an hour, with the hackathon's criteria and nothing else, and to try to break it as a user would. They ran most of the commands that need no Rust, and used both pages in a real browser. Eight of ten claims held. These did not, or were gaps no test had been written for:

| Finding | What was done |
|---|---|
| **The desk loses sight of invoices.** It counted from 1 until a hundred numbers were free, and picked up others from a week of events. With invoices numbered from 2026-0001, a week later, in another browser, it said there were none, while 205 test dollars waited at their addresses. `npm run collect` missed them too. Two tests even asserted it | The contract keeps the list of its invoices, and the desk reads it. `test/life.test.mjs`, "a browser that has never seen a lockbox finds every invoice and every proposal, however old and however many" |
| Proposals went out of sight the same way, while closing the period was refused because one was waiting | The contract lists the proposals that wait. A closed period, a receipt and the journal can be read at any time as well |
| Cancelling an invoice took no notice of money in its pay-in account. The customer's payment became a credit | What waits is passed on and collected first. If that pays the invoice off, nothing is cancelled |
| One request that timed out while the desk was opening ended the count at 200 of 250 invoices, without a word | The count comes from the contract, and the desk says how many it has not read yet |
| A customer's address may be one an exchange shares among its customers. A refund sent there without a memo is lost, and nobody was warned | The desk and the pages refuse such an address, going by the entry that [SEP-29](https://stellar.org/protocol/sep-29) has accounts carry, unless it comes with the customer's own number |
| The documents said that a seller's link carries the pay-in address. The desk's never did, and the desk could not make one | It makes one with a button, and the link carries it |
| No credit notes | There are now: see the next review |
| Once an invoice was paid another way, the buyer's open page ignored its pay-in address until it was loaded again | It goes on looking |
| The README was 56 KB, said why any of this matters on line 73, and listed first a way of paying that no page offers | It is one page, and starts with the problem |

## Ninth review: the contract, with credit notes and lists

The contract that answers the eighth review was read by another reviewer before it was deployed, with the host's source beside it.

| Finding | What was done |
|---|---|
| **`credit_note` let the seller's key take money out.** It paid from what the lockbox held for the treasury, to a customer the seller alone had chosen. Whoever stole the key could record an invoice in their own name, let a buyer pay it, and take the money with a credit note and a refund in one transaction | A credit is always paid by the seller's own wallet. What an invoice was paid goes to the treasury, whatever is credited later. `the_sellers_key_takes_nothing_out_of_a_lockbox` |
| An entry that somebody else posts between the moment a call is prepared and the moment it lands makes it fail. A stranger could do that to every call, with a speck of dust each time | The journal's open page moved into the contract's instance, always at its full length. Every call that the pages prepare names and pays for the next eight receipts if it writes one, and for the journal's page if that is nearly full. `npm run attacks` tries it on testnet. See [Calls prepared at the same moment](DESIGN.md#calls-prepared-at-the-same-moment) |
| What a credit note gives back of a payment by `pay` goes to the invoice's customer and not to the payer, against what the comment on `pay` promised | It still does, since the payer has paid for the customer. Both comments say so now, and no page offers `pay` |
| A credit note could not be signed so that a small payment landing first did not spoil it | The seller signs an upper limit, as in `cover`. What is not needed goes straight back |
| State did not say which transfer had backed a release; only events did | The receipt names it |
| Whoever called first after a quiet month paid a month's rent for the lockbox's code, some 29 XLM at the rates of that day, perhaps to take back 5 | Only the seller's own calls pay for the code. `only_the_seller_pays_for_the_code` |
| Some wrong versions of the contract would have passed the tests, one of them booking what was sent and not what arrived | A token that keeps a part of every transfer, and tests for the others |
| The tests could not see the second finding, because the SDK's emulated ledger does not hold a call to the records it named | A test now compares what a call writes with what the same call declared before others came first, and the network in memory that the pages are tested on counts written bytes as the real one does |
| Several comments that were no longer true | Corrected |

While carrying the second fix to testnet I found that it was not enough. The network counts every record that a call names for writing, whether the call touches it or not, so naming eight spare receipts without paying for their bytes made the very calls fail that it was meant to save. The network in memory had let them pass.

## Tenth review: the pages, when servers and people misbehave

The desk, both pages and the modules under them went to a reviewer who used them from programs, on the network in memory, and handed in a program for each fault. There were nine. None let anybody take money that was not theirs. The first two could leave a customer's money where nobody can move it, or have it paid twice.

| Finding | What was done |
|---|---|
| "Cancel" went ahead when what waited in the invoice's pay-in account could not be passed on just then. Once the route had ended, that money was out of everybody's reach | The desk passes it on and collects it first, and does not cancel if it cannot. Only money that nobody can ever move does not stop it. `test/life.test.mjs`, "an invoice is not cancelled while money for it could not be passed on, unless nobody ever can" |
| The buyer's page asked for the whole amount while money for the invoice waited in a pay-in account. It looked only at the account the gateway had named last, and anyone can have it name another | What waits is not asked for again, and the page finds every account that was given a route to the invoice in the last week. `test/pay-page.test.mjs`, "what has arrived at a pay-in address is not asked for again, whoever looks and whichever address the gateway names by now" |
| Making a pay-in account takes two signatures. Whoever declined the second had paid 2 XLM for an account that nobody can use, and so had whoever lost the answer to the first transaction | Both are signed before either is sent, and a lost answer does not end it. `test/desk-page.test.mjs`, "making a pay-in address costs nothing before both of its transactions are signed, and is not lost with an answer" |
| One wrong letter in a link's pay-in address, and the panel for paying from an exchange never came | The page says that the address was changed on its way, and shows the rest |
| The page asked every time whether the fee for opening a route was not too high, though it was the usual one | What it asks about goes by what such a call usually costs |
| The public server is several, and they are not equally far. What the slowest of them said was shown as how things stand: a payment that was gone again, an invoice that was missing | Every answer says which ledger it is from. One that is older than the newest heard so far is asked for again, in one place for every page and command (`inOrder` in [base.js](base.js)). `test/playground.test.mjs`, "whoever has just done something is not told how things were before" |
| What a server left out, a page of the journal or a receipt, was taken for something that is not there, and the sums were made without it | The contract says how many there are. If one is missing the desk says so and shows nothing |
| In a list from a spreadsheet, `1,000.00` in the column of numbers became invoice 100000, and `7,0` invoice 70 | Numbers are read the ways spreadsheets write them. `1.000`, which can be two, is refused |
| How long the lockbox is paid for was said without what the network had archived already | The desk and `npm run demo` say what is in the archive, and that the next call brings it back |

While fixing these I found a tenth. A contract can have itself given a route to somebody's invoice, and the desk then asked the network for that contract's account, which does not exist. One such call, by anybody, and no browser could open that lockbox's desk. Only ordinary accounts count now. `test/life.test.mjs`, "a contract that gives itself a route to an invoice does not keep the desk from working".

The random lives in `test/life.test.mjs` would have found several of these, had anything in them been paid through a pay-in account, or had any time passed. Now it is, and weeks do, and the servers take turns being behind.

**The documents** went to another reviewer at the same time, who held every statement in them against the code, the tests and testnet. Thirty-eight were wrong, out of date, or said more than anything shows. The most telling: that nobody is asked to pay twice, while the page did ask; that no address is shown before every check has passed, while `npm run invoice` printed one; that a refund carries its customer's number, by a test that never looked at the number; that only keys move money out of another entry's contract, where anyone can send it to the treasury; and what things cost, without saying that the rate for storage had more than halved within hours. Where the code was wrong it was changed. Where only the words were, the words were. And where nothing showed what was said, there is now a test that does, or it says so [at the end of AGENTS.md](../AGENTS.md#what-rests-on-the-authors-word).
