# Design notes

Why TieOut is built the way it is, what was tried and dropped, and what a review found.

## The constraint everything follows from

A Soroban contract is not called when someone transfers a token to it, and it cannot read events. So it cannot see the memo or the muxed ID on a plain transfer, even though the token's `transfer` event carries the ID. The first check made on testnet for this project confirmed that: a transfer to the lockbox's `W` address with ID 9007199254740993 emitted `to_muxed_id` in the token's event, and nothing reached the contract ([evidence/protocol-checks-2026-12-21.json](../evidence/protocol-checks-2026-12-21.json)).

To let a contract use that ID, the token would have to call the recipient on transfer, or the host would have to expose the events of the current transaction to contracts. Neither exists.

That leaves two ways to attribute a plain transfer:

1. Somebody off-chain reads the event and tells the contract. The first version of this design did that, with two of three observers attesting each transfer. It was dropped: the observers end up holding exactly the power the contract was meant to remove, and Mavalt had already built that shape.
2. The destination itself identifies the invoice. This is what TieOut does.

## One address per invoice, without deploying one contract per invoice

A contract address on Stellar is a hash of the network, the deployer and a salt. It is known before anything is deployed, and the Stellar asset contract will hold a balance for it. So the lockbox hands out, per invoice, the address it would deploy to with a salt derived from the invoice's terms, and deploys nothing until money is actually there.

```
salt = sha256(invoice[8] || amount[16] || has_id[1] || customer_id[8] || XDR(customer address))
```

Why the salt holds more than the invoice number:

- **Amount.** A seller cannot record a different amount for a number already quoted to a buyer and keep the same address.
- **Customer and customer number.** Money sent to an invoice address has no payer the contract can see, so the refund recipient has to be fixed in advance. Putting it in the address means the seller cannot change it after the buyer has paid, and a buyer can check it before paying.
- **`has_id`.** An ID of zero and no ID are different recipients.

Deployment happens inside `collect`, the first time an address holds a balance, so an unpaid invoice costs nothing beyond its own record.

### Who can pay such an address

A transfer to a contract address has to go through the asset's contract: a classic payment operation cannot name a `C` address as its destination. Any wallet or custodian that can submit that one contract call can pay an invoice address, and it needs no knowledge of TieOut to do it. Varial (called Freighter until October 2026) has done this from its own Send screen since version 5.23.1, and the invoice page asks it to sign exactly this call. Most exchanges and banks withdraw only to account addresses, with or without a memo, and cannot. The README lists this first among the limits, because it decides who the design is useful for now: buyers who hold their own keys, businesses paying from a treasury wallet or a custodian that supports contract calls, and other contracts.

A muxed contract address does not avoid this. CAP-84 says a muxed contract destination "can only originate from an invocation of the Stellar Asset Contract", so a payer who cannot make that call cannot pay a `W` address either.

### The invoice page

`docs/pay.html` is the buyer's side: one invoice, given a lockbox address and a number. It reads the terms from the lockbox, derives the address from them in the page and compares it with the lockbox's answer, compares the sha256 of the code running at the lockbox with the published file and the collector hash in the lockbox's configuration with the published collector, and checks that the token is one of Stellar's built-in asset contracts. The last one matters because the lockbox's constructor accepts any token contract: a lockbox running the published code could name a token whose `transfer` asks the payer's wallet for something else, such as a transfer of real XLM to a third party. If any comparison fails the page refuses to help pay, and takes the QR code and the copy button away. When it prepares a payment it also reads the authorisation the simulation asks for and refuses anything other than the one transfer with nothing nested in it.

What it still trusts: the lockbox address in the link, the RPC server it reads from, and three scripts from a CDN, each pinned to a version and to the sha384 of its bytes. What it cannot check is that the lockbox belongs to the seller the buyer means to pay: anyone can deploy the same code with a treasury of their own. The page says so, as the one check left to the buyer. Paying is one call to the token, `transfer(wallet, invoice address, amount)`, built and simulated in the page and signed by the wallet; the lockbox is not called. After any failure, and whenever the tab comes back into view, the page reads the invoice again, because someone else may have paid or collected in the meantime. The page warns when the connected wallet is not the refund recipient, because an overpayment goes back to the recipient the address commits to and not to whoever sent it. A note shown on the invoice comes from the link and is labelled as not on chain.

### Addresses for terms nobody recorded

The lockbox can compute an address for any terms, recorded or not, and the token will hold a balance at any of them. So a buyer who is given the wrong amount, or who pays before the seller has recorded the invoice, can send money to an address that no invoice owns. `collect` will never touch it, because `collect` works from recorded invoices.

