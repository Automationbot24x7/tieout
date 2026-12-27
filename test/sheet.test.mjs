// What a seller's own books and the lockbox tell each other: lists of
// invoices, as people paste them and as accounting programs export them, and
// the statement that goes back.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { KINDS } from "../docs/journal.js";
import { amountOf, amountText, csv, customerOf, hasSecret, invoicesText, isCustomer, parseInvoices, statement, statementCsv, textOf } from "../docs/sheet.js";

const [A, B] = [1, 2].map((n) => S.Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey());
const known = (address) => (address === A ? "A" : address === B ? "B" : address);
/** What is read in a text, each invoice on a line: its number, its amount in units, whom it is for, and what else is said of it. */
const parse = (text, options) => {
  const { rows, problems } = parseInvoices(S, text, options);
  return { rows: rows.map((r) => [r.number, r.amount, known(r.customer), r.who, r.label, r.note].join(" ").replace(/ +/g, " ").trim()), problems };
};

test("rows copied from a spreadsheet are read, heading and all", () => {
  const { rows, problems } = parse(`Invoice\tAmount\tCustomer\tNote\n1\t100\t${A}\tOctober\n2\t1,250.50\t${B}\t\n\n`);
  assert.deepEqual(problems, []);
  assert.deepEqual(rows, ["1 1000000000 A October", "2 12505000000 B"]);
});

test("so are a file with commas, with its quotes, and one with semicolons", () => {
  assert.deepEqual(parse(`7,"1,000.00",${A},"Hosting, ""2026"""\r\n8,5,${B}\r\n`), { rows: ['7 10000000000 A Hosting, "2026"', "8 50000000 B"], problems: [] });
  assert.deepEqual(parse(`7;12.5;${A};a, b`), { rows: ["7 125000000 A a, b"], problems: [] });
  // What divides the cells is told by where the address is, not by what a note happens to contain.
  assert.deepEqual(parse(`No.,Amount,Customer,Note\n7,12.5,${A},Hosting; October; ""\n8,1,${B},"a\tb"`), { rows: ['7 125000000 A Hosting; October; ""', "8 10000000 B a\tb"], problems: [] });
  for (const [text, row] of [[`7,12.5,${A},Hosting; October`, "7 125000000 A Hosting; October"], ["7,12.5,Acme,Hosting; October", "7 125000000 A Acme Hosting; October"],
    [`Invoice number,Total,Reference,Customer\nINV-7,12.5,Hosting; October,Globex ${B}`, "7 125000000 B Globex INV-7 Hosting; October"]]) assert.deepEqual(parse(text, { names: { Acme: A } }).rows, [row]);
  // Where that tells nothing, as with a name that is new, it is whichever of them there is.
  for (const divider of ["\t", ";", ","]) assert.deepEqual(parseInvoices(S, ["7", "12.5", "Globex"].join(divider)).strangers, [{ name: "Globex", rows: [1] }]);
});

/** An invoice the lockbox has, as `read` gives it. */
const recorded = (number, amount, customer = A, customerId = null) => ({ number, amount: BigInt(amount) * 10_000_000n, customer, customerId });

test("an invoice keeps what it is called, letters and all, and a row without a number gets the next free one", () => {
  const { rows, problems } = parse(`INV-0042,1,${A}\n,2,${A}\nINV-0044,3,${A},mine\n,4,${A}`, { next: 43n, recorded: [recorded(44n, 300)] });
  // 44 is taken, by an earlier invoice: that row is a problem, and the free numbers go round it.
  assert.deepEqual(rows, ["42 10000000 A INV-0042", "43 20000000 A", "45 40000000 A"]);
  assert.deepEqual(problems.map((p) => p.row), [3]);
});

test("a sheet that has grown can be pasted whole: what is recorded already is left out, unless its terms are others", () => {
  const contract = S.StrKey.encodeContract(Buffer.alloc(32, 9));
  const numbered = S.encodeMuxedContractAddress(contract, "77");
  const have = [recorded(1n, 100), recorded(2n, 50, contract, 77n), recorded(3n, 7)];
  const sheet = (rows) => parseInvoices(S, rows.map((r) => r.join("\t")).join("\n"), { next: 4n, recorded: have });
  const { rows, already, problems } = sheet([["No.", "Amount", "Customer"], ["INV-0001", "100", A], ["2", "50.00", numbered], ["INV-0004", "9", B]]);
  assert.deepEqual([rows.map((r) => r.number), already.map((r) => `${r.number} ${r.label}`.trim()), problems], [[4n], ["1 INV-0001", "2"], []]);

  // What it was called when it was recorded does not have to be said again.
  assert.deepEqual(parseInvoices(S, `1,100,${A}`, { recorded: [{ ...have[0], label: "INV-0001" }] }).already.map((r) => r.number), [1n]);

  const wrong = sheet([["1", "101", A], ["2", "50", contract], ["2", "50", S.encodeMuxedContractAddress(contract, "78")], ["3", "7", B], ["3", "7", A], ["3", "7", A], ["0", "7", A], ["INV-000", "7", A]]);
  assert.deepEqual([wrong.rows, wrong.already.map((r) => r.number)], [[], [3n]]);
  assert.deepEqual(wrong.problems.map((p) => `${p.row} ${/another amount|another customer|twice|from 1/.exec(p.text)?.[0]}`),
    ["1 another amount", "2 another customer", "3 another customer", "4 another customer", "6 twice", "7 from 1", "8 from 1"]);
});

