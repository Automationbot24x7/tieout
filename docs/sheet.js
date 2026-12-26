// What a seller's own books and the lockbox tell each other: a list of
// invoices going in, as a person types it or an accounting program exports
// it, and what has happened to the money coming out, as a bank would state
// it. No page code, and nothing here asks the network anything.
import { MAX_NUMBER, isNumber, withNumber } from "./invoice.js";
import { timeOf } from "./journal.js";
import { fromUnits, toUnits } from "./base.js";

// ---- reading what somebody pasted ----------------------------------------------------

/** The text of a file: in UTF-8, as most programs write one, or as Excel does when it is not told to. */
export function textOf(bytes) {
  const as = (encoding, options) => new TextDecoder(encoding, options).decode(bytes);
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) throw new Error("This file is a workbook. Save it as CSV first, or copy its rows and paste them.");
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return as("utf-16le");
  try {
    return as("utf-8", { fatal: true });
  } catch {
    return as("windows-1252");
  }
}

/**
 * Rows of cells from pasted text, given what divides the cells, each with its
 * place in the text. A row in which a quotation mark opens and never closes
 * is marked: what comes after cannot be told apart from it.
 */
function table(text, divider) {
  const rows = [{ cells: [""] }];
  let quoted = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], { cells } = rows.at(-1), last = cells.length - 1;
    if (quoted) {
      if (c !== '"') cells[last] += c;
      else if (text[i + 1] === '"') cells[last] += text[++i];
      else quoted = null;
    } else if (c === '"' && !cells[last].trim()) quoted = rows.at(-1);
    else if (c === divider) cells.push("");
    else if (c === "\n") rows.push({ cells: [""] });
    else cells[last] += c;
  }
  return rows.map((row, i) => ({ place: i + 1, open: row === quoted, cells: row.cells.map((cell) => cell.trim()) }))
    .filter(({ cells }) => cells.some(Boolean));
}

/** An address that can be named as an invoice's customer: an account or a contract, or either with a customer number in it. */
export function isCustomer(S, text) {
  return ["isValidEd25519PublicKey", "isValidContract", "isValidMed25519PublicKey", "isValidMuxedContract"].some((is) => S.StrKey[is](text));
}

/** Whether there is a secret key in a text. One pasted by mistake must not be kept, shown or sent on, as a note would be. */
export const hasSecret = (S, text) => [...text.matchAll(/(?=(S[A-Z2-7]{55}))/g)].some(([, key]) => S.StrKey.isValidEd25519SecretSeed(key));

/** A number with a point before its decimals and commas, if any, between groups of digits: 1,250.50, or 1,25,000.50 as in India. */
const POINTED = /^(\d+|[1-9]\d{0,2}(,\d{3})+|[1-9]\d?(,\d{2})+,\d{3})(\.\d+)?$/;
const swapped = (text) => text.replace(/[.,]/g, (c) => (c === "." ? "," : "."));
/** Whether an amount shows by itself that the point is what stands before decimals: 12.50 does, and 1,250 does not. */
const showsPoint = (text) => POINTED.test(text) && !POINTED.test(swapped(text));

/**
 * An amount as somebody wrote it, in units. Half the world writes 1.25 as
 * 1,25 and 1250 as 1.250. An invoice's amount cannot be changed once it is
 * recorded, so one that could be read both ways is refused, unless `pointed`
 * says that others written with it settle the question.
 */
export function amountOf(text, { pointed = false } = {}) {
  const other = POINTED.test(swapped(text));
  if (!POINTED.test(text)) {
    if (other) throw new Error(`"${text}" has a comma before its decimals. Write a point there: ${swapped(text).replace(/,/g, "")}.`);
  } else if (other && /\D/.test(text) && !pointed) {
    throw new Error(`"${text}" could be ${text.replace(/\D/, "")} or ${text.replace(/\D/, ".").replace(/\.?0+$/, "")}. Write the one it is.`);
  }
  return toUnits(POINTED.test(text) ? text.replace(/,/g, "") : text);
}
/** The reverse, written so that it can be read one way only: 1250.5, and 1.1250 rather than 1.125. */
export const amountText = (units) => fromUnits(units).replace(/,/g, "").replace(/\.\d{3}$/, "$&0");

