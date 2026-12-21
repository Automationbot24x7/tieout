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

## The collector

The contract at an invoice address is 1.4 KB and has one function: send this address's whole balance of a token to the owner, callable only by the owner. The owner is the lockbox, set in the constructor at deployment.

Its code is identified by a hash stored when the lockbox is deployed, and the lockbox deploys exactly that hash. Two alternatives were considered and rejected:

- **Letting the seller pass the code at collection time**, or making the hash changeable, would let the seller swap in a collector that sends money elsewhere.
- **Pointing every invoice address at one shared, replaceable implementation** would save a little rent and add an owner who could replace the code under every address at once.

A fixed hash has neither problem. The cost is that a lockbox deployed with a hash for code that was never uploaded cannot collect until that exact code is uploaded; the money waits at the addresses meanwhile.

The lockbox does not trust the collector's return value. It measures its own balance before and after.

## Booking by balance change

`pay`, `collect`, `cover` and `rescue` all book the difference in the lockbox's own balance across the transfer, never the amount requested or reported. A token that takes a fee on transfer is booked at what arrived.

Every state-changing call starts by comparing the balance with the books:

- more than expected: the difference is parked, with a journal entry;
- less than expected: the difference is a shortfall, with a journal entry.

This is why dust cannot block anything and why the money rule holds at every call boundary rather than only when nobody has interfered.

## What cannot be attributed needs two keys

Money sent to the lockbox's own address, with or without a muxed ID, cannot be tied to an invoice by anything the contract can see. It is parked. Releasing it takes a proposal by the maker and approval by a different key; the constructor refuses a lockbox whose maker and checker are the same.

Restrictions on a release, and why:

- **Capped at what the invoice still owes.** A release that created a credit would be refundable to the invoice's customer, which would let maker and checker pay parked money out to an address of their choosing by recording an invoice for it.
- **Evidence is cited, not verified.** The proposal names a transaction hash and index. The contract cannot check them; they are there so the checker and an auditor can. Each can be used for one approved release.
- **The maker can withdraw.** Otherwise a lost checker key would leave money reserved, and a period could never close.

## Clawback

Regulated assets on Stellar can be clawed back by their issuer, including from a contract. The contract cannot stop that. What it can do is refuse to pretend it did not happen:

- the missing amount is recorded as `shortfall` with a journal entry and an event;
- `sweep`, `refund` and `close` fail while it is above zero, so the loss is not passed on to whichever customer asks for a refund last;
- only `cover`, a signed payment of at most the missing amount, clears it. A plain transfer to the lockbox is parked like any other.

An earlier version let any incoming transfer fill the gap silently. A customer who mis-sent money during a shortfall would have funded the clawback and lost the chance to have the payment released to an invoice. The review below caught it.

One thing remains: a stray transfer and a clawback that both land between two calls offset each other, because the contract only ever sees one number.

## The journal hash

```
next = sha256(previous[32] || entry[8] || kind[1] || reference[8] || amount[16] || applied[16])
```

Fixed-width big-endian fields, so there is one encoding and no parser. `applied` is the part of a receipt that went to its invoice. With it in the hash, the journal alone determines applied, credits, parked, shortfall and swept; without it, paying an invoice and paying a cancelled invoice hashed the same while booking differently.

Recording and cancelling an invoice, and proposing and rejecting a release, are events but not journal entries. They move no money, and a period cannot close while a proposal is open.

## No upgrade, no admin

There is no function that changes the seller, treasury, token, maker, checker or collector code, and none that replaces the contract's code. Anyone reading the contract once knows what it can do for good. The price is that a bug is fixed by deploying a new lockbox and moving to it.

## Storage lifetime

Stored entries on Stellar pay rent and are archived when their lifetime runs out. Each call tops up the entries it touches, and the contract instance, to 30 days once they fall below 29. A call therefore pays for the time since the previous one, and nothing more.

Extending to the network maximum on every call was tried first and cost about 475 XLM for one call on testnet, because the lifetime of the contract's code is extended with its instance.

Archived entries are not lost. The network restores them in the next transaction that needs them. Refund request numbers and used evidence are stored the same way, so an archived one still blocks reuse.

## Independent review

Before the final deployment the contracts were given to a separate AI reviewer with the code and no explanation of intent beyond the rules above. It found no call sequence that moves the lockbox's token anywhere except the treasury or a recorded refund recipient, including with a hostile token passed to `rescue`. It did find these, all fixed:

| Finding | Fix |
|---|---|
| Refund request numbers were shared across receipts, so anyone holding one unit of credit could use up a number and make someone else's refund fail | Request numbers belong to their receipt |
| The journal hash did not cover how a receipt was split between invoice and credit | `applied` is hashed |
| A shortfall silently absorbed later stray money and left no record | Shortfall is stored and journalled; only `cover` clears it |
| A one-unit payment to an invoice made a pending release fail for good | Approval applies up to what is owed and returns the rest to parked |
| Only the checker could clear a proposal | The maker can withdraw |
| Approval published no event naming the evidence used | `Approved` event |

The first five each have a test named for what it prevents. The review is not an audit.

## Left out on purpose

- **Returning parked money to its sender.** The contract does not know the sender. Adding a sender argument supplied by the maker would turn the release path into a way to pay parked money to any address.
- **Rescuing a wrong token sent to the lockbox itself.** There is no customer it could safely go to.
- **Signing the close with a second scheme, publishing to a contract registry, a buyer-facing interface.** None changes what the contract guarantees.