test("a list recorded only in part can be recorded again without doubling the rows that had no number", () => {
  const list = `,1.5,${A},"tab\there, and ""quotes"""\n,2,${B}\nINV-9,"3,000",${A}`;
  const { rows } = parseInvoices(S, list, { next: 5n });
  const text = invoicesText(rows);
  assert.deepEqual(parseInvoices(S, text).rows, rows);
  // The first two got through before something went wrong.
  const again = parseInvoices(S, text, { next: 7n, recorded: rows.slice(0, 2).map((r) => ({ ...r, customerId: null })) });
  assert.deepEqual([again.rows, again.already, again.problems], [rows.slice(2), rows.slice(0, 2), []]);
  // Somebody reads it, so there are quotation marks only where they are needed.
  assert.equal(invoicesText(parseInvoices(S, `7,12.50,Acme ${A},5" pipe`).rows), `7\t12.5\tAcme ${A}\t5" pipe`);
});

test("what cannot be read is said by row, and nothing is guessed", () => {
  const secret = S.Keypair.random().secret();
  const { rows, problems } = parse([`1,1.250,00,${A}`, `2,12,${A.slice(0, -1)}A`, `3,1.2.3,${A}`, `4,-5,${A}`, `5,0,${A}`, `6,1,${secret}`, `7,1`,
    `abc,1,${A}`, `9,1,${A}`, `9,2,${A}`, `${"9".repeat(20)},1,${A}`, `12,1,${A},note,more`, `13,0.00000001,${A}`].join("\n"));
  assert.deepEqual(rows, ["9 10000000 A"]);
  assert.deepEqual(problems.map((p) => p.row), [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13]);
  assert.match(problems[5].text, /secret key/);
  assert.ok(problems.every((p) => !p.text.includes(secret)), "a secret pasted by mistake is not repeated");
  // 1.250,00 is two cells where commas divide them, and what follows has moved: nothing is taken from where it does not belong.
  assert.deepEqual([0, 1, 6].map((i) => problems[i].text), [`"00" is neither a customer's name nor a Stellar address.`,
    "The customer's address is not a Stellar address. A character may be missing or wrong.", "It names no customer. The columns are: number, amount, customer, note."]);
  // Only the first row can be a heading in words that are not known.
  assert.deepEqual(parse(`Nummer\tBetrag\tKunde\n1\t5\t${A}\nSumme\tdue\t`).problems, [{ row: 3, text: problems[6].text }]);
});

test("an amount that could be read two ways is refused, and one that shows which way it is written settles the others", () => {
  const units = (text, options) => { try { return Number(amountOf(text, options)) / 1e7; } catch (err) { return err.message; } };
  for (const [text, value] of [["1250", 1250], ["1250.5", 1250.5], ["1,250.50", 1250.5], ["12,50,000.00", 1250000], ["1,250,000", 1250000], ["0.125", 0.125], ["1.25", 1.25], ["0.1250", 0.125]]) assert.equal(units(text), value, text);
  // Written with a comma before the decimals, as in most of Europe. What to write instead is said, and nothing is taken for a thousand times more.
  for (const [text, instead] of [["0,125", "0.125"], ["1.250,50", "1250.50"], ["1,25", "1.25"], ["1.250.000", "1250000"]]) assert.match(units(text), new RegExp(`Write a point there: ${instead}\\.`), text);
  for (const [text, both] of [["1,250", "1250 or 1.25"], ["1.250", "1250 or 1.25"], ["12.500", "12500 or 12.5"]]) assert.match(units(text), new RegExp(`could be ${both}\\.`), text);
  for (const text of ["", "0", "-1", "1e3", "1 250", "1,2,3", "0.00000001", "abc"]) assert.equal(typeof units(text), "string", text);

  // One row of a sheet written with a point before its decimals says how the rest is meant.
  assert.equal(units("1,250", { pointed: true }), 1250);
  assert.deepEqual(parse(`1\t1,250\t${A}\n2\t12.50\t${A}`), { rows: ["1 12500000000 A", "2 125000000 A"], problems: [] });
  assert.deepEqual(parse(`1;1,250;${A}\n2;0,125;${A}`).rows, []);
  assert.match(parse(`No.\tAmount\tCustomer\n1\t1,250\t${A}`).problems[0].text, /could be 1250 or 1.25/, "a heading says nothing about that");
  for (const other of ["n/a", "-12,50"]) assert.deepEqual(parse(`1\t1,250\t${A}\n2\t${other}\t${A}`).rows, [], "nor does what is no amount");
  // What the desk writes itself can be read one way only.
  for (const n of [1n, 11_250_000n, 12_500_000_000n, 12_505_000_000n, 11_234_567n, 10_000_000n]) assert.equal(amountOf(amountText(n)), n);
  assert.equal(amountText(11_250_000n), "1.1250");
});