/** What somebody calls an invoice. Where that is a number, a spreadsheet may have written it its own way: 7 as 7.0, or 1200 as 1,200.00. */
function nameOf(id) {
  if (!/^\d[\d.,]*$/.test(id)) return id;
  if (/^\d{1,3}[.,]000$/.test(id)) throw new Error(`"${id}" could be ${id.slice(0, -4)} or ${id.replace(/\D/, "")}. Write it without a point or comma.`);
  const whole = id.replace(/[.,]0{1,2}$/, "");
  if (/^\d{1,3}(,\d{3})+$/.test(whole) || (whole !== id && /^\d{1,3}(\.\d{3})+$/.test(whole))) return whole.replace(/\D/g, "");
  if (/^\d+$/.test(whole)) return whole;
  if (id.includes(",")) throw new Error(`"${id}" is not a whole number, nor a name with one in it.`);
  return id;
}
/** The number an invoice gets from its name: the digits in it. Empty if it has none. */
function digitsOf(name) {
  if (/^\d+([.,]\d+)?E\+\d+$/i.test(name)) throw new Error(`"${name}" is a long number that the spreadsheet has shortened. Widen its column and copy it again.`);
  const digits = name.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
  if (name && !digits) throw new Error(`"${name}" has no digits in it to number the invoice by.`);
  if (digits === "0") throw new Error("Invoices are numbered from 1.");
  if (digits && !isNumber(digits)) throw new Error(`The number is larger than ${MAX_NUMBER}, the largest the contract can take.`);
  return digits;
}

// ---- whom an invoice is for --------------------------------------------------------------

/** A customer's name as it is looked up: capitals, and how many spaces there are, do not count. */
export const nameKey = (name) => name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

/** The address and the name in what stands for a customer: "G…", "Acme Ltd", or both, as in "Acme Ltd <G…>". */
function partsOf(S, text) {
  const [address = null, another] = (text.match(/[A-Z2-7]{56,}/g) ?? []).filter((word) => isCustomer(S, word));
  if (another) throw new Error("It has two addresses in it, and an invoice has one customer.");
  if (!address && /[A-Z2-7]{40}/i.test(text)) throw new Error("The customer's address is not a Stellar address. A character may be missing or wrong.");
  const name = address ? text.replace(new RegExp(`[<([]?${address}[>)\\]]?`), " ") : text;
  return { address, who: name.replace(/\s+/g, " ").replace(/^[\s:;,=–—-]+|[\s:;,=–—-]+$/g, "") };
}

/** The customers who have a name, `{ customer, who }`, by how it is looked up. From `{ "Acme Ltd": "G…" }`. */
const bookOf = (names) => new Map(Object.entries(names).map(([who, customer]) => [nameKey(who), { customer, who }]));

/**
 * Whom somebody means: `{ customer, who }`, an address and a name for it, if
 * it has one. A name alone will do if it is in `names`, which has the address
 * of each: `{ "Acme Ltd": "G…" }`. It is then the name as it is there.
 */
export function customerOf(S, text, names = {}) {
  const { address, who } = partsOf(S, text);
  if (!address && !who) throw new Error("Say who the customer is.");
  const known = address ? { customer: address, who } : bookOf(names).get(nameKey(who));
  if (!known) throw new Error(`There is no address for "${who}" yet. Write it after the name, this once: ${who} G…`);
  return known;
}

// ---- a list of invoices ---------------------------------------------------------------------

/**
 * What the columns of a list are called by the programs that export one, and
 * by people, the surest first. Only letters and digits are compared. `due` is
 * what is still to be paid, and `amount` what the whole invoice comes to.
 */