`rescue(invoice, amount, customer, token)` is the way out. It derives the address from the terms it is given, deploys the collector there if needed, and sends whatever is there to the customer named in those terms. Anyone may call it. It cannot be aimed: the customer is an input to the address, so naming a different customer names a different address with nothing at it. The one case it refuses is the lockbox's own token at a recorded invoice's address with exactly those terms, which is a payment and is collected.

The same call returns a different token sent to a real invoice address by mistake. In both cases the lockbox passes on, in the same call, exactly what its own balance grew by, and its books do not change.

## The collector

The contract at an invoice address is 1.4 KB and has one function: send this address's whole balance of a token to the owner, callable only by the owner. The owner is the lockbox, set in the constructor at deployment.

Its code is identified by a hash stored when the lockbox is deployed, and the lockbox deploys exactly that hash. Two alternatives were considered and rejected:

- **Letting the seller pass the code at collection time**, or making the hash changeable, would let the seller swap in a collector that sends money elsewhere.
- **Pointing every invoice address at one shared, replaceable implementation** would save a little rent and add an owner who could replace the code under every address at once.

A fixed hash has neither problem. The cost is that a lockbox deployed with a hash for code that was never uploaded cannot collect until that exact code is uploaded; the money waits at the addresses meanwhile.

The lockbox does not trust the collector's return value. It measures its own balance before and after.

## Booking by balance change

`pay`, `collect` and `cover` book the difference in the lockbox's own balance across the transfer, never the amount requested or reported, and `rescue` passes on that difference and nothing else. A token that takes a fee on transfer is booked at what arrived.

Every state-changing call starts by comparing the balance with the books:

- more than expected: the difference is parked, with a journal entry;
- less than expected: the difference is a shortfall, with a journal entry.

This is why dust cannot block anything and why the money rule holds at every call boundary rather than only when nobody has interfered.

## What cannot be attributed needs two keys

Money sent to the lockbox's own address, with or without a muxed ID, cannot be tied to an invoice by anything the contract can see. It is parked. Releasing it takes a proposal by the maker and approval by a different key; the constructor refuses a lockbox whose maker and checker are the same.

Restrictions on a release, and why:

- **Capped at what the invoice still owes.** A release that created a credit would be refundable to the invoice's customer, which would let maker and checker pay parked money out to an address of their choosing by recording an invoice for it.
- **Evidence is cited, not verified.** The proposal names a transaction hash and index. The contract cannot check them; they are there so the checker and an auditor can. The first amount approved against a transfer is taken as its size. If the invoice owed less than that, the part that went back to parked can be released later under the same evidence, and nothing beyond it.
- **The checker approves terms, not a slot.** `approve` names the invoice and amount being approved and does nothing if the stored proposal differs. Without that, a maker could withdraw a proposal the checker had reviewed and put a different one in its place before the approval landed.
- **The maker can withdraw.** Otherwise a lost checker key would leave money reserved, and a period could never close.

## Clawback

Regulated assets on Stellar can be clawed back by their issuer, including from a contract. The contract cannot stop that. What it can do is refuse to pretend it did not happen:

- the missing amount is recorded as `shortfall` with a journal entry and an event;
- `sweep`, `refund` and `close` fail while it is above zero, so the loss is not passed on to whichever customer asks for a refund last;
- only `cover`, a signed payment, clears it. `cover` pulls exactly the amount its payer signed for and sends straight back whatever is more than the shortfall, so it cannot be made to fail by someone covering a little first. A plain transfer to the lockbox is parked like any other.

An earlier version let any incoming transfer fill the gap silently. A customer who mis-sent money during a shortfall would have funded the clawback and lost the chance to have the payment released to an invoice. The first review below caught it.

One thing remains, and it is a property of contracts on Stellar rather than of this one. The contract sees its balance only when it is called, and a call that fails leaves no trace. So a clawback is booked by the next call that succeeds, and until then a stray transfer of the same size would cancel it out: the contract would see no change at all. `sweep`, `refund` and `close` fail during a shortfall and so cannot be the call that books it; any other call can, and `park` exists for exactly this, takes no arguments and can be called by anyone. `status` reports the gap at any time without booking it. A test pins this behaviour down so that it cannot change unnoticed.

## The journal hash

```
next = sha256(previous[32] || entry[8] || kind[1] || reference[8] || amount[16] || applied[16])
```

Fixed-width big-endian fields, so there is one encoding and no parser. `applied` is the part of a receipt that went to its invoice. With it in the hash, the journal alone determines applied, credits, parked, shortfall and swept; without it, paying an invoice and paying a cancelled invoice hashed the same while booking differently.

Recording and cancelling an invoice, and proposing and rejecting a release, are events but not journal entries. They move no money, and a period cannot close while a proposal is open. For the same reason the journal determines parked and reserved money together, not separately; with no proposal open they are one number.

## No upgrade, no admin