test("a secret key pasted by mistake is noticed wherever it is, and never repeated", () => {
  const secret = S.Keypair.random().secret();
  for (const text of [secret, `key: ${secret}`, `S${secret}x`]) assert.ok(hasSecret(S, text));
  for (const text of ["", A, `${secret.slice(0, -1)}`, "S".repeat(60)]) assert.ok(!hasSecret(S, text), text);
  for (const row of [`${secret},1,${A}`, `1,${secret},${A}`, `1,1,${A},see ${secret}`, `1,1,${A},x,${secret}`]) {
    const { rows, problems } = parse(row);
    assert.deepEqual([rows, problems.length], [[], 1]);
    assert.match(problems[0].text, /secret key/);
    assert.ok(!problems[0].text.includes(secret));
  }
});

test("numbers go as far as the contract's, and one a spreadsheet has shortened is not taken for another", () => {
  const largest = String(2n ** 64n - 1n);
  assert.deepEqual(parse(`${largest},1,${A}\n7.0,2,${A}\nINV-7.00,3,${A}`).rows, [`${largest} 10000000 A`, "7 20000000 A", "700 30000000 A INV-7.00"]);
  // However a spreadsheet writes a whole number, it is that number. A name with a point in it is a name.
  const called = (id) => { const { rows, problems } = parseInvoices(S, `${id}\t5\t${A}`); return problems[0]?.text ?? `${rows[0].number}${rows[0].label && ` ${rows[0].label}`}`; };
  for (const [id, is] of [["7,0", "7"], ["7.00", "7"], ["7,00", "7"], ["1,200", "1200"], ["1,234.00", "1234"], ["1.234,00", "1234"], ["1,000.00", "1000"], ["1.000,0", "1000"], ["12,345,678", "12345678"], ["1,000,000", "1000000"],
    ["2026.00", "2026"], ["2026.001", "2026001 2026.001"], ["1.234", "1234 1.234"], ["7.5", "75 7.5"], ["1.10", "110 1.10"], ["7, second half", "7 7, second half"]]) assert.equal(called(id), is, id);
  for (const [id, one, other] of [["1.000", 1, 1000], ["1,000", 1, 1000], ["120.000", 120, 120000]]) assert.equal(called(id), `"${id}" could be ${one} or ${other}. Write it without a point or comma.`);
  for (const id of ["7,5", "1,23", "12,34,5", "1234,567", "1.5,00"]) assert.equal(called(id), `"${id}" is not a whole number, nor a name with one in it.`);
  assert.match(parse(`${2n ** 64n},1,${A}`).problems[0].text, /larger than 18446744073709551615/);
  assert.match(parse(`2.02601E+15,1,${A}`).problems[0].text, /shortened/);
});

test("a quotation mark that never closes spoils its own row, and rows are named by their place in the sheet", () => {
  const { rows, problems } = parse(`1,1,${A}\n\n2,1,${A},"unfinished\n3,1,${B}\n4,1,${B}`);
  assert.deepEqual(rows, ["1 10000000 A"]);
  assert.deepEqual(problems.map((p) => [p.row, /quotation mark/.test(p.text)]), [[3, true]]);
  // One that closes further down has swallowed a row. A note of two lines has not.
  const swallowed = parse(`1\t1\t${A}\t"see\n2\t1\t${B}\tthe other"\n3\t1\t${A}\t"two\nlines"`);
  assert.deepEqual([swallowed.rows, swallowed.problems.map((p) => [p.row, /quotation mark/.test(p.text)])], [["3 10000000 A two\nlines"], [[1, true]]]);
  assert.deepEqual(parse(`1,1,${A}\n\n\n2,,${A}`).problems.map((p) => p.row), [4]);
});

test("a row without a number that looks like an invoice recorded already is pointed out, once for each", () => {
  const have = [recorded(1n, 100), recorded(2n, 100), recorded(3n, 7)];
  const { rows, alike } = parseInvoices(S, `,100,${A}\n,100,${A}\n,100,${A}\n,7,${B}\n9,7,${A}`, { next: 4n, recorded: have });
  assert.deepEqual(rows.map((r) => r.number), [4n, 5n, 6n, 7n, 9n]);
  assert.deepEqual(alike, [{ number: 4n, like: 1n }, { number: 5n, like: 2n }]);
  assert.deepEqual(parseInvoices(S, ",100,Globex", { next: 4n, recorded: have }).alike, [], "a customer nobody knows yet is not taken for another");
});

