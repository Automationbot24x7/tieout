# What is checked, and how to check it yourself

Every claim here names the test or the testnet transaction behind it, and the commands that run it. A name with underscores is a contract test, which `npm run test:contracts` runs; a sentence in quotes is an offline one, run by `npm test`. [AGENTS.md](../AGENTS.md) has what each command should print.

- [The commands](#the-commands)
- [The money](#the-money)
- [Addresses, and what a payer is shown](#addresses-and-what-a-payer-is-shown)
- [Paying from an exchange](#paying-from-an-exchange)
- [The seller's desk](#the-sellers-desk)
- [The code, the record, and the tests themselves](#the-code-the-record-and-the-tests-themselves)

## The commands

None of them needs a key, a wallet or an account. Those that send anything send it on Stellar's public testnet, from accounts they make for themselves.

| Command | What it does | How long | Needs |
|---|---|---|---|
| `npm run demo` | Compares the recorded lockbox with its record, live and read-only: books, journal, every address, the pay-in account | about ten seconds | network |
| `npm test` | 233 offline checks: addresses, the journal's hash, the record, what a payer's page must turn down, what the desk makes of a pasted list and of money nobody explained. Both pages and the tour are used from the first press to the last, a pay-in account is made, paid and emptied, and a lockbox is put through random weeks, all on a network in memory | under a minute | nothing |
| `npm run serve` | The pages, at http://127.0.0.1:4173 or the next free port: the tour, [the desk](desk.html) and [an invoice's own page](pay.html) | until stopped | network |
| `npm run invoice` | One invoice as its buyer would check it before paying. Read-only. `-- 7` for the one that was paid through a pay-in account; `-- <lockbox> <number>`, or a seller's link in quotes, for any other | about ten seconds | network |
| `npm run mainnet` | Asks the real network whether it would take the code, whether a transfer of real USDC would reach an invoice's address there, and what an invoice would cost at its rates of that moment. Sends nothing | about ten seconds | network |
| `npm run playground` | The tour's steps against a new lockbox that holds test XLM; then an invoice paid the way its own page does it, and one paid as an exchange would. With assertions. `-- --batch` also collects ten invoices in one transaction | about three minutes | network |
| `npm run seller` | A seller's month through the module the desk loads: a lockbox for a new currency, twenty invoices from an exported list with one signature, every kind of payment, credit notes, refunds, the wrong currency, money nobody could place, a clawback, a close. With assertions | about three and a half minutes | network |
| `npm run attacks` | Four attacks, carried out: three on what a payer is asked to trust, one that sends dust to make calls fail that others have signed. Prints links that open the first three on the invoice's page | about two minutes | network |
| `npm run fresh` | The whole recorded story again from nothing: new accounts, new contracts, 44 transactions and 26 attempts that must be refused. Rewrites `evidence/`, [TESTNET.md](TESTNET.md), the front page and one line of the README | six to ten minutes | network |
| `npm run page` | Writes the last three of these again from `evidence/`, after their template was changed | a second | nothing |
| `npm run collect -- <lockbox>` | Books whatever has arrived for a lockbox's invoices, from an account made on the spot that has no authority over anything. `--watch` keeps doing it | seconds | network |
| `npm run extend` | Pays to keep the recorded lockbox's storage alive. Anyone can | seconds | network |
| `npm run test:contracts` | 113 contract tests: 93 of the lockbox, among them 1,000 random call sequences against an independent model, 17 of the gateway, two of which run a payment through all three contracts, and 3 of the collector | three minutes the first time | Rust |
| `npm run mutants` | Breaks the contracts on purpose, in 536 places one at a time, and checks that a test notices each | six minutes on twelve cores, up to an hour on two | Rust |
| `npm run build` | Rebuilds the contracts into `wasm/` | a minute | Rust, Stellar CLI |

If testnet has been wiped since the record was made, `demo` says so and points to `fresh`, which depends on nothing that existed before. `invoice`, `collect` and `extend` have nothing to look at then. The others upload the contracts' code themselves if it is no longer there.

## The money

| Claim | Evidence | Command |
|---|---|---|
| The books equal the token balance after any sequence of calls | 1,000 random sequences of 28 calls against a second model that also recomputes the journal's hash, with clawbacks, stray transfers and rescues mixed in ([invariant.rs](../contracts/tieout/src/test/invariant.rs)) | `npm run test:contracts` |
| What an invoice was paid goes to the treasury or, if it was too much, back to the recorded customer. The seller's key takes nothing out of a lockbox | `the_sellers_key_takes_nothing_out_of_a_lockbox`, `refund_goes_only_to_the_recorded_recipient`, `overpayment_becomes_credit_and_only_applied_cash_is_swept` | `npm run test:contracts` |
| A customer takes an overpayment back without the seller, and nobody else can | Done on testnet by the call the invoice's page makes; `the_recipient_can_pull_its_own_credit`, `a_stranger_cannot_trigger_a_refund` | `npm run seller`, `npm run test:contracts` |
| A refund to a pooled wallet carries its customer's 64-bit number | The refund in [TESTNET.md](TESTNET.md); `refund_to_a_pooled_payer_lands_at_its_muxed_address` | `npm run fresh`, `npm run test:contracts` |
| What a credit note gives back is paid by the seller's own wallet, never more than they signed for, and a note made twice counts once | `the_seller_pays_for_it_and_never_more_than_they_allowed`, `what_was_paid_for_it_goes_back_to_the_invoices_customer`, `a_credit_note_made_twice_counts_once` | `npm run test:contracts`, `npm run seller` |
| Nobody can cancel an invoice that has just been paid | `cancelling_collects_what_is_already_waiting`; `test/life.test.mjs`, "money that waits in an invoice's pay-in account is booked before the invoice is cancelled" | `npm run test:contracts`, `npm test` |
| Parked money needs two different keys, and the second approves exactly what it was shown | `maker_and_checker_cannot_stand_in_for_each_other`, `the_checker_approves_exactly_the_proposal_it_looked_at`; both refused on testnet | `npm run test:contracts`, `npm run fresh` |
| The wrong currency goes back to the invoice's customer, or from the lockbox itself to the treasury, whoever asks | `a_wrong_token_sent_to_an_invoice_address_goes_back_to_its_customer`, `a_wrong_token_sent_to_the_lockbox_itself_goes_to_the_treasury`; both done on testnet | `npm run seller`, `npm run fresh`, `npm run test:contracts` |
| Money sent for terms nobody recorded goes back to the customer those terms name | `money_sent_for_terms_nobody_recorded_goes_back_to_the_customer_those_terms_name`, `a_real_payment_is_never_sent_back` | `npm run fresh`, `npm run test:contracts` |
| A clawback is booked and stops money leaving until it is covered. Covering a little first does not make the real cover fail | `a_clawback_is_booked_and_stops_money_leaving_until_it_is_covered`, `a_cover_signed_for_the_whole_shortfall_survives_a_part_cover_landing_first` | `npm run test:contracts`, `npm run seller` |
| Each call needs exactly the signatures it should | Tests that allow one exact signature and nothing else ([attacks.rs](../contracts/tieout/src/test/attacks.rs), and [notes.rs](../contracts/tieout/src/test/notes.rs) for credit notes): with another's, or one over other terms, the call fails; with the right one it goes through | `npm run test:contracts` |
| A hostile token cannot reach real money | One that lies about balances, spends from the collector, waits for the lockbox's own call to spend from the lockbox, and calls back in ([hostile.rs](../contracts/tieout/src/test/hostile.rs)) | `npm run test:contracts` |
| Calls prepared at the same moment all go through, and dust does not stop them | Six at once on testnet, with a stranger sending dust and a page of the journal filling up; `nothing_booked_in_between_makes_a_call_write_more_than_it_declared`; `test/life.test.mjs`, "nine calls prepared at one moment all go through, whichever comes first" | `npm run attacks`, `npm test`, `npm run test:contracts` |

## Addresses, and what a payer is shown

| Claim | Evidence | Command |
|---|---|---|
| A plain transfer to an address with nothing there is collected into the right invoice by anyone | [TESTNET.md](TESTNET.md); `plain_transfer_to_an_undeployed_address_is_collected_by_anyone` | `npm run playground`, `npm run fresh`, `npm run test:contracts` |
| The address commits to the invoice's number, amount and customer | The offline derivation equals the contract's for every recorded invoice; `the_address_commits_to_the_invoice_terms`, `an_address_is_derived_from_the_documented_bytes` | `npm test`, `npm run demo`, `npm run test:contracts` |
| No address is shown, and no help to pay given, until every check has been made and has passed | One value decides it, in [pay.html](pay.html); `test/pay-page.test.mjs`, "an address that did not pass every check is nowhere on the page" | `npm test`, `npm run invoice` |
| A lockbox that ran other code before it became this one is turned down | Carried out on testnet, created by another account than the seller it names. Every address runs the published code and holds the right state; how the lockbox was created cannot be shown, or fails if the link says which transaction it was; and the thief takes what is sent to it | `npm run attacks` |
| The invoice's page asks for nothing that has been paid already: not when a server is behind, not after somebody else has paid, and not while money waits in a pay-in account of the last week, or in any that this browser or its link knows of | `test/pay-page.test.mjs`, "a buyer is never asked to pay twice: by a server that is behind, after somebody else paid, or for a sum that was reset"; `test/pay-page.test.mjs`, "what has arrived at a pay-in address is not asked for again, whoever looks and whichever address the gateway names by now" | `npm test` |
| A wallet is never handed more to sign than the one call it was asked for | What a call authorises is first said by the server that tried it out. Every call that the two pages prepare is turned down if that server adds one authorisation: `test/life.test.mjs`, "nothing a page prepares is given to a wallet if the server has it authorise one thing more". The tour's are in `test/playground.test.mjs`, "the tour signs nothing that authorises more than the step it is at" | `npm test` |
| A button does what it said when it was pressed | `test/desk-page.test.mjs`, "a press counts if what it was on stood there before, however far the page was scrolled"; `test/pay-page.test.mjs`, "a press that was on its way when the page changed under it does nothing, and any other counts" | `npm test` |

## Paying from an exchange

| Claim | Evidence | Command |
|---|---|---|
| An ordinary payment to a pay-in account ends up at its invoice, with no signature for the account | [TESTNET.md](TESTNET.md), in an issued asset; `money_sent_to_a_pay_in_account_pays_the_invoice`, which checks that nothing was signed | `npm run playground`, `npm run fresh`, `npm run test:contracts` |
| A route is written once, by the account itself, and money moves only along it | `a_route_cannot_be_changed_even_by_its_account`, `nobody_else_can_open_an_accounts_route`, `anyone_can_forward_and_only_to_the_destination`; refused on testnet with `RouteExists` | `npm run test:contracts`, `npm run fresh` |
| An account rigged before it was locked, or by a look-alike gateway that later changed its code, is turned down | Both carried out on testnet, where the money sent to them is lost; offline, 21 forged creating transactions and 23 forged opening ones are refused, the former each for the reason meant | `npm run attacks`, `npm test` |
| A stranger's account with a route to an invoice does not count as payment, and hides no other that was opened in the last week | `test/life.test.mjs`, "a pay-in account counts only if nothing can sign for it, and nobody can hide a real one", which also has what is out of sight [after a week](LIMITS.md#pay-in-accounts) | `npm test` |
| Making one costs nothing before both of its transactions are signed, and a lost answer does not lose the account | `test/desk-page.test.mjs`, "making a pay-in address costs nothing before both of its transactions are signed, and is not lost with an answer" | `npm test` |

## The seller's desk

| Claim | Evidence | Command |
|---|---|---|
| A seller can run a lockbox from a static page, and what the page says is what the chain says | A month of it on testnet, checked against the token's balances and the journal hash the contract certified | `npm run seller` |
| A computer that has never seen the lockbox shows the same: every invoice, proposal, receipt and journal entry, however old | `every_invoice_is_listed_in_the_order_it_was_recorded`, `the_journal_can_be_read_back_and_gives_the_hash`; `test/life.test.mjs`, "a browser that has never seen a lockbox finds every invoice and every proposal, however old and however many" | `npm run seller`, `npm test`, `npm run test:contracts` |
| Twenty invoices are recorded with one signature, all or none | `create_many_records_all_of_a_list_or_none_of_it`, `twenty_invoices_are_recorded_in_one_transaction`; on testnet, with a list that was refused and left nothing behind | `npm run seller`, `npm run fresh`, `npm run test:contracts` |
| A list exported by an accounting program becomes the right invoices, and a row that is unclear becomes none | `test/sheet.test.mjs`, "the list an accounting program exports is read by its headings, and what nobody has to pay is passed over"; `test/sheet.test.mjs`, "a list of lines, a running balance, or no word of what is left to pay does not make invoices of the wrong amount". The lists are made up after guides to those programs; none came out of one | `npm test`, `npm run seller` |
| The statement adds up: it ends with what the lockbox holds, a closed period's with what the contract certified, and what stands under an invoice's number is what was applied to it | Compared at the end of every random life: `test/life.test.mjs`, "whatever happens to a lockbox, in whatever order, what a desk shows is what is there" | `npm test`, `npm run seller` |
| Ten invoices that were never collected before fit in one transaction | `ten_first_time_collections_fit_one_transaction`; done on testnet | `npm run playground -- --batch`, `npm run test:contracts` |
| Money that came for one invoice is never offered for another | The attack a reviewer made: `test/life.test.mjs`, "money that came for one invoice is never offered for another, whoever arranges the transaction it came in" | `npm test` |
| What the desk shows is what is there, whatever happens | Random lives of a lockbox, a hundred events each, with weeks going by: every kind of payment, pay-in accounts of friends and strangers, clawbacks, credit notes, refunds by either side, servers that fail or are behind, two tabs and a second computer. Each is compared with the lockbox's own state: `test/life.test.mjs`, "whatever happens to a lockbox, in whatever order, what a desk shows is what is there" | `npm test` |
| Nothing is sent to an address where it would be lost, such as an exchange's that needs a memo | `test/life.test.mjs`, "nothing is promised to an address that a refund would be lost at, nor sent there" | `npm test`, `npm run seller` |

## The code, the record, and the tests themselves

| Claim | Evidence | Command |
|---|---|---|
| The real network would take the code, and an invoice would cost there what these documents say | The network says so when asked. The cost is worked out by the network's own formula, which gives what testnet charged for each of the 44 recorded transactions, to the last stroop: `test/evidence.test.mjs`, "the network's own fee formula gives what testnet charged for every recorded call, to the last stroop" | `npm run mainnet`, `npm test` |
| The live lockbox matches the record | Balance, books, journal, stored hash, addresses, configuration, and the hash of the code at its address | `npm run demo` |
| The contracts in `wasm/` are the ones deployed, and are what this source builds to | Their sha256 equals the code hashes recorded at deployment; CI rebuilds them and compares byte for byte | `npm test`, `npm run build` |
| No published contract can replace its own code | `test/history.test.mjs`, "no published contract is able to replace its own code", which reads the import section of each file | `npm test` |
| Use tops up what it touches, buyers never pay for the lockbox's code, and what was left alone for months comes back with the next call | `every_call_tops_up_the_lifetime_of_what_it_touches`, `only_the_seller_pays_for_the_code`, `a_lockbox_left_alone_for_months_carries_on`, `a_route_outlives_a_gateway_nobody_has_paid_for` | `npm run test:contracts` |
| The sample code for other programs works | It is taken out of [HOW-IT-WORKS.md](HOW-IT-WORKS.md#from-your-own-code) and run: `test/docs.test.mjs`, "the code in the documents does what is said of it" | `npm test` |
| The contract tests notice when a contract is wrong | 536 breaks, made by rule and not by hand: 530 are noticed, and the script says why the other 6 change nothing | `npm run mutants` |

Tests are only worth something if they can fail. `npm run mutants` goes through every function of the three contracts and breaks each guard, signature check, sum, comparison, storage write and event, one at a time, in every way its rules know. It fails if a break goes unnoticed, and also if one that it calls harmless turns out not to be. The first time I ran it, 66 of what were then 443 breaks went unnoticed. A quarter of those were events, which no test had looked at. [events.rs](../contracts/tieout/src/test/events.rs), [edges.rs](../contracts/tieout/src/test/edges.rs) and [state.rs](../contracts/tieout/src/test/state.rs) are the answer to that.