There is no function that changes the seller, treasury, token, maker, checker or collector code, and none that replaces the contract's code. Anyone reading the contract once knows what it can do for good. The price is that a bug is fixed by deploying a new lockbox and moving to it.

## Storage lifetime

Stored entries on Stellar pay rent and are archived when their lifetime runs out. Each call tops up the entries it touches, and the contract instance, to 30 days once they fall below 29. A call therefore pays for the time since the previous one, and nothing more.

Extending to the network maximum on every call was tried first and cost about 475 XLM for one call on testnet, because the lifetime of the contract's code is extended with its instance.

Archived entries are not lost. The network restores them in the next transaction that needs them. Refund request numbers and used evidence are stored the same way, so an archived one still blocks reuse. A test moves the ledger forward twenty days and checks that the next call tops up the lockbox, the invoice and the collector it touches.

## Independent reviews

### First review

Before the first deployment the contracts were given to a separate AI reviewer with the code and no explanation of intent beyond the rules above. It found no call sequence that moves the lockbox's token anywhere except the treasury or a recorded refund recipient, including with a hostile token passed to `rescue`. It did find these, all fixed:

| Finding | Fix |
|---|---|
| Refund request numbers were shared across receipts, so anyone holding one unit of credit could use up a number and make someone else's refund fail | Request numbers belong to their receipt |
| The journal hash did not cover how a receipt was split between invoice and credit | `applied` is hashed |
| A shortfall silently absorbed later stray money and left no record | Shortfall is stored and journalled; only `cover` clears it |
| A one-unit payment to an invoice made a pending release fail for good | Approval applies up to what is owed and returns the rest to parked |
| Only the checker could clear a proposal | The maker can withdraw |
| Approval published no event naming the evidence used | `Approved` event |

The first five each have a test named for what it prevents.

### Second review

After that deployment the contracts went to a second reviewer, again with the code and the rules and nothing else. It also found no way to move the lockbox's token anywhere but the treasury or a recorded refund recipient. It found the following. Each one that was fixed has a test in [review.rs](../contracts/tieout/src/test/review.rs).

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
| A clawback seen only by calls that fail is not booked, and a stray transfer can cancel it out meanwhile | Not fixable in a contract; documented under Clawback above and pinned by a test |
| Whether ten first-time collections fit in one transaction was untested | Measured in a test, and done in one testnet transaction by `npm run playground -- --batch` |
| A buyer checking an address was not told to check the lockbox's token and collector code too | The README says what to check, and why |
| The offline scripts read an empty customer number as zero and wrapped out-of-range integers | They refuse both |

### Third review

The fixes above were then reviewed by a third reviewer, given the old and new code side by side. It confirmed each fix from the code, traced what the network does when a collector's storage has been archived, and found no way to steal, redirect or misbook money. It found these:

| Finding | What was done |
|---|---|
| The first fix to `cover` reduced the amount before calling the token. The payer's signature covers a transfer of the amount they named, so on a real network the reduced transfer would have been refused and the call would still have failed. Tests with mocked signatures passed anyway | `cover` pulls the signed amount and returns the excess. A test signs exactly `cover` and its transfer and nothing else |
| Receipt numbers are storage keys. A transaction lists the entries it will touch when it is simulated, so if another receipt lands first, a payment or collection simulated earlier fails and has to be simulated again | The scripts and the page do that automatically, up to three times. Listed in the README's limits: a contract call can be delayed this way, never redirected |
| The random test's money-rule assertion was true by construction | It now compares the token's own balance with the model's books |
| The hostile-token tests never reached the lockbox's own outgoing call | A fourth hostile mode waits for that call and tries to take what the lockbox holds |
| The random test never asked for too large a refund, never had the recipient ask, never reused a request number, and accepted any error for a changed proposal | It does all four, and checks the exact error |
| An invoice's `collector` flag was wrong if its address had been emptied by `rescue` before the invoice was recorded | Set from the address when the invoice is recorded |
| To split one stray transfer across two invoices, the first proposal has to name the whole transfer | Documented on `propose`; not a safety matter |
| Before an invoice is recorded, money at its address can be taken back by anyone on the buyer's behalf, or turned into a payment by the seller recording exactly those terms | Documented on `rescue`. Either way it reaches only the books or the customer the address names |

None of the three reviews is an audit.

### Fourth review: the invoice page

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

## Left out on purpose

- **Returning parked money to its sender.** The contract does not know the sender. Adding a sender argument supplied by the maker would turn the release path into a way to pay parked money to any address.
- **Rescuing a wrong token sent to the lockbox itself.** There is no customer it could safely go to.
- **A relayer that lets exchanges pay.** An account address that forwards to invoice addresses would need someone to read memos and decide where money goes, which is the off-chain matcher this design exists to remove.
- **Signing the close with a second scheme, publishing to a contract registry, invoice documents, wallet integration.** None changes what the contract guarantees.