test("a customer is an account or a contract, with or without a customer number in it", () => {
  const contract = S.StrKey.encodeContract(Buffer.alloc(32, 9));
  const muxedAccount = new S.MuxedAccount(new S.Account(A, "0"), "7").accountId();
  for (const ok of [A, contract, muxedAccount, S.encodeMuxedContractAddress(contract, "7")]) assert.ok(isCustomer(S, ok), ok);
  for (const no of ["", "7", A.toLowerCase(), S.Keypair.random().secret()]) assert.ok(!isCustomer(S, no), no);
});

test("a customer can be written by name, once somebody has said whose address it is", () => {
  const names = { "Acme Ltd": A };
  for (const [text, who] of [[`Acme Ltd ${B}`, "Acme Ltd"], [`Acme Ltd <${B}>`, "Acme Ltd"], [`${B} (Acme Ltd)`, "(Acme Ltd)"], [`Acme (India): ${B}`, "Acme (India)"], [`Acme – [${B}]`, "Acme"], [B, ""]]) {
    assert.deepEqual(customerOf(S, text, names), { customer: B, who }, text);
  }
  // By the name alone, it is called what it was when the address was given.
  for (const text of ["Acme Ltd", "  acme   LTD "]) assert.deepEqual(customerOf(S, text, names), { customer: A, who: "Acme Ltd" });
  assert.deepEqual(customerOf(S, `Acme   Ltd\t${B}`), { customer: B, who: "Acme Ltd" });
  for (const [text, said] of [["Acme", /no address for "Acme" yet.* Acme G…/], ["", /Say who/], [`Acme ${A.slice(0, -1)}`, /not a Stellar address/], [`${A} ${B}`, /two addresses/], [A.toLowerCase(), /not a Stellar address/]]) {
    assert.throws(() => customerOf(S, text, names), said, text);
  }

  const { rows, strangers, problems } = parseInvoices(S, `1,10,ACME LTD\n2,20,Globex,October\n3,30,"Initech, Inc. ${B}"\n4,40,globex\n5,50,Acme Ltd ${A.slice(0, 50)}`, { names });
  assert.deepEqual(rows.map((r) => [r.number, r.customer, r.who]), [[1n, A, "Acme Ltd"], [3n, B, "Initech, Inc."]]);
  // One that nobody has given an address is asked about once, however many invoices there are for it.
  assert.deepEqual(strangers, [{ name: "globex", rows: [2, 4] }]);
  assert.deepEqual(problems.map((p) => p.row), [5]);
  // A name with nothing else tells which of commas, tabs and semicolons divides the rows.
  assert.deepEqual(parse("7;10;Acme Ltd;a, b", { names }).rows, ["7 100000000 A Acme Ltd a, b"]);
  assert.deepEqual(parseInvoices(S, invoicesText(rows)).rows, rows);
});

/** Lists as three accounting programs are said to export them: the columns are what guides to those programs call them, not from a file of theirs. */
const XERO = `ContactName,EmailAddress,POAddressLine1,POCity,InvoiceNumber,Reference,InvoiceDate,DueDate,Total,TaxTotal,InvoiceAmountPaid,InvoiceAmountDue,Description,Quantity,UnitAmount,LineAmount,TaxAmount,Currency,Status
Acme Ltd,ap@acme.example,"1 Main Street
Floor 2",Leeds,INV-0042,PO 77,30/11/2026,30/12/2026,"1,250.00",0.00,0.00,"1,250.00",Design,1,1000.00,1000.00,0.00,USD,Awaiting Payment
Acme Ltd,ap@acme.example,"1 Main Street
Floor 2",Leeds,INV-0042,PO 77,30/11/2026,30/12/2026,"1,250.00",0.00,0.00,"1,250.00",Hosting,1,250.00,250.00,0.00,USD,Awaiting Payment
,,,,INV-0042,,,,,,,,A line with nothing else in it,,,,,,
Globex,,,,INV-0043,,30/11/2026,30/12/2026,300.00,0.00,100.00,200.00,Travel,1,300.00,300.00,0.00,USD,Awaiting Payment
Globex,,,,INV-0041,,30/11/2026,30/12/2026,90.00,0.00,90.00,0.00,Travel,1,90.00,90.00,0.00,USD,Paid
Globex,,,,INV-0044,,30/11/2026,30/12/2026,50.00,0.00,0.00,50.00,Travel,1,50.00,50.00,0.00,USD,Draft`;
const QUICKBOOKS = `Invoice List by Date
Some Company LLC
"October 1 - December 23, 2026"

Date,Transaction Type,Num,Name,Memo/Description,Due Date,Amount,Open Balance
10/05/2026,Invoice,1037,Acme Ltd,Retainer,11/04/2026,"1,250.00","1,250.00"
10/09/2026,Invoice,1038,Globex,,11/08/2026,300.00,0.00
TOTAL,,,,,,"$1,550.00","$1,250.00"`;
const ZOHO = `Invoice Date;Invoice ID;Invoice Number;Invoice Status;Customer Name;Currency Code;SubTotal;Total;Balance;Notes
2026-11-30;4600000000012;INV-000007;Overdue;Globex;USD;99.5;99.50;99.50;Thank you
2026-11-30;4600000000013;INV-000008;Void;Globex;USD;10;10.00;10.00;`;

