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

A transfer to a contract address has to go through the asset's contract: a classic payment operation cannot name a `C` address as its destination. Any wallet or custodian that can submit that one contract call can pay an invoice address, and it needs no knowledge of TieOut to do it. Varial (called Freighter until October 2026) has done this from its own Send screen since version 5.23.1, and the invoice page asks it to sign exactly this call. Most exchanges and banks withdraw only to account addresses, with or without a memo, and cannot. For them there is the pay-in account, described next.

A muxed contract address does not avoid this. CAP-84 says a muxed contract destination "can only originate from an invocation of the Stellar Asset Contract", so a payer who cannot make that call cannot pay a `W` address either.

### Pay-in accounts: an ordinary payment that can only end up at one invoice

For most of this project the exchange case was written down as a limit, on the reasoning that an account address which forwards to invoices needs someone to hold its key and decide where each payment goes. That is true of one shared deposit account with memos. It is not true of one account per invoice, if the account can be left with no key at all and still have its money moved, to one fixed place, by a contract.

Stellar has the pieces. An account can give up its own key. A transaction's hash can be a signer, good for that one transaction. And the built-in asset contract lets an account approve a spender, after which the spender can move the account's balance with no further signature from it. So:

1. **Lock.** One classic transaction, paid for by whoever wants the account, creates it, adds a trustline if the invoice's token is not XLM, and sets options: master weight zero, and one signer, the hash of the transaction in step 2. The new account's key signs this transaction for its own operations and is then discarded. From here on only the transaction with that hash can act for the account.
2. **Open.** That transaction calls `open(account, token, to, expires)` on the gateway. The gateway requires the account's authorisation, has the account approve the gateway itself as spender until `expires`, and writes the route `account -> to`. It refuses if the account already has a route. The transaction is the account's own, so its fee is paid by wrapping it in a fee bump from another account. Applying it removes the hash from the account's signers. The account now has none.
3. **Forward.** `forward(account)` takes no destination. It reads the route and moves everything above the balance the account had when it was opened (for XLM that is the 1.5 XLM the account was created with, half an XLM more than the reserve it must keep) to the route's destination with `transfer_from`. Anyone may call it, any number of times.

The transaction in step 2 has to exist, and be hashed, before the account does, and the network cannot simulate a call from an account that does not exist. So the call is simulated for an account that does exist, the funder when the token is XLM and the asset's issuer otherwise, since an issuer can always approve and be asked its balance. That account's key is then replaced by the new account's everywhere it appears in the result, and the new account's own trustline is added to what the call may read; the resources are padded, because if this one transaction fails the account can never be opened. Its sequence number has the same problem, since an account's first sequence number depends on the ledger that creates it. It is set to 2^62, with the precondition that it may follow any lower number.

**Why a payer can rely on it, and how they check.** Four of the five checks read current state: the account's master weight and signers, the route, the gateway's code hash, and the route's remaining life. They are not enough. An account could be created normally, approve a second spender with its own key, and only then open a route and switch its key off. Its ledger entry and its route would be exactly those of a real pay-in account, and the second spender could take whatever is sent to it. Nothing in current state shows the earlier approval, because approvals are stored per spender and cannot be listed.

So the fifth check reads history. The first transaction that ever involved the account must be exactly: create it, optionally a trustline for the invoice's asset, and one set-options operation by the account that sets master weight zero and adds one transaction hash as signer. A new account has no signer but its own key, so after that transaction the only thing that could ever be authorised in its name is the transaction with that hash. The page fetches it, hashes it to confirm it is the one named, and checks that it is the account's own single call of `open` on the gateway for this account, token and destination, and that the authorisation it carries covers that call and one approval inside it, of the gateway as spender, and nothing more.

The authorisation matters because the code check says what runs at the gateway's address today. A contract can replace its own code, so a look-alike could have approved a thief as well when `open` ran and become the published gateway afterwards. Whatever ran there then, the account's name was good only for what the transaction listed, and the published code, which is what runs there now, has no way to change itself again. That settles who can spend. It does not settle what the earlier code wrote into the contract's own storage, which the published code goes on to trust, so the route it left is checked field by field: token, destination, an end that matches the approval's, a record kept as long as the route says, and a held-back amount between what the account must keep and what it has. A second review found the last of these missing: a held-back amount of minus one makes every `forward` ask for more than there is. The invoice page takes its gateway from the site it is served from, never from a link, so none of this is reachable through it; the checks are written for a gateway nobody vouches for all the same. The invoice's own checks have the same limit and do not fully escape it. They look at what sits at an invoice address now as well as at what the lockbox would deploy there. But a lockbox that once ran other code could have put a contract at the address that approved a spender and then became the published collector, and no reading of current state shows that. Closing it would take proof that the lockbox was created with the published code, which the page does not have. The party who could do this is whoever deployed the lockbox, which is why the check that the lockbox is the seller's is left to the buyer and said to be. And "runs the published code" means the contract's own instance names that code's hash. Since Protocol 30 an instance can instead name an entry that another contract owns and can rewrite; the checks treat such a contract as running no known code. The history comes from a Horizon server; what the page trusts it for is which transaction was first, and it verifies everything else on the bytes. That trust is real: a server that lied, or one that had dropped old records, could present a second life of an account as its first, after an approval given in the first. The page therefore accepts the answer only from a server whose records reach back at least as far as an approval can live, about 180 days (on a network younger than that, to within its first 1,024 ledgers, which leaves that first hour and a half unexamined). If the server cannot be asked, or does not go back far enough, the check is reported as not made and the address is not shown. `test/payin.test.mjs` runs seventeen wrong creating transactions and sixteen wrong opening ones past this check, and `npm run playground` builds the rigged account on testnet and shows both that the check fails and that the money sent to it is taken.