const HEADINGS = {
  id: ["yournumber", "invoicenumber", "invoiceno", "invoicenum", "invno", "invoice", "number", "num", "no"],
  due: ["invoiceamountdue", "amountremaining", "amountdue", "balancedue", "openbalance", "balance"],
  amount: ["invoicetotal", "totalamount", "total", "invoiceamount", "amount"],
  customer: ["contactname", "customername", "clientname", "customer", "client", "contact", "name"],
  address: ["customersaddress", "stellaraddress", "walletaddress", "wallet", "address"],
  note: ["note", "notes", "reference", "memo", "memodescription", "description"],
  currency: ["currency", "currencycode"],
  status: ["status", "invoicestatus", "state"],
  kind: ["type", "transactiontype"],
};
/** Which columns hold what, if these are the headings of a list, and null if not. */
function headingsIn({ cells }) {
  const heads = cells.map((cell) => cell.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const columns = Object.fromEntries(Object.entries(HEADINGS).map(([what, names]) => [what, names.map((name) => heads.indexOf(name)).filter((i) => i >= 0)]));
  return columns.id.length && columns.due.length + columns.amount.length ? { headed: true, columns, width: cells.length, heads: cells.join() } : null;
}
/** A list that does not say: its columns are in the order this desk asks for them. */
const UNNAMED = { headed: false, columns: { ...Object.fromEntries(Object.keys(HEADINGS).map((what) => [what, []])), id: [0], amount: [1], customer: [2], note: [3] }, width: 4 };

/** What programs say of an invoice that nobody has to pay any more, or not yet; and of what else is in their lists. */
const SETTLED = /^(auto-?paid|paid|closed|void(ed)?|deleted|cancell?ed|written off|uncollectible|draft|submitted|(awaiting|pending) approval)$/i;
const isInvoice = (kind) => /invoice|^accrec$/i.test(kind) && !/credit|payment/i.test(kind);

const SIGNS = { $: "USD", US$: "USD", "€": "EUR", "£": "GBP", "₹": "INR" };
/** What is in the cell of an amount, `{ figure, currency }`: "$1,250.00", "1.250,00 €" and "1250 USDC" say what they are in. */
function moneyIn(text) {
  const [, before, figure, after] = /^([A-Z]{0,3}[$€£₹]|[A-Z]{3,12})?\s*(-?[\d.,]+)\s*([$€£₹]|[A-Z]{3,12})?$/.exec(text) ?? [text, "", text, ""], sign = before || after || "";
  return { figure, currency: SIGNS[sign] ?? sign };
}

/**
 * The rows of a list, and what is in its columns. A program can put a title
 * over the headings. What divides the columns, tabs from a spreadsheet,
 * commas or semicolons from a file, is whatever makes headings of the first
 * rows or, without any, puts an address or a name that is known in the third
 * column: a note can contain any of the three.
 *
 * And how the amounts are to be read. `pointed`: one of them shows that the
 * point is what stands before decimals. `swap`: it is the comma, in a list
 * where every amount has one, and two decimals after it, as a program in much
 * of Europe writes them.
 */
function layout(text, names) {
  const book = bookOf(names);
  const layouts = ["\t", ";", ","].map((divider) => {
    const list = table(text, divider), at = list.slice(0, 10).findIndex(headingsIn);
    return { divider, book, list: list.slice(at + 1), ...(at < 0 ? UNNAMED : headingsIn(list[at])) };
  });
  const fits = ({ cells: [, , third = ""] }) => /[GMCW][A-Z2-7]{55}/.test(third) || book.has(nameKey(third));
  const how = layouts.find((l) => l.headed) ?? layouts.find((l) => l.list.some(fits)) ?? layouts.find(({ divider }) => divider === "," || text.includes(divider));
  const figures = how.list.flatMap(({ cells }) => [...how.columns.due, ...how.columns.amount].map((at) => moneyIn(cells[at] ?? "").figure)).filter(Boolean);
  return { ...how, pointed: figures.some(showsPoint), swap: how.headed && figures.every((figure) => /^-?[\d.]+,\d\d$/.test(figure)) };
}

/** Turns down a row that is not what it seems, or has what nobody should paste. */
function insistOn(S, { cells, open }, { headed, width }) {
  if (cells.some((cell) => hasSecret(S, cell))) throw new Error("It has a secret key in it. Do not paste one anywhere: a customer's address starts with G or C.");
  if (open || cells.some((cell) => /\n/.test(cell) && /[GMCW][A-Z2-7]{55}/.test(cell))) {
    throw new Error("A quotation mark opens in this row and does not close in it, so it takes in the rows below.");
  }
  // An amount written 1.250,00 in a file that commas divide is two cells, and all that follow have moved.
  if (cells.slice(width).some(Boolean)) {
    throw new Error(headed ? "It has more columns than there are headings."
      : "It has more than four columns: number, amount, customer, note. A list with others needs headings that say which is which, such as Invoice number, Total and Customer.");
  }
}

/**
 * Whom a row names, `{ customer, who }`: in the column for the customer or
 * the one for an address or, if the list has headings, by an address in any
 * other. No `customer` if it is a name nobody has given an address.
 */
function whomIn(S, { cells }, said, { headed, book }) {
  const { address, who } = partsOf(S, said.customer);
  const places = [[address, partsOf(S, said.address).address], headed ? cells : []].map((some) => [...new Set(some.filter((cell) => cell && isCustomer(S, cell)))]);
  const [customer, another] = places.find((some) => some.length > 0) ?? [];
  if (another) throw new Error("It has more than one address, and nothing says which is the customer's.");
  if (customer) return { customer, who };
  if (!who) throw new Error("It names no customer. The columns are: number, amount, customer, note.");
  if (!/\p{L}/u.test(who)) throw new Error(`"${who}" is neither a customer's name nor a Stellar address.`);
  return book.get(nameKey(who)) ?? { customer: null, who };
}

/** What a row has in each of the columns. */
const cellsOf = ({ cells }, { columns }) => Object.fromEntries(Object.entries(columns).map(([what, places]) => [what, places.map((at) => cells[at]).find(Boolean) ?? ""]));

/**
 * The names that have an address: those that had one before, and those that a
 * row of the list gives one. Then the other rows need no more than the name,
 * wherever they stand. A name that two rows give two addresses is left as it was.
 */
function bookWith(S, how) {
  const given = new Map();
  for (const row of how.list) {
    try {
      const said = whomIn(S, row, cellsOf(row, how), { ...how, book: new Map() }), name = nameKey(said.who);
      if (said.customer && name) given.set(name, given.has(name) && given.get(name)?.customer !== said.customer ? null : said);
    } catch { /* What is wrong with the row is said when it is its turn. */ }
  }
  return new Map([...how.book, ...[...given].filter(([, said]) => said)]);
}

/** What a row says is still to be paid, what the invoice comes to, and in what currency. Without a column for the first, the two are the same. */
function amountsIn(said, over, { headed, columns, pointed, swap }) {
  const read = (text) => {
    const { figure } = moneyIn(text), amount = swap ? swapped(figure) : figure;
    return headed && /^0+(\.0+)?$/.test(amount) ? 0n : amountOf(amount, { pointed: pointed || swap });
  };
  const separate = columns.due.length > 0;
  if (separate && !said.due && !over) throw new Error("It does not say what is still to be paid on it.");
  const due = separate ? (said.due ? read(said.due) : 0n) : read(said.amount), total = said.amount ? read(said.amount) : due;
  // As in a report whose balance is a running one.
  if (due > total) throw new Error("More is left to pay on it than it comes to, so one of its columns is not what the heading says.");
  return { due, total, currency: said.currency || moneyIn(said.due || said.amount).currency };
}

/**
 * Invoices from pasted text, one a row: number, amount, customer, and a note
 * if wanted. A first row without a digit in it is a heading. Or the list an
 * accounting program exports, as it is: its headings then say which column
 * is which. What else is in such a list is passed over: drafts, invoices with
 * nothing left to pay, what is not an invoice, and the further lines of an
 * invoice that has several.
 *
 * The contract numbers invoices with a whole number. Of "INV-2026-0042" the
 * digits are taken, and what it is called is kept as its `label`. A row
 * without a number gets the next free one.
 *
 * A customer is an address, or a name that `names` has an address for:
 * `{ "Acme Ltd": "G…" }`. A name is given one by writing both, "Acme Ltd G…",
 * in any one row.
 *
 * `recorded` are the lockbox's invoices, as `read` gives them. A row that is
 * one of them, with the same terms, is left out, so the whole of a list that
 * has grown can be pasted again. With `symbol`, the lockbox's currency, a
 * row that says it is in another one is not taken.
 *
 * Returns `rows`, what can be recorded; `already`, what is recorded already;
 * `alike`, the rows that have no number to tell by, and the customer and the
 * amount of an invoice recorded already, as `{ number, like }`; `settled`,
 * how many there is nothing to pay on; `others`, what the rest that was
 * passed over is said to be; `strangers`, the names that have no address yet
 * and the rows they are in; and `problems`, what is wrong with the rest, by
 * row. Nothing is guessed at: "1.250,50" is a problem, not an amount, unless
 * the whole of an exported list is written that way.
 */
export function parseInvoices(S, text, { next = 1n, recorded = [], names = {}, symbol = "" } = {}) {
  const rows = [], already = [], alike = [], others = [], problems = [], strangers = new Map();
  const known = new Map(recorded.map((inv) => [String(inv.number), inv])), matched = new Set();
  // The numbers that are taken. And the rows so far, by what they call the invoice, and what each number was called.
  const used = new Set(known.keys()), lines = new Map(), called = new Map();
  const how = layout(text, names), { headed, columns } = how, book = bookWith(S, how);
  let free = BigInt(next), settled = 0;

  for (const [i, row] of how.list.entries()) {
    const said = cellsOf(row, how), { id, note } = said;
    // Headings in other words, or once more; and under an exported list, its sum.
    if (headed ? row.cells.join() === how.heads || (!/\d/.test(id) && !said.customer && !row.cells.some((cell) => isCustomer(S, cell)))
      : i === 0 && !/\d/.test(id + said.amount + said.customer)) continue;
    try {
      insistOn(S, row, how);
      const below = headed && [said.due, said.amount].find((text) => /^[^\d]*-|^\(.*\)$/.test(text));
      if (below || (said.kind && !isInvoice(said.kind))) {
        others.push(said.kind || below);
        continue;
      }
      // One with several lines is exported as several rows, each saying the same of the whole invoice, or nothing. What is due is said of no single line.
      const before = columns.due.length > 0 && id && lines.get(id);
      if (before && ["customer", "due", "amount"].every((what) => ["", before[what]].includes(said[what]))) continue;
      lines.set(id, said);

      const over = SETTLED.test(said.status), { customer, who } = whomIn(S, row, said, { headed, book }), { due, total, currency } = amountsIn(said, over, how);
      // Part of it may have been paid since, or before it was recorded for the rest.
      const comesTo = (inv) => due <= inv.amount && inv.amount <= total, whose = (inv) => withNumber(S, inv.customer, inv.customerId);
      const is = (inv) => comesTo(inv) && [null, whose(inv)].includes(customer);
      const label = nameOf(id);
      let digits = digitsOf(label);
      if (!digits) {
        while (used.has(String(free))) free++;
        digits = String(free);
        const twin = customer && recorded.find((inv) => is(inv) && !matched.has(inv.number));
        if (twin) {
          matched.add(twin.number);
          alike.push({ number: free, like: twin.number });
        }
      }
      const terms = { number: BigInt(digits), amount: due, customer, who, label: label === digits ? "" : label, note };
      const inv = known.get(digits), other = called.get(digits) ?? (inv?.label && terms.label ? inv.label : label);
      if (other !== label) throw new Error(`${other || "A row above without a number"} and ${label} both come to the number ${digits}, which only one invoice can have.`);
      if (called.has(digits)) throw new Error(`Invoice ${digits} is in this list twice. If these are lines of one invoice, leave one row, with the whole of it.`);
      if (inv && !is(inv)) {
        throw new Error(`Invoice ${digits} is already recorded, with another ${comesTo(inv) ? "customer" : "amount"}. Its terms cannot change: cancel it and use a new number.`);
      }
      if (inv) already.push({ ...terms, amount: inv.amount, customer: whose(inv) });
      else if (due === 0n || over) settled += 1;
      else if (symbol && !symbol.toUpperCase().includes(currency.toUpperCase())) throw new Error(`It is in ${currency}, and this lockbox holds ${symbol}.`);
      else if (customer) rows.push(terms);
      else strangers.set(nameKey(who), { name: who, rows: [...(strangers.get(nameKey(who))?.rows ?? []), row.place] });
      used.add(digits);
      called.set(digits, label);
    } catch (err) {
      problems.push({ row: row.place, text: err.message });
    }
  }
  return { rows, already, alike, settled, others, strangers: [...strangers.values()], problems };
}

/**
 * Rows as text that `parseInvoices` reads back as they are, every number
 * written out. A list that got only part of the way can then be recorded
 * again without the rows that had no number of their own getting new ones.
 */
export const invoicesText = (rows) => rows.map((r) => [r.label || String(r.number), amountText(r.amount), `${r.who} ${r.customer}`.trim(), r.note]
  .map((cell) => (/^\s*"|[\t\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join("\t")).join("\n");

// ---- what comes back out ------------------------------------------------------------------------

/** Rows as a CSV file. A spreadsheet takes text that starts like a formula for one, so a quotation mark goes before it. */
export const csv = (rows) => rows.map((cells) => cells.map((value) => {
  const text = /^[=+\-@\t\r]/.test(value) && !/^-[\d.]+$/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}).join(",")).join("\n") + "\n";

/**
 * A lockbox, as `read` gives it, the way a bank would state it: every
 * movement of its money in order, from whom or to whom, what for, and the
 * balance after it.
 *
 * Accounting programs take in such a list from any bank, and look for the
 * invoice that a payment is for by its reference and its amount. So what
 * paid an invoice is a line of its own, with the invoice called what the
 * seller calls it, and what was more than was due is another. Money that
 * came with no explanation goes out again on the day it is released to an
 * invoice, and comes in for that invoice.
 *
 * With a `period`, only what happened in that one, which begins where the
 * one before was closed. Those of all the periods, one after the other, are
 * the whole.
 */
export function statement({ invoices, filed, journal, snapshots }, period = null) {
  const closed = new Map([[0, 0n], ...(snapshots ?? []).map((s) => [s.period, s.entries])]);
  if (period !== null && !closed.has(period - 1)) throw new Error(`Where period ${period} begins is not known yet. Try again in a moment.`);
  const byNumber = new Map(invoices.map((i) => [i.number, i])), byReceipt = new Map(filed.map((r) => [BigInt(r.receipt), r]));
  const lines = [];
  let balance = 0n;
  for (const e of journal.entries) {
    const receipt = e.kind === 4 ? byReceipt.get(e.reference) : null, number = receipt ? receipt.invoice : e.reference, inv = byNumber.get(number);
    const reference = inv?.label || String(number), customer = inv?.who || inv?.customer || "", over = e.amount - e.applied;
    const line = (amount, payee, what, about = "") => {
      balance += amount;
      lines.push({ entry: e.entry, time: e.time, amount, payee, what, reference: about, balance });
    };
    if (e.kind === 3) line(-e.amount, "", `No longer unexplained: it was for invoice ${reference}`);
    if (e.kind <= 3) {
      if (e.applied > 0n) line(e.applied, customer, `Invoice ${reference}`, reference);
      if (over > 0n) line(over, customer, `More than was due on invoice ${reference}`, reference);
    } else if (e.kind === 4) line(-e.amount, receipt?.who || receipt?.refund_to || "", `Paid back, invoice ${reference}`, reference);
    else if (e.kind === 5) line(-e.amount, "Treasury", "Moved to the treasury");
    else if (e.kind === 6) line(e.amount, "", "Came with no explanation");
    else if (e.kind === 7) line(-e.amount, "", "Taken back by the issuer of the currency");
    else if (e.kind === 8) line(e.amount, "", "Paid in for what the issuer took back");
    else line(e.amount, "", `Paid in by the seller for a credit note, invoice ${reference}`, reference);
  }
  return period === null ? lines : lines.filter((l) => l.entry > closed.get(period - 1) && l.entry <= (closed.get(period) ?? l.entry));
}

/** The same as a file, in the columns that accounting programs know from banks. */
export function statementCsv(now, period) {
  const money = (n) => fromUnits(n).replace(/,/g, "").replace(/^(-?\d+)(?:\.(\d))?$/, (_, whole, tenth = "0") => `${whole}.${tenth}0`);
  return csv([["Date", "Amount", "Payee", "Description", "Reference", "Balance"],
    ...statement(now, period).map((l) => [timeOf(l).slice(0, 10), money(l.amount), l.payee, l.what, l.reference, money(l.balance)])]);
}