test("one row that has a customer's address is enough for all that name them, wherever it stands", () => {
  const whom = (text, names = {}) => {
    const { rows, strangers, problems } = parseInvoices(S, text, { names });
    assert.deepEqual(problems, []);
    return [...rows.map((r) => `${r.number} ${known(r.customer)} ${r.who}`.trim()), ...strangers.map((s) => `${s.name}? ${s.rows}`)];
  };
  assert.deepEqual(whom(`1,10,Globex ${B}\n2,20,globex\n3,30,Acme ${A}`), ["1 B Globex", "2 B Globex", "3 A Acme"]);
  assert.deepEqual(whom(`1,10,GLOBEX\n2,20,Globex ${B}`), ["1 B Globex", "2 B Globex"]);
  assert.deepEqual(whom(`Number,Total,Customer,Stellar address\n1,5,Globex,\n2,6,Globex,${B}`), ["1 B Globex", "2 B Globex"]);
  // What the list says goes before what is remembered. Where it says two things, it settles nothing.
  assert.deepEqual(whom(`1,10,Globex ${B}\n2,20,Globex`, { Globex: A }), ["1 B Globex", "2 B Globex"]);
  const both = `1,10,Globex ${B}\n2,20,Globex ${A}\n3,30,Globex ${B}\n4,40,Globex`;
  assert.deepEqual(whom(both), ["1 B Globex", "2 A Globex", "3 B Globex", "Globex? 4"]);
  assert.deepEqual(whom(both, { Globex: A }).at(-1), "4 A Globex");
  // Said twice, it is as good as once.
  assert.deepEqual(whom(`1,10,Globex ${B}\n2,20,Globex ${B}\n3,30,Globex`), ["1 B Globex", "2 B Globex", "3 B Globex"]);
  // An address that comes with no name is nobody's in particular.
  assert.deepEqual(whom(`1,10,${B}\n2,20,Globex`), ["1 B", "Globex? 2"]);
});

test("the list an accounting program exports is read by its headings, and what nobody has to pay is passed over", () => {
  const names = { "Acme Ltd": A, Globex: B }, list = (text, options) => {
    const { settled, problems } = parseInvoices(S, text, { names, symbol: "USDC", ...options });
    return [parse(text, { names, symbol: "USDC", ...options }).rows, settled, problems];
  };
  assert.deepEqual(list(XERO), [["42 12500000000 A Acme Ltd INV-0042 PO 77", "43 2000000000 B Globex INV-0043 Travel"], 2, []]);
  assert.deepEqual(list(QUICKBOOKS), [["1037 12500000000 A Acme Ltd Retainer"], 1, []]);
  assert.deepEqual(list(ZOHO), [["7 995000000 B Globex INV-000007 Thank you"], 1, []]);
  // Copied from the file opened as a sheet, it is the same with tabs. The columns can stand in any order.
  assert.deepEqual(list(ZOHO.replaceAll(";", "\t"))[0], list(ZOHO)[0]);
  assert.deepEqual(parse(`Customer,Total,Invoice #\nGlobex,5,9`, { names }).rows, ["9 50000000 B Globex"]);
  // Headings that do not tell both the number and an amount say nothing: the columns are then in the order this desk asks for them.
  for (const headings of ["Invoice no,Sum,Client", "Nr,Amount,Client"]) assert.deepEqual(parse(`${headings}\n9,5,Globex`, { names }).rows, ["9 50000000 B Globex"]);
  // Without the names of its customers every row waits for them, and none is recorded.
  const { rows, strangers } = parseInvoices(S, XERO);
  assert.deepEqual([rows, strangers], [[], [{ name: "Acme Ltd", rows: [2] }, { name: "Globex", rows: [5] }]]);
});