**What the gateway stores, and what it costs.** The route and a pointer from a destination to the newest account with a route to it are in temporary storage, given exactly the life of the approval. A first version kept them in persistent storage and listed every account per destination; opening one route for 180 days then cost 1.74 XLM on testnet, most of it rent. Temporary entries cost half as much and need no restoring, and nothing is lost by letting a route disappear when its approval does: the account cannot sign, so it cannot open another. Anyone can pay to keep any stored entry alive, so `forward` also compares the ledger with `expires` and does not rely on the entry being gone. The gateway's own code and instance are persistent and pay rent like any contract's, at a much higher rate than a route does: in the first run that measured it, the route opening that happened to top the code up from 7 days to 30 paid 15 XLM for that alone. So only `open` tops it up, to 30 days, which in steady use is the rent for the days since the last route was opened; `forward` never does, so that what anyone can call costs the same whenever they call it; and in the recorded run the deployer pays for 90 days up front. If nobody opens a route or pays for 30 days the code is archived. That loses nothing: an archived entry is restored by the next transaction that names it, which pays for that.

The pointer is a convenience for finding an invoice's pay-in address from its page. Anyone can overwrite it by opening a route of their own to the same invoice, which costs them an account; the page checks whatever it finds there, and a seller's link can carry the address instead.

**What was considered and left out.**

- *One shared account with memos.* Needs a key holder who reads memos. This is the design the note at the end of this file used to rule out.
- *Sponsoring the account's reserve*, so that nothing is locked in it. The sponsor can revoke, which would push the reserve onto the account while a payment is sitting in it and make that payment impossible to forward in full.
- *A second prepared transaction that merges the account away after the route ends*, returning the reserve and making late payments bounce. A merge sends the whole balance to the merge destination, which would be the funder, so a payment arriving late would go to the seller outside the books. Left out; the reserve is lost.
- *Renewing a route.* Would need further prepared transactions, each a signer costing reserve. An invoice that is still unpaid after its route ends can be given a new pay-in account.

**What it does not do.** Whatever is in the account when `expires` passes stays there for good, whether it came late or came in time and was not passed on. So does any asset other than the route's, and anything that arrives between the two transactions that set the account up. The page shows the address only once the route is open, asks for payment three days before the route ends and shows that time, and stops offering the address a day before that; it reads the account again every ten seconds while the tab is in view, and withdraws the address by its own clock if it cannot read, so an open tab stops offering it too. A payment has to be passed on by someone, and the page shows money waiting in any pay-in account it knows of for the invoice, with the button to pass it on, whatever the checks say about that account: an account can stop being fit to offer, in its last four days or because the history server is down, while it holds money that can still only go to the invoice. An issuer's freeze or clawback reaches a pay-in account like any other. Someone who watches for the creating transaction can get another transaction that names the account into the ledger first, after which the account fails the history check for good; that costs them a fee, loses nobody any money, and the seller makes another. Nothing forwards by itself: someone has to call `forward` and `collect`, though anyone can, and the page does both from one button. And it has been run with classic payments from ordinary testnet accounts, not with an exchange.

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

### Fifth review: pay-in accounts

The gateway, `docs/payin.js` and the page's pay-in panel were given to a reviewer with the rules they are meant to keep and no opinion of mine on whether they do. The gateway contract held: the reviewer found no call sequence that moves an account's money anywhere but its route's destination. The checks did not.

| Finding | What was done |
|---|---|
| The checks could be passed by an account whose money a thief could take. A link could name a different gateway. A look-alike contract there approves the gateway and a thief when `open` runs, then replaces its own code with the published gateway's. The code check passes, because it reads today's code, and the history check passed, because it looked at the call and not at what the call authorised | The history check now requires the opening transaction to be the account's own, with one authorisation covering `open` and a single approval of the gateway for everything until the route's last ledger, and nothing else. A link can no longer name a gateway. The route's held-back amount is checked against the account's balance and reserve, and the route's end is the earlier of what it says and how long its record is kept. Ten offline cases cover the authorisation, and `npm run playground` builds the look-alike on testnet (`contracts/lookalike`): the page's code refuses to make an account through it, an account made anyway fails this one check and no other, and the thief does take the money sent to it |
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
| The new check on what sits at an invoice address does not close the look-alike case for lockboxes | Not closed. The documents now say what the check covers and what it does not |
| Reading an account turned any failure to read its balance into zero, so one failed request could withdraw an address for good | Only "this account cannot hold the asset" counts as zero. A route's token is never asked anything unless it is the invoice's token |
| Dates were worked out at five seconds a ledger, which the network can change | The pace is read from the network, and the wording says the times are worked out from ledger numbers |
| An open tab that could not read went on offering the address | It withdraws by its own clock, and after five minutes without a reading |
| For an asset whose issuer approves each holder, only the account was checked, not the invoice's address | Both are |
| The retry when opening a route could give up on an account that was still good, and left little room for the gateway's own top-up | It gives up only when the account's signer is gone, keeps the signed transaction with the error, and allows two XLM more, returned when unused |

Not done: the reviewer suggested a second history source to cross-check the first; and noted that someone watching for the creating transaction can spoil an account by getting another transaction that names it into the ledger first. Both are described above as limits. What the reviewer could not verify: how Horizon decides which transactions name an account, and anything particular to Protocol 30.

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
- **A shared deposit account for exchanges.** One account address that takes every exchange payment would need someone to read memos and decide where money goes, which is the off-chain matcher this design exists to remove. What was built is one keyless account per invoice; see "Pay-in accounts" above. Until 21 December 2026 this note ruled the whole idea out, which was wrong.
- **Signing the close with a second scheme, publishing to a contract registry, invoice documents, wallet integration.** None changes what the contract guarantees.
