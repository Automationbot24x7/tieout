# The recorded run on Stellar testnet

Made by `npm run fresh`, which runs the whole story from new accounts and writes this file. Recorded 2026-12-23: 44 transactions, 26 refused attempts, 39 checks.
The transactions and the refused attempts are in [evidence/testnet.json](../evidence/testnet.json) and on the [front page](index.html), each transaction with its link. 23 of the refused attempts never became one: the server that tried them out turned them down, as it does for any wallet.
`npm run demo` compares the live lockbox with that record, without keys, in about ten seconds.

## Where it is

| What | Where |
|---|---|
| Lockbox | [`CA4JU5BMJYMNCQBB2CCNDPQ6HQARDKYDZTCGBAR56AYBNR47ORMVA7H4`](https://stellar.expert/explorer/testnet/contract/CA4JU5BMJYMNCQBB2CCNDPQ6HQARDKYDZTCGBAR56AYBNR47ORMVA7H4), created [here](https://stellar.expert/explorer/testnet/tx/34fd46322e00dc9d86d299ef62cdc09fadf8748ec4f6420ed9a3072a9c669687) |
| Test dollar (TUSD) | [`CDWO6DP4JENJMUSTPPMMSQDIPISHC2TLWBWS547QISXFBYKYHK3ZUZO2`](https://stellar.expert/explorer/testnet/contract/CDWO6DP4JENJMUSTPPMMSQDIPISHC2TLWBWS547QISXFBYKYHK3ZUZO2) |
| Gateway for pay-in accounts | [`CBUYJGWT2VWCMWIRMFBDIOZBCIS6LNMGC6IGMBXI2RCHM6TJVBUDPSWF`](https://stellar.expert/explorer/testnet/contract/CBUYJGWT2VWCMWIRMFBDIOZBCIS6LNMGC6IGMBXI2RCHM6TJVBUDPSWF) |
| Pay-in account of invoice 7 | [`GDG3CULG4XFCOMA7YDIYV3ZD2MEKBVC23UB7KJFM3YPK44MJZEIIFKGL`](https://stellar.expert/explorer/testnet/account/GDG3CULG4XFCOMA7YDIYV3ZD2MEKBVC23UB7KJFM3YPK44MJZEIIFKGL) |
| Pooled payer, a stand-in for a wallet that holds many customers' money | [`CCGNIWIGMB6YKS7EYL4TPOAUS7PDXLOJUWMVQHMWY4QLWMALAKANKYWX`](https://stellar.expert/explorer/testnet/contract/CCGNIWIGMB6YKS7EYL4TPOAUS7PDXLOJUWMVQHMWY4QLWMALAKANKYWX) |
| Lockbox code, sha256 of `wasm/tieout.wasm` | `06db9060d3930b5ddafb7e3cb3f090c534e24b83fdc3852bc895923462d76f7b` |
| Collector code, sha256 of `wasm/collector.wasm` | `1c75ba99bb0fd169703308ad775301433460b0169b22ef9c8ad30ae27341e2d4` |
| Gateway code, sha256 of `wasm/gateway.wasm` | `a00bfbd4b66affe311f246ba2531b18e37ac44c9a1219bae5824b1c3857af074` |
| Storage paid until | ledger 9343416, about 170 days after the run |

## The transactions behind the main claims

- [A plain transfer of 500 TUSD to an invoice's address, with nothing deployed there](https://stellar.expert/explorer/testnet/tx/2e3380e2274732bf5d223d41e43c0c7ea05fafae163c73fd82f266057c5ab970), then [a stranger collects it](https://stellar.expert/explorer/testnet/tx/df29258301dc876775411042230d8bec03ecc4dd2f0a6cdb0258fdd584f07313) into the right invoice, with no signature from seller or buyer. [A second part payment to an address](https://stellar.expert/explorer/testnet/tx/f7cc2d15d83fe3a91b8d05e5e3a96be2049ea25924c9166e45dad54bb5d94033) is collected through the collector already there.
- [One classic payment of 150 TUSD, the kind an exchange sends](https://stellar.expert/explorer/testnet/tx/af78823b64797c85cab2fdfd8a6969a80f3f905ce0c6988de24fb356fdb33a35), to an ordinary account that was [created with its key switched off](https://stellar.expert/explorer/testnet/tx/db06f081bf81b3c4df20275bf425e5a1829adcf434719da21c9dda3e069d67f5) and [given one route](https://stellar.expert/explorer/testnet/tx/6d1523163e33025c1e2a11181788d113d5d656866c0d7f4316341166d63ad1bb): [a stranger forwards it](https://stellar.expert/explorer/testnet/tx/d4c6e61e6c33badf8a499731886f5179c768b3ae582aaf5aa7bbd0a369675ad0) to the invoice's address and [a stranger collects it](https://stellar.expert/explorer/testnet/tx/0714f764490d038f1977706dd290472e3dd8070c69c0371d1ff8ec14febda085). The payer called no contract, and nobody signed for the account. (The account opened its route by a transaction of its own, whose fee another account paid with one around it. The link is to the outer one; the checks on a pay-in account name the inner one by its own hash.)
- [Two invoices recorded with one signature](https://stellar.expert/explorer/testnet/tx/206d62c4429d457fa1037dd633939bd400e41d14571370a76a1c0f76257a7ee1), all of the list or none of it.
- [A credit note on an invoice nobody has paid](https://stellar.expert/explorer/testnet/tx/f777ff1b775227c5900a68e40b6ef56edc51fd0a74b685fcd9194201d95d454b) makes less of it due. [One on an invoice that was paid](https://stellar.expert/explorer/testnet/tx/c9c6bdbdc3c939b9d355b1a505767dfa73812f3970623806bdaf6be040691826) is paid by the seller's own wallet, and is owed to the customer.
- [The wrong currency sent to an invoice's address](https://stellar.expert/explorer/testnet/tx/a1207ce64e9c74c83787c6ff7de5c82defe3a2e9f5d1fb687c9ec67bdcf3c471) goes back to that invoice's customer, and [sent to the lockbox itself](https://stellar.expert/explorer/testnet/tx/84b538d171807fe713a2d0512616d3e5f6bb47f01213a34f81aa9dc0cfe0f867) it goes to the treasury. Anyone can do either; nobody can redirect it.
- [Money sent to an address for an invoice the seller never recorded](https://stellar.expert/explorer/testnet/tx/69547f4acfde9f8679d73d66c57017adc9a03fdd9668a9a3a6b88308759ab10a) goes back to the customer that address was derived for.
- [A pooled contract overpays for one of its customers](https://stellar.expert/explorer/testnet/tx/789669276fe86ae456d89050c2969822844c62a4c7af2a4d0a92562c4d934b3c), and [the refund](https://stellar.expert/explorer/testnet/tx/78dcebc7da2d661b90cebeeb570580ebab9b6e0a2d9a1bc13c34b0d48021323f) lands at the pool's address carrying that customer's 64-bit number.
- [Money sent to the lockbox itself](https://stellar.expert/explorer/testnet/tx/273066cd9ba6f656e8c7a81b6b5e15a97570209c1f5d619a278dee8789cd44cc) is parked until [the maker proposes](https://stellar.expert/explorer/testnet/tx/583e9c43f51599cd8d82c21bcad3a94bf2cf6e6236a05ee44058e44721dfb5f6) what it paid and [a different key approves](https://stellar.expert/explorer/testnet/tx/49fdcd1507013300b04ec0f6f03de6d09554d0d5d0ad15cfb5dcbcb21610e081).
- [The issuer claws money back](https://stellar.expert/explorer/testnet/tx/bbfc873571129b868cf6bb3b1d153d1d29644231d16df40fd9f15ba74caadde0). Nothing can leave until [the shortfall is covered](https://stellar.expert/explorer/testnet/tx/b15b4443ddbbeeb8c5cb9a1232f473c526bd277d11313175ee0d7cc138a7b944).
- [The seller closes the period](https://stellar.expert/explorer/testnet/tx/e4ef5729d6581f36fef70361ae9e999b3763c73e7bf4f2b8bcf3ebeebf91d6ed), though somebody sent the lockbox dust after that was signed and before it was sent. The contract stores a snapshot with the journal's hash, `5b70d37748b2bcf2c741f6352a1325a57dd61336e0e4c239db96baec64c2341e`.
- Refused on chain, with a failed transaction to show for it: [a stranger calls the collector directly to divert the money](https://stellar.expert/explorer/testnet/tx/4b9d65a49ccb855798a633883ca83bcaa6f2a9571682b95331d90d43e5643b70); [a stranger writes one](https://stellar.expert/explorer/testnet/tx/594421c6b479a516271a2bc9c45ad3af2b56699fd2cd49693d96d9cae8daa7ed); [maker approves the maker's own proposal](https://stellar.expert/explorer/testnet/tx/af8ebf40766b5d5eeb8da315a4f5a3cac2376982c5452910928e1a3c6ea8390f).

## What each call cost

Network fees charged in that run, in XLM. Most of what a contract call costs is rent for the storage it creates or tops up. The rate for that moves with how much the whole network stores, from hour to hour: another day the same calls cost more or less. What they would cost on the real network at this moment, `npm run mainnet` works out.

| Call | Fee (XLM) |
|---|---|
| Record an invoice | 0.0358 |
| Record two invoices in one call | 0.0807 |
| Plain transfer to an invoice's address (the token's fee, paid by the buyer) | 0.0215 |
| Collect, the first time (deploys the collector) | 0.0544 |
| Collect again from the same address | 0.0378 |
| Create a pay-in account and lock it (plus 2 XLM that stay in the account, 1.5 if the token is XLM) | 0.00003 |
| Open its route for 90 days | 0.1159 |
| Classic payment to a pay-in account (paid by the payer) | 0.00001 |
| Forward from a pay-in account to the invoice's address | 0.0218 |
| Pay by calling the lockbox | 0.0581 |
| The same from a pooled contract | 0.0376 |
| Refund a credit | 0.0163 |
| Write a credit note, nothing to give back | 0.0008 |
| Write one that gives money back | 0.0376 |
| Cancel an invoice | 0.0015 |
| Send a wrong currency back to the customer | 0.0390 |
| Send a wrong currency on to the treasury | 0.0011 |
| Send back money paid to an unrecorded invoice's address | 0.0179 |
| Propose a release | 0.0243 |
| Approve a release | 0.0558 |
| Sweep to the treasury | 0.0010 |
| Cover a shortfall | 0.0012 |
| Close a period | 0.0479 |

## What it costs to keep

Stored state pays rent on Stellar, by its size and by the day, and a contract's code pays the most. These are what the network quoted in that run for a day more of each, at the rate of that hour.

| What | XLM a day |
|---|---|
| The lockbox's code, once for all lockboxes (47,356 bytes) | 0.9773 |
| The gateway's code, once for all pay-in accounts (7,011 bytes) | 0.1826 |
| The collector's code, once for all invoices (1,390 bytes) | 0.0619 |
| A lockbox: its books, and the journal page being filled | 0.0122 |
| An invoice | 0.0013 |
| A receipt | 0.0013 |
| The collector at an invoice's address | 0.0006 |

Every call tops up what it writes, and the lockbox itself, to 30 days. The seller's own calls, which are recording an invoice, cancelling, a credit note and a close, top up the lockbox and its code to 120. The code is much the dearest, and a buyer or a passer-by never pays for it. Whoever collects pays for the collector's code, and whoever opens a pay-in account pays for the gateway's, for the days since somebody last did.

Paying for everything in this run 170 days ahead cost a further 70.5745 XLM, nearly all of it for the contracts' code. That is stored once for everybody, so it costs less if somebody has paid for part of the time already.