test("a list pasted again after its invoices are recorded leaves them out, whatever has been paid since", () => {
  const have = [recorded(42n, 1250), recorded(43n, 200, B)], names = { Globex: B };
  // 1,000 of the 1,250 have come. The second was recorded for what was left to pay at the time.
  const { rows, already, problems } = parseInvoices(S, XERO.replaceAll('0.00,"1,250.00",', '"1,000.00",250.00,'), { recorded: have, names, symbol: "USDC" });
  assert.deepEqual([rows, problems], [[], []]);
  // And what the list says of them is there to be kept: a customer nobody had named here is the one the invoice was recorded for.
  assert.deepEqual(already.map((r) => [r.number, r.amount, r.customer, r.who, r.label]), [[42n, have[0].amount, A, "Acme Ltd", "INV-0042"], [43n, have[1].amount, B, "Globex", "INV-0043"]]);
  // A name that is known has to be the one it was recorded for.
  const other = parseInvoices(S, XERO, { recorded: have, names: { "Acme Ltd": B, Globex: B } });
  assert.deepEqual([other.rows, other.problems.map((p) => [p.row, /another customer/.test(p.text)])], [[], [[2, true]]]);
  assert.match(parseInvoices(S, XERO, { recorded: [recorded(42n, 1251)], names }).problems[0].text, /another amount/);
  // One recorded for the 200 that were left of it, after more has come, and after all of it has.
  for (const [paid, due] of [["250.00", "50.00"], ["300.00", "0.00"]]) {
    const later = parseInvoices(S, XERO.replace("100.00,200.00", `${paid},${due}`), { recorded: have, names });
    assert.deepEqual([later.problems, later.already.map((r) => r.amount)], [[], have.map((inv) => inv.amount)]);
  }
});

test("a row of an exported list that is not what it seems is a problem, and never an invoice", () => {
  const names = { Acme: A }, wrong = (text, options) => {
    const { rows, settled, strangers, problems } = parseInvoices(S, text, { names, ...options });
    assert.deepEqual([rows, settled, strangers], [[], 0, []], text);
    return problems.map((p) => `${p.row} ${p.text}`).join("; ");
  };
  // A comma before the decimals, in a file that commas divide and nobody put quotation marks in: 1.250,00 must not become 1.25.
  assert.match(wrong(`Invoice Number,Customer,Total\nINV-1,Acme,1.250,00`), /^2 It has more columns than there are headings/);
  assert.match(wrong(`Number,Customer,Total,Currency\n1,Acme,12.50,EUR`, { symbol: "USDC" }), /^2 It is in EUR, and this lockbox holds USDC\.$/);
  assert.match(wrong(`Number,Total,Stellar address,Pay to\n1,12.50,${S.StrKey.encodeContract(Buffer.alloc(32, 9)).slice(1)},x\n2,5,,`), /^2 The customer's address is not a Stellar address.*; 3 It names no customer/);
  assert.match(wrong(`Number,Total,Refund to,Pay to\n1,12.50,${A},${B}`), /^2 It has more than one address/);
  // Without knowing what the lockbox holds, or with nothing said, there is nothing to compare.
  for (const [text, options] of [["1,Acme,12.50,EUR", {}], ["1,Acme,12.50,", { symbol: "USDC" }], ["1,Acme,12.50,usd", { symbol: "USDC" }]]) assert.equal(parse(`Number,Customer,Total,Currency\n${text}`, { names, ...options }).rows.length, 1);
  // An address in a column for it is the customer's, whatever others there are.
  assert.deepEqual(parse(`Number,Total,Wallet address,Pay to\n1,12.50,${B},${A}`).rows, ["1 125000000 B"]);
  // Two invoices that differ only in letters come to the same number, and the contract has one of each.
  const both = "A-12 and B-12 both come to the number 12, which only one invoice can have.", twice = (n) => `Invoice ${n} is in this list twice. If these are lines of one invoice, leave one row, with the whole of it.`;
  const alike = parseInvoices(S, `A-12,1,Acme\nB-12,1,Acme\nA-12,1,Acme\n7,1,Acme\n7.0,1,Acme`, { names });
  assert.deepEqual([alike.rows.map((r) => r.label), alike.problems.map((p) => p.text)], [["A-12", ""], [both, twice(12), twice(7)]]);
  // Also if one of them is recorded, with the same terms by chance. If nobody noted what that one is called, they cannot be told apart.
  for (const [label, problems] of [["A-12", [both]], ["B-12", []], ["", []]]) assert.deepEqual(parse("B-12,1,Acme", { names, recorded: [{ ...recorded(12n, 1), label }] }).problems.map((p) => p.text), problems);
  // One without a number gets a free one, and is not the line of an invoice that has it.
  assert.deepEqual(parse("Number,Customer,Total\n,Acme,5\n7,Acme,5", { names, next: 7n }).problems.map((p) => p.text), ["A row above without a number and 7 both come to the number 7, which only one invoice can have."]);
});

test("a list of lines, a running balance, or no word of what is left to pay does not make invoices of the wrong amount", () => {
  const names = { Acme: A }, read = (text) => {
    const { rows, settled, others, problems } = parseInvoices(S, text, { names, symbol: "USDC" });
    return [rows.map((r) => `${r.number} ${amountText(r.amount)}`), settled, others, problems.map((p) => `${p.row} ${p.text.slice(0, 40)}`)];
  };
  // Two lines of 100 are an invoice of 200, and nothing in such a list says what it comes to.
  assert.deepEqual(read("Num,Name,Memo,Amount\n1037,Acme,Design,100.00\n1037,Acme,Hosting,100.00"), [["1037 100"], 0, [], ["3 Invoice 1037 is in this list twice. If t"]]);
  assert.deepEqual(read("Num,Name,Amount,Balance\n1037,Acme,100.00,100.00\n1038,Acme,50.00,150.00"), [["1037 100"], 0, [], ["3 More is left to pay on it than it comes "]]);
  assert.deepEqual(read("Num,Name,Status,Total,Balance\n1037,Acme,Sent,100.00,\n1038,Acme,Paid,100.00,\n1039,Acme,Sent,,20.00"), [["1039 20"], 1, [], ["2 It does not say what is still to be paid"]]);
  // What is not an invoice is no problem either. What the list calls it is given back, or else its amount.
  assert.deepEqual(read(`Transaction Type,Num,Name,Amount\nInvoice,1,Acme,5.00\nCredit Memo,2,Acme,-5.00\nPayment,,Acme,5.00\nInvoice payment,4,Acme,5.00\nSales Invoice,5,Acme,-$5.00\nInvoice,6,Acme,(5.00)\n,7,Acme,5.00`),
    [["1 5", "7 5"], 0, ["Credit Memo", "Payment", "Invoice payment", "Sales Invoice", "Invoice"], []]);
  assert.deepEqual(read("Num,Name,Amount\n1,Acme,-5.00\n2,Acme,0.00\n3,Acme,0"), [[], 2, ["-5.00"], []]);
  // Two exports pasted one below the other have the headings twice.
  assert.deepEqual(read("Num,Name,Amount\n1,Acme,5.00\nNum,Name,Amount\n2,Acme,6.00"), [["1 5", "2 6"], 0, [], []]);
  assert.deepEqual(read("Num,Name,Amount\n1,Acme,5.00\nName,Num,Amount\nAcme,2,6.00")[3].map((text) => text[0]), ["3", "4"], "in another order they are other columns");
});

test("amounts are read as the program writes them, and say themselves what currency they are in", () => {
  const names = { Acme: A }, read = (text, symbol) => {
    const { rows, problems } = parseInvoices(S, text, { names, symbol });
    return problems.length ? problems.map((p) => p.text).join(" ") : rows.map((r) => amountText(r.amount)).join(" ");
  };
  // Where every amount has a comma and two decimals after it, as in much of Europe, there is only one way to read them.
  const list = (...amounts) => `Number;Customer;Total\n${amounts.map((a, i) => `${i + 1};Acme;${a}`).join("\n")}`;
  assert.equal(read(list("1.250,00", "300,00", "12,50", "1.250.000,00")), "1250 300 12.5 1250000");
  assert.match(read(list("1.250,00", "300,00", "1,250")), /has a comma before its decimals.*has a comma before its decimals.*could be 1250 or 1.25/, "one that may be written the other way, and none is read");
  assert.match(read(`1;1250,00;Acme`), /Write a point there: 1250.00\./, "typed by hand, it is asked for");
  for (const [amount, symbol, answer] of [["$1,250.00", "USDC", "1250"], ["US$ 5.00", "USDC", "5"], ["1.250,00 €", "EURC", "1250"], ["€5.00", "USDC", "It is in EUR, and this lockbox holds USDC."], ["£5.00", "USDC", "It is in GBP, and this lockbox holds USDC."],
    ["₹5.00", "USDC", "It is in INR, and this lockbox holds USDC."], ["A$5.00", "USDC", "It is in A$, and this lockbox holds USDC."], ["5.00 USDC", "USDC", "5"], ["USD 5.00", "USDC", "5"], ["5 XLM", "USDC", "It is in XLM, and this lockbox holds USDC."], ["$5", "XLM", "It is in USD, and this lockbox holds XLM."]]) {
    assert.equal(read(list(amount), symbol), answer, amount);
    if (!amount.includes(",0")) assert.equal(read(`1;${amount};Acme`, symbol), answer, `${amount}, typed by hand`);
  }
  // A column for the currency has the last word.
  assert.match(read("Number,Customer,Total,Currency\n1,Acme,$5.00,AUD", "USDC"), /It is in AUD/);
  for (const amount of ["five", "5 each", "$", "5.00 USD 5"]) assert.match(read(list(amount), "USDC"), /Enter an amount like 25/, amount);
});

test("a file is read as whatever wrote it wrote it", () => {
  const text = "INV-1;5;Café Zoë 5 €";
  assert.equal(textOf(new TextEncoder().encode(text)), text);
  assert.equal(textOf(new TextEncoder().encode(`\ufeff${text}`)), text);
  assert.equal(textOf(Buffer.from(`\ufeff${text}`, "utf16le")), text);
  assert.equal(textOf(Uint8Array.from([...text].map((c) => (c === "€" ? 0x80 : c.charCodeAt(0))))), text, "as Excel saves it on Windows");
  assert.throws(() => textOf(Uint8Array.of(0x50, 0x4b, 3, 4)), /This file is a workbook/);
  // Two bytes tell a workbook, and two others that kind of Unicode. One of them does not.
  for (const like of ["Price,Client", "SKU,Client", "\xff,1", "1\xfe"]) assert.equal(textOf(Uint8Array.from([...like].map((c) => c.charCodeAt(0)))), like);
});

/** A lockbox after one movement of each kind, as `read` gives it. */
function moved() {
  const [paid, late] = [{ number: 42n, label: "INV-0042", who: "Acme Ltd", customer: A }, { number: 43n, label: "", who: "", customer: B }];
  const entries = [
    [2, 42n, 1_250_0000000n, 1_250_0000000n], [2, 43n, 12_5000000n, 10_0000000n], [4, 2n, 2_5000000n, 0n], [6, 0n, 70_0000001n, 0n], [3, 43n, 70_0000001n, 70_0000001n], [5, 0n, 1_330_0000001n, 0n],
    [1, 42n, 3n, 0n], [9, 42n, 50_0000000n, 0n], [7, 0n, 50_0000003n, 0n], [8, 0n, 50_0000003n, 0n],
  ].map(([kind, reference, amount, applied], i) => ({ entry: BigInt(i + 1), kind, reference, amount, applied, time: 1_798_000_000n + BigInt(i) * 86_400n }));
  assert.deepEqual([...new Set(entries.map((e) => String(e.kind)))].sort(), Object.keys(KINDS), "one of each");
  return { invoices: [paid, late], filed: [{ receipt: 1, invoice: 42n, refund_to: A, who: "Acme Ltd" }, { receipt: 2, invoice: 43n, refund_to: B, who: "" }], journal: { entries } };
}

test("the statement has every movement as a bank would, and ends with what the lockbox holds", () => {
  const lines = statement(moved());
  assert.deepEqual(lines.map((l) => [Number(l.amount) / 1e7, l.payee === B ? "B" : l.payee, l.what, l.reference]), [
    [1250, "Acme Ltd", "Invoice INV-0042", "INV-0042"],
    [10, "B", "Invoice 43", "43"], [2.5, "B", "More than was due on invoice 43", "43"],
    [-2.5, "B", "Paid back, invoice 43", "43"],
    [70.0000001, "", "Came with no explanation", ""],
    [-70.0000001, "", "No longer unexplained: it was for invoice 43", ""], [70.0000001, "B", "Invoice 43", "43"],
    [-1330.0000001, "Treasury", "Moved to the treasury", ""],
    [0.0000003, "Acme Ltd", "More than was due on invoice INV-0042", "INV-0042"],
    [50, "", "Paid in by the seller for a credit note, invoice INV-0042", "INV-0042"],
    [-50.0000003, "", "Taken back by the issuer of the currency", ""], [50.0000003, "", "Paid in for what the issuer took back", ""],
  ]);
  assert.deepEqual(lines.map((l) => l.balance), lines.map((_, i) => lines.slice(0, i + 1).reduce((sum, l) => sum + l.amount, 0n)));
  assert.equal(lines.at(-1).balance, 50_0000003n);
  // An invoice the server has not told of yet is called by its number.
  assert.deepEqual(statement({ ...moved(), invoices: [], filed: [] }).slice(0, 4).map((l) => [l.payee, l.reference]), [["", "42"], ["", "43"], ["", "43"], ["", "2"]]);
});

test("a period's statement begins where the one before it was closed", () => {
  const now = { ...moved(), snapshots: [{ period: 1, entries: 3n }, { period: 2, entries: 3n }, { period: 3, entries: 6n }] }, whole = statement(now);
  const [one, two, three, four] = [1, 2, 3, 4].map((p) => statement(now, p));
  assert.deepEqual([one.length, two.length, three.length, four.length, [...one, ...three, ...four]], [4, 0, 4, 4, whole]);
  assert.equal(statementCsv(now, 2), "Date,Amount,Payee,Description,Reference,Balance\n");
  // One the server has not told of yet is not taken for the beginning.
  assert.throws(() => statement({ ...now, snapshots: now.snapshots.slice(1) }, 2), /Where period 2 begins is not known yet/);
  assert.equal(statement(moved(), 1).length, whole.length);
});

test("the statement is a file that a bank might have sent", () => {
  const rows = statementCsv(moved()).trimEnd().split("\n");
  assert.deepEqual([rows[0], rows[1], rows[4], rows[5]], ["Date,Amount,Payee,Description,Reference,Balance", "2026-12-23,1250.00,Acme Ltd,Invoice INV-0042,INV-0042,1250.00",
    `2026-12-25,-2.50,${B},"Paid back, invoice 43",43,1260.00`, "2026-12-26,70.0000001,,Came with no explanation,,1330.0000001"]);
  // What starts like a formula would be one in a spreadsheet; a sum that went out only looks like it.
  assert.equal(csv([["=1+1", "@x", "-3.50", "-x", "+44"], ['say "hi"', "a,b", "two\nlines", "", "7"]]), `'=1+1,'@x,-3.50,'-x,'+44\n"say ""hi""","a,b","two\nlines",,7\n`);
});
