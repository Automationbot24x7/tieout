// A seller's lockbox, opened and run: what desk.html does, without the page.
//
// Like invoice.js this module has no page code in it and takes the Stellar
// SDK as an argument, so the same calls serve a page, a script or somebody's
// invoicing system. `npm run seller` runs every one of them on testnet.
//
// Nothing here holds a key. Each action is returned as an unsigned
// transaction for whoever may take it, and only if signing it would
// authorise that one action and nothing else.
import { createCurrencies } from "./currency.js";
import { USUAL_FEE, authorisesOnly, standing, withNumber } from "./invoice.js";
import { PAGE, entriesIn, eventReader, eventsOf, journalHash, oldestKept, pagesOf } from "./journal.js";
import { fromHex, hex, instanceStorage, ledgerKeys, plain, readAsOf, readEntries, stored, WANTS_MEMO } from "./ledger.js";
import { laneIn, laneKeys } from "./payin.js";
import { nameKey } from "./sheet.js";
import { contractAddress, deriveInvoiceAddress, fromUnits } from "./base.js";

/** Most invoices one transaction can record, and collect. Mirror the contract; `npm test` checks that they do. */
export const MAX_RECORDS = 20;
export const MAX_BATCH = 10;

/**
 * What is usual, in stroops, for calls that cost more than others; more than
 * that is asked about. The ones only a seller makes also pay for keeping the
 * contract's code on the network for 120 days from then, about 1 XLM for each
 * day nobody has paid for yet, and a new lockbox pays as long for itself.
 * Putting the code there in the first place costs about 7. Collecting costs
 * a little for each invoice.
 */
const SELLERS_FEE = 50_000_000n, UPLOAD_FEE = 100_000_000n, collectingFee = (many) => USUAL_FEE + 1_000_000n * BigInt(many);

/** About how many ledgers close in a week. */
const WEEK = 120_960;
/** A pay-in account goes into its invoice's link while it has this many ledgers left, some five days. The invoice's page shows none with less than four. */
const WORTH_NAMING = 86_400;

const range = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
const sum = (items, of) => items.reduce((total, x) => total + of(x), 0n);
const least = (a, b) => (a < b ? a : b);
const most = (a, b) => (a > b ? a : b);
const atLeast0 = (n) => most(n, 0n);
const GONE = "There is no contract at that address on testnet.";
/** What a proposal cites: a transaction, and which of its transfers to the lockbox is meant, counted from zero. */
const citation = ({ tx, index }) => `${tx}:${index}`;

// ---- money that came with nothing to say what it is for ------------------------------

/**
 * Which transfers into a lockbox it could not explain, and so parked. Both
 * lists are as the network published them, each with its place, `id`.
 *
 * The lockbox's own calls bring money in by transfer too: `pay`, `cover` and
 * `credit_note` from whoever signed them, `collect` and `rescue` from an
 * address it derives. Each publishes its event straight after its transfer,
 * so an event accounts for the last transfer before it in the same
 * transaction. What is left when those are taken away is money somebody
 * simply sent.
 *
 * Only the order counts. One transaction can hold several calls and
 * transfers besides, and whoever writes it chooses the senders and amounts:
 * if those were compared, a payment could be passed off as money nobody has
 * explained, and then be released a second time.
 */
export function unexplained(transfers, events, token) {
  const inOrder = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));
  const left = new Map();
  for (const t of inOrder(transfers)) {
    const same = left.get(t.tx) ?? [];
    left.set(t.tx, [...same, { ...t, index: same.length }]);
  }
  for (const { id, tx, topics: [name], data } of inOrder(events)) {
    const brought = name === "covered" || (name === "credit_note" && data.credit > 0n) || (name === "received" && [data.rail].flat()[0] !== "Released") || (name === "rescued" && data.token === token);
    const same = left.get(tx) ?? [], at = brought ? same.findLastIndex((t) => t.id < id) : -1;
    if (at >= 0) same.splice(at, 1);
  }
  return [...left.values()].flat();
}

/**
 * Which open invoice a transfer nobody has explained was probably meant
 * for, and what speaks for it, or null. It is a suggestion for a person to
 * check: an amount alone can fit the wrong customer's invoice.
 */
export function suggest({ from, amount, reference }, invoices) {
  const open = invoices.filter((i) => i.due > 0n);
  const theirs = open.filter((i) => i.customer === from), exact = (list) => list.filter((i) => i.due === amount);
  for (const [list, why] of [
    [open.filter((i) => String(i.number) === reference), "The sender gave its number."],
    [exact(theirs), "Its customer sent this, and it is what is due."],
    [theirs, "Its customer sent this."],
    [exact(open), "The amount is what is due on it. Its customer is not who sent this, so ask first."],
  ]) if (list.length === 1) return { invoice: list[0], why };
  return null;
}

/** Unexplained transfers a desk lists. Anyone can send dust, and any amount of it; those with the most left to release are kept. */
export const MAX_STRAYS = 50;

/**
 * Searches ledgers from the newest back until `look` says it has found
 * enough. `gaps` holds what has not been searched yet, as `[from, before]`,
 * oldest first, and is brought up to date, so that a later call goes on
 * where this one stopped and no ledger is searched twice. Ledgers older
 * than `first` are given up: the network no longer has them.
 *
 * The public server stops a search that takes it ten seconds, so a stretch
 * it could not manage is asked for again in halves.
 */
export async function searchBack(gaps, { first, look, step = 2_000, patience = 8_000, clock = Date.now }) {
  const started = clock();
  while (gaps.length > 0 && clock() - started < patience) {
    const [from, before] = gaps.at(-1);
    const start = Math.max(from, first, before - step);
    if (start >= before) {
      gaps.length = 0;
      return;
    }
    let enough;
    try {
      enough = await look(start, before);
    } catch (err) {
      if (step <= 125) throw err;
      step = Math.ceil(step / 2);
      continue;
    }
    if (start === from) gaps.pop();
    else gaps[gaps.length - 1] = [from, start];
    if (enough) return;
    step = Math.min(2 * step, 8_000);
  }
}

/** What has come for an invoice and is not booked: at its own address, and in its pay-in accounts. */
export const arrived = ({ waiting, lanes }) => waiting + lanes.reduce((sum, l) => sum + l.held, 0n);

/**
 * Whether what has come for an invoice is worth booking without being asked:
 * it settles the invoice, or is a hundredth of it. Sending a speck of dust
 * to every invoice costs next to nothing, and each collection costs whoever
 * makes it a fee, so dust is left where it is until somebody wants it.
 * What the issuer has frozen cannot be moved by anyone.
 */
export const worthCollecting = (invoice) => {
  const n = arrived(invoice);
  return n > 0n && !invoice.frozen && (n * 100n >= invoice.amount || (invoice.due > 0n && n >= invoice.due));
};

/**
 * What a credit note of `amount` does to an invoice, as `read` gives it. What
 * is still owed shrinks first. `credit` is the rest: it had been paid, so the
 * seller pays it back.
 */
export function creditNote(invoice, amount) {
  const left = invoice.status === "Cancelled" ? invoice.paid : invoice.amount - invoice.credited;
  if (amount > left) throw new Error(left === 0n ? `There is nothing left on invoice ${invoice.number} to take off.` : `That is more than the ${fromUnits(left)} there is left on invoice ${invoice.number} to take off.`);
  return { number: invoice.number, total: invoice.credited + amount, credit: atLeast0(amount - invoice.due) };
}

// ---- the desk ------------------------------------------------------------------------

/**
 * @param {object} S     the Stellar SDK
 * @param {object} desk  an invoice desk from invoice.js, for reading and sending
 * @param {object} [options]
 * @param {string} [options.gateway]  the gateway for pay-in accounts (payin.js), to see money waiting in them
 */
export function createSellerDesk(S, desk, { gateway = null } = {}) {
  const { passphrase, server, prepare, loadWasm } = desk;
  const key = ledgerKeys(S);
  const addr = (a) => new S.Address(a).toScVal();
  const u32 = (n) => S.nativeToScVal(Number(n), { type: "u32" });
  const u64 = (n) => S.nativeToScVal(BigInt(n), { type: "u64" });
  const i128 = (n) => S.nativeToScVal(BigInt(n), { type: "i128" });
  const bytes = (text) => S.nativeToScVal(fromHex(text));
  const symbol = (text) => S.nativeToScVal(text, { type: "symbol" });
  const struct = (fields) => S.xdr.ScVal.scvMap(Object.entries(fields).map(([name, val]) => new S.xdr.ScMapEntry({ key: symbol(name), val })));

  /** What a record says that has to be there: the lockbox's own counts and lists say that it is. */
  const sure = (entry) => {
    if (!entry) throw new Error("The testnet server left out something that this lockbox keeps, so nothing it says is shown. Try again in a moment.");
    return stored(S, entry);
  };

  const currencies = createCurrencies(S, desk), { receiving, unpayable } = currencies;
  const hashOf = async (name) => hex(await crypto.subtle.digest("SHA-256", await loadWasm(name)));
  /**
   * One lockbox, followed: `read` gives everything there is to show, and
   * the rest are the calls that can be made on it.
   *
   * @param {object} [options]
   * @param {{get: Function, set: Function}} [options.store]  somewhere to keep what the network forgets after a week
   * @param {string} [options.made]  the transaction that created the lockbox, if known. It is looked for otherwise
   */
  function follow(lockbox, { store = null, made = null } = {}) {
    const shelf = `tieout:desk:${lockbox}`;
    const kept = store?.get(shelf, null) ?? {};
    /** The address of each invoice, by number, in the order the lockbox lists them. An invoice's terms never change, so each is worked out once. */
    const addresses = new Map();
    /** The journal's full pages, which never change, as far as they have been read. */
    const journal = [];
    // What the contract does not have. What the seller calls an invoice and noted about it, by number. The names of customers, the last
    // given at the end: a name's address, and an address's name, is the last it was given. The transaction each entry of the journal was
    // made in. By account, whose invoice a pay-in account pays. And transfers with no explanation.
    const about = new Map(), names = new Map(), txs = new Map(), lanes = new Map(), cited = new Map();
    // What a transaction to record was prepared for, by number, until it is there or can no longer be: the answer may be lost, and its note must not be.
    const asked = new Map();
    // The events of the lockbox, and those of the gateway about its invoices, have been read up to these ledgers.
    let upTo = 0, lanesUpTo = 0;
    // Its token's transfers have been, or are to be, searched up to this ledger, and what is still to be, as [from, before].
    let searched = kept.searched ?? 0, gaps = kept.gaps ?? [];
    // How much is being looked for there, going by how much had ever come unexplained at the time; and how much was found in transfers too small to list.
    let wanted = BigInt(kept.wanted ?? 0), counted = kept.counted ? BigInt(kept.counted) : null, dust = BigInt(kept.dust ?? 0);
    // Notes and names given here and not kept yet; and transfers and accounts found not to be worth keeping, whatever another tab has kept.
    const written = new Map(), named = new Map(), dropped = new Set();
    takeIn(kept);

    const receipts = new Map();
    const snapshots = new Map();
    /** By account, where the route it was last given in the gateway leads: to an invoice here, to somebody else's, or to one not recorded yet. */
    const routes = new Map();
    let config = null, token = null, begun = null, events = null, openings = null, checked = null, creditsAt = null;

    /** Adds what was kept, by this desk earlier or by another tab since, to what is known here. */
    function takeIn(other) {
      for (const [n, a] of [...(other.about ?? []), ...written]) about.set(n, a);
      for (const [id, said] of [...(other.names ?? []), ...named]) {
        names.delete(id);
        names.set(id, said);
      }
      for (const [n, a] of other.asked ?? []) if (a.until > Date.now() && !addresses.has(n) && !asked.has(n)) asked.set(n, { ...a, amount: BigInt(a.amount) });
      for (const [account, lane] of other.lanes ?? []) if (!dropped.has(account)) lanes.set(account, { ...lane, floor: BigInt(lane.floor), ...lanes.get(account), mine: lane.mine || lanes.get(account)?.mine });
      for (const c of other.cited ?? []) {
        const id = citation(c);
        if (!dropped.has(id) && !cited.get(id)?.from) cited.set(id, { ...c, amount: BigInt(c.amount ?? 0) });
      }
      for (const [entry, tx] of other.txs ?? []) txs.set(entry, tx);
      made ??= other.made;
      upTo = Math.max(upTo, other.upTo ?? 0);
      lanesUpTo = Math.max(lanesUpTo, other.lanesUpTo ?? 0);
    }
    /** Keeps what the network forgets. Whatever another tab has kept meanwhile stays kept. */
    function save() {
      if (!store) return;
      takeIn(store.get(shelf, null) ?? {});
      store.set(shelf, plain({
        about: [...about], names: [...names], asked: [...asked], cited: [...cited.values()], lanes: [...lanes], txs: [...txs],
        made, upTo, lanesUpTo, searched, gaps, wanted, counted, dust,
      }));
      written.clear();
      named.clear();
    }
    /** Remembers what the seller calls an invoice, and a note about it. */
    function noteDown(number, { label = "", note = "" }) {
      if (!label && !note) return;
      const said = { label: label.slice(0, 60), note: note.slice(0, 140) };
      about.set(String(number), said);
      written.set(String(number), said);
    }
    /** Remembers whose address one is. */
    function call(name, address) {
      const id = `${nameKey(name)} ${address}`, said = { name: name.slice(0, 80), address };
      for (const all of [names, named]) {
        all.delete(id);
        all.set(id, said);
      }
    }
    /** Forgets a transfer. Returns whether it was known, so that two reads at once do not both count it. */
    function drop(c) {
      dropped.add(citation(c));
      return cited.delete(citation(c));
    }

    const begin = () => (begun ??= start().catch((err) => { begun = null; throw err; }));
    async function start() {
      const [entry] = await readEntries(server, [key.instance(lockbox)]);
      if (!entry) throw new Error(GONE);
      const kept = instanceStorage(S, entry), c = kept.get("Config");
      if (!kept.has("Page")) throw new Error("The contract at that address is not a TieOut lockbox, or it is an older kind of one, which this desk cannot run.");
      [token] = await Promise.all([desk.tokenOf(c.token), learn(kept.get("Books").invoices)]);
      if (!token.builtIn) throw new Error("This lockbox takes a token that is not a Stellar asset, which this desk cannot vouch for.");
      config = c;
    }

    /** Reads on in the lockbox's list of its invoices, of which there are `count`, and works out the address of each. Returns whether there were any that were not known. */
    async function learn(count) {
      const had = addresses.size, first = Math.floor(had / PAGE);
      const pages = await readEntries(server, range(first, Math.ceil(Number(count) / PAGE) - 1).map((n) => key.record(lockbox, "Invoices", u32(n))));
      const news = pages.flatMap((page) => sure(page).map(String)).slice(had - first * PAGE);
      const found = await readEntries(server, news.map((n) => key.record(lockbox, "Invoice", u64(n))));
      for (const [i, n] of news.entries()) {
        const inv = sure(found[i]);
        addresses.set(n, await deriveInvoiceAddress(S, passphrase, lockbox, {
          invoice: n, amount: inv.amount, customer: inv.customer, customerId: inv.customer_id,
        }));
        const mine = asked.get(n);
        asked.delete(n);
        if (mine && mine.amount === inv.amount && mine.customer === withNumber(S, inv.customer, inv.customer_id)) noteDown(n, mine);
      }
      return addresses.size > had;
    }

    /**
     * What only events tell, since last time or, the first time, in the week
     * the network keeps: which transaction made an entry of the journal, and
     * which pay-in accounts were opened. The desk can do without either, so
     * if they cannot be read it goes on, and asks again the next time.
     */
    async function listen() {
      const first = events && (openings || !gateway) ? 0 : await oldestKept(server);
      events ??= eventReader(S, server, lockbox, Math.max(first, upTo));
      if (gateway) openings ??= eventReader(S, server, gateway, Math.max(first, lanesUpTo), { topics: [[symbol("opened").toXDR("base64"), "*", "*"]] });
      const [own, opened] = await Promise.all([
        // A place to go on from that is over a week old, as in a tab nobody has looked at since, is one the network no longer has.
        events().catch((err) => { events = null; console.warn("its events not read this time:", err); }),
        openings?.().catch((err) => { openings = null; console.warn("pay-in accounts not looked for this time:", err); }),
      ]);
      for (const { tx, data } of own?.events ?? []) if (data?.entry) txs.set(String(data.entry), tx);
      upTo = own?.ledger ?? upTo;
      for (const { topics: [, account, to], data } of opened?.events ?? []) {
        const leads = data.token === token.contract ? to : null;
        // One that has had two routes could still sign when it was given the second, so it was not made the way payin.js makes them.
        if (routes.has(account) && routes.get(account) !== leads) part(account);
        routes.set(account, leads);
      }
      return opened?.ledger;
    }

    /**
     * Everything `read` gives, once caught up with what has been published;
     * and the transfers behind money the lockbox could not explain. The first
     * time that takes a few seconds.
     *
     * It goes on from where the last one stopped, so there is one at a time:
     * whoever asks while it is under way gets the same answer.
     */
    let underWay = null;
    const catchUp = () => (underWay ??= goOn().finally(() => (underWay = null)));
    async function goOn() {
      await begin();
      const heard = await listen().catch((err) => void console.warn("events not read this time:", err));
      let now = await read();
      if (await search(now)) now = await read();
      // Not before every invoice there was then is known, which shows which of those openings are for one.
      lanesUpTo = heard ?? lanesUpTo;
      save();
      return now;
    }

    /** Looks out for money in an account that has a route to an invoice; and stops doing so, for good. A contract can give itself one as well, and takes no ordinary payment. */
    function meet(account, number) {
      if (!lanes.has(account) && !dropped.has(account) && S.StrKey.isValidEd25519PublicKey(account)) lanes.set(account, { number, floor: 0n, expires: 0 });
    }
    function part(account) {
      lanes.delete(account);
      dropped.add(account);
      return [];
    }

    /**
     * Looks for the transfers behind unexplained money, among all of the
     * token's. Returns whether it found any.
     *
     * That is slow for a busy token: half a day of XLM's takes the public
     * server up to ten seconds. So only the ledgers since the last search are
     * looked through, only if such money has come in them, and only until as
     * much has been found. Once they have been, whatever is still missing is
     * older than the network remembers, and is not looked for again.
     */
    async function search({ sought, ever, changed, strays }) {
      [wanted, counted] = [sought, ever];
      if (changed > searched) {
        gaps.push([searched + 1, changed + 1]);
        searched = changed;
      }
      // Those left off a list that was full are looked for again once there is room for them.
      if (dust > 0n && strays.length < MAX_STRAYS / 2) [wanted, dust, gaps] = [wanted + dust, 0n, [[0, searched + 1]]];
      const into = addr(lockbox).toXDR("base64");
      // An issuer paying in its own asset creates it, which the network calls minting.
      const topics = [[symbol("transfer").toXDR("base64"), "*", into, "*"], [symbol("mint").toXDR("base64"), into, "*"]];
      let found = false;
      const look = async (from, endLedger) => {
        // A transaction is in one ledger, so what the lockbox published about a transfer is in the same stretch as the transfer.
        const [paid, own] = await Promise.all([eventsOf(S, server, token.contract, from, { topics, endLedger }), eventsOf(S, server, lockbox, from, { endLedger })]);
        const strays = unexplained(paid.map(({ id, tx, at, topics: [name, party], data }) => ({
          id, tx, at, from: name === "mint" ? token.issuer : party,
          amount: BigInt(data?.amount ?? data), reference: data?.to_muxed_id === undefined ? null : String(data.to_muxed_id),
        })), own, token.contract);
        const released = await readEntries(server, strays.map((t) => key.record(lockbox, "Released", bytes(t.tx), u32(t.index))));
        for (const [i, { id, ...t }] of strays.entries()) {
          const left = stored(S, released[i]) ?? t.amount;
          if (left === 0n || cited.get(citation(t))?.from) continue;
          cited.set(citation(t), t);
          wanted -= left;
          found = true;
        }
        return wanted <= 0n;
      };
      if (wanted > 0n) await searchBack(gaps, { first: await oldestKept(server), look }).catch((err) => console.warn("transfers not searched this time:", err));
      if (wanted <= 0n || gaps.length === 0) [wanted, gaps] = [0n, []];
      return found;
    }

    /** The journal as of these books, given the page being filled then, and whether it gives the hash the contract kept. */
    async function journalAt(books, page) {
      const total = Number(books.entries), hash = hex(books.journal), [full, more] = pagesOf(total);
      const entries = [...journal.slice(0, full * PAGE), ...entriesIn(page, full, more)];
      if (checked?.hash !== hash) checked = { hash, same: (await journalHash(entries)) === hash };
      return { entries: entries.map((e) => ({ ...e, tx: txs.get(String(e.entry)) })), total, same: checked.same, hash };
    }

    /**
     * What pay-in accounts hold for these invoices: ordinary accounts whose
     * money only reaches an invoice once it is passed on. One whose money may
     * go elsewhere is forgotten: made the way payin.js makes them, it never
     * has a signer and a route at once.
     */
    async function readLanes() {
      const list = [...lanes], { entries, ledger } = await readAsOf(server, list.flatMap(([account]) => laneKeys(S, account, { gateway, token })));
      return list.flatMap(([account, lane], i) => {
        const said = laneIn(S, entries.slice(4 * i, 4 * i + 4), { to: addresses.get(lane.number), token, ledger, known: lane });
        if (!said) return part(account);
        const { floor, expires, held, stranded, why } = said;
        Object.assign(lane, { floor, expires });
        if (held + stranded > 0n) return [{ account, number: lane.number, expires, held, stranded, why }];
        // Nobody can pass on what comes after the route has ended. For a week it is still looked for, to be able to say so.
        return expires > 0 && expires + WEEK < ledger ? part(account) : [];
      });
    }

    /** Everything about the lockbox as it stands. */
    async function read(again = true) {
      await begin();
      for (const [n, { until }] of asked) if (until <= Date.now()) asked.delete(n);
      const list = [...addresses.keys()], cites = [...cited.values()];
      // The first two hundred are read together: the books with the money they
      // account for, and each invoice with what waits at its address.
      const { entries: found, ledger } = await readAsOf(server, [
        key.instance(lockbox), key.balance(token.contract, lockbox), key.record(lockbox, "Proposals"), ...receiving(config.treasury, token),
        ...list.flatMap((n) => [key.record(lockbox, "Invoice", u64(n)), key.balance(token.contract, addresses.get(n))]),
        ...(gateway ? list.map((n) => key.temporary(gateway, "Latest", addr(addresses.get(n)))) : []),
        ...cites.map((c) => key.record(lockbox, "Released", bytes(c.tx), u32(c.index))),
      ]);
      const take = (n) => found.splice(0, n);
      const [instance, holding, queue] = take(3), treasury = take(3);
      // Testnet is wiped now and then, and a page can be open while it is.
      if (!instance) throw new Error(GONE);
      const kept = instanceStorage(S, instance), books = kept.get("Books"), held = stored(S, holding);
      const balance = held?.amount ?? 0n;
      const waits = new Map((stored(S, queue) ?? []).map((p) => ({ ...p, tx: hex(p.tx) })).map((p) => [citation(p), p]));
      // Read again with what the lockbox lists and is not known here on the list. A proposal can cite a transfer that no search has found.
      const unseen = [...waits].filter(([id]) => !cited.has(id));
      for (const [id, { tx, index }] of unseen) cited.set(id, { tx, index, amount: 0n, from: null, reference: null });
      if ((books.invoices > BigInt(list.length) && await learn(books.invoices)) || unseen.length > 0) return read(again);
      const pairs = take(2 * list.length), numberAt = new Map(list.map((n) => [addresses.get(n), n]));
      for (const [account, to] of routes) if (numberAt.has(to)) meet(account, numberAt.get(to));
      if (gateway) take(list.length).forEach((entry, i) => entry && meet(stored(S, entry), list[i]));

      const proposals = [], strays = [];
      // How much of the unexplained money everything listed accounts for.
      let listed = 0n;
      for (const c of cites) {
        const proposal = waits.get(citation(c)), released = stored(S, take(1)[0]);
        // What is left of a transfer: all of it, or what an earlier release did not apply. One with nothing left cannot be used again.
        const left = released ?? c.amount;
        if (released === 0n) drop(c);
        else if (proposal) proposals.push({ ...c, sent: c.amount, left, invoice: proposal.invoice, amount: proposal.amount });
        else if (left > 0n) strays.push({ ...c, sent: c.amount, amount: left });
        listed += most(left, proposal?.amount ?? 0n);
      }
      strays.sort((a, b) => (a.amount < b.amount ? 1 : -1));
      for (const c of strays.splice(MAX_STRAYS)) {
        if (drop(c)) dust += c.amount;
        listed -= c.amount;
      }

      // A receipt changes only by its credit going down, which is a movement of money. So each is read once, and after a movement again while it has any.
      const moved = creditsAt !== books.entries;
      const due = range(1, Number(books.receipts)).filter((n) => !receipts.has(n) || (moved && receipts.get(n).credit > 0n));
      const closed = range(1, books.period - 1).filter((n) => !snapshots.has(n));
      const pages = range(journal.length / PAGE, pagesOf(books.entries)[0] - 1);
      const [added, paying] = await Promise.all([
        readEntries(server, [
          ...due.map((n) => key.record(lockbox, "Receipt", u64(n))), ...pages.map((n) => key.record(lockbox, "Journal", u32(n))),
          ...closed.map((n) => key.record(lockbox, "Snapshot", u32(n))),
        ]),
        readLanes(),
      ]);
      added.splice(0, due.length).forEach((entry, i) => receipts.set(due[i], { receipt: due[i], ...sure(entry) }));
      creditsAt = books.entries;
      // Another read may have put a page there meanwhile.
      added.splice(0, pages.length).forEach((entry, i) => journal.length === pages[i] * PAGE && journal.push(...entriesIn(sure(entry), pages[i])));
      added.map(sure).forEach((snapshot, i) => snapshots.set(closed[i], { ...snapshot, journal: hex(snapshot.journal) }));
      const called = new Map([...names.values()].map(({ name, address }) => [address, name]));
      const whose = (address, id) => called.get(withNumber(S, address, id)) ?? "";
      const all = [...receipts.values()].map((r) => ({ ...r, who: whose(r.refund_to, r.refund_id) }));

      const invoices = list.map((n, i) => {
        const record = sure(pairs[2 * i]), there = stored(S, pairs[2 * i + 1]), waiting = there?.amount ?? 0n;
        return {
          number: BigInt(n), address: addresses.get(n), label: about.get(n)?.label ?? "", note: about.get(n)?.note ?? "",
          amount: record.amount, paid: record.paid, credited: record.credited,
          customer: record.customer, customerId: record.customer_id, who: whose(record.customer, record.customer_id),
          waiting, frozen: there?.authorized === false, ...standing(record, waiting), lanes: paying.filter((l) => l.number === n),
          /** The pay-in account made for it from here, for its link. */
          payin: [...lanes].findLast(([, l]) => l.mine && l.number === n && l.expires - ledger > WORTH_NAMING)?.[0] ?? null,
        };
      });
      // The same two sums from two places: what each invoice and each receipt says, and what the books say of all of them.
      const paid = sum(invoices, (i) => i.paid), owed = sum(all, (r) => r.credit);
      const ties = paid === books.applied + books.swept - books.given_back && owed === books.credits;
      // They come in more than one answer, and money may have moved between two of them.
      if (!ties && again) return read(false);

      const gap = balance - (books.applied + books.credits + books.parked + books.reserved - books.shortfall);
      const unplaced = books.parked + books.reserved + atLeast0(gap), missing = atLeast0(unplaced - listed);
      // All that ever came unexplained: what is still here, and what has been released since. The first time, what is here is what there is to look for.
      const ever = unplaced + sum(all, (r) => ([r.rail].flat()[0] === "Released" ? r.amount : 0n));
      const sought = atLeast0(counted === null ? unplaced : wanted + ever - counted);
      const looking = least(sought, missing);
      return {
        /** The ledger this is as of. The receipts, the journal and the pay-in accounts are read just after. */
        ledger,
        lockbox, token, config: { ...config, collector_hash: hex(config.collector_hash) }, books, balance,
        /** Whether the books agree with the invoices and the receipts they are the sum of. */
        ties, paid, owed, filed: all,
        /** Money the lockbox holds and has not booked: the next call parks it. */
        unbooked: atLeast0(gap),
        /** Money the issuer took back, booked or not; and whether it has frozen what is there. */
        shortfall: books.shortfall + atLeast0(-gap), frozen: held?.authorized === false,
        /** Why the treasury could not take what is applied, or null. */
        stuck: unpayable(config.treasury, token, treasury, books.applied),
        /**
         * Money the lockbox holds and nothing on chain says what for; and of that, what no transfer or proposal listed
         * accounts for: in all, still being looked for, and in transfers too small to list.
         */
        unplaced, missing, looking, small: least(dust, missing - looking), sought, ever,
        /** The last ledger in which the lockbox's own balance changed. */
        changed: holding?.lastModifiedLedgerSeq ?? 0,
        invoices, strays, proposals,
        /** The addresses of customers, by the names they were given here. */
        names: Object.fromEntries([...new Map([...names.values()].map((said) => [nameKey(said.name), said])).values()].map(({ name, address }) => [name, address])),
        /** Money on its way in: at the invoices' own addresses, and in their pay-in accounts. */
        waiting: sum(invoices, (i) => i.waiting), inLanes: sum(paying, (l) => l.held),
        credits: all.filter((r) => r.credit > 0n),
        /** What the contract certified at each close so far. */
        snapshots: [...snapshots.values()],
        journal: await journalAt(books, kept.get("Page")),
        next: list.reduce((top, n) => (BigInt(n) > top ? BigInt(n) : top), 0n) + 1n,
      };
    }

    // ---- what can be done to it: each an unsigned transaction for `from` to sign

    /**
     * A call that `from` has to authorise: that call, with the calls in `inside` nested in it, and nothing else.
     * `answer` is given what the call would return now, and throws if that is not what is wanted.
     */
    const own = (from, fn, args, { inside = [], answer = () => {}, usual } = {}) => prepare(from, new S.Contract(lockbox).call(fn, ...args), (sim) => {
      authorisesOnly(sim, { contract: lockbox, fn, args, inside });
      answer(S.scValToNative(sim.result.retval));
    }, usual);
    /** The same, for one of the calls that only the seller can make. */
    const sellers = (from, fn, args, options) => own(from, fn, args, { ...options, usual: SELLERS_FEE });
    /** A call anyone can make, which asks whoever sends it to authorise nothing. */
    const anyone = (from, fn, args = [], usual) => prepare(from, new S.Contract(lockbox).call(fn, ...args), (sim) => authorisesOnly(sim, null), usual);
    const terms = ({ number, amount, customer }) => struct({ amount: i128(amount), customer: addr(customer), invoice: u64(number) });
    /** Books what waits at the addresses of up to ten invoices. */
    const collect = (from, list) => (list.length === 1 ? anyone(from, "collect", [u64(list[0])]) : anyone(from, "collect_many", [S.xdr.ScVal.scvVec(list.map(u64))], collectingFee(list.length)));

    /**
     * Passes on what is in the pay-in accounts of these invoices, as `read`
     * gives them. `act(what, xdr)` has one transaction signed and sent, and
     * gives what `submit` does; `what` says what was done, given what the
     * call returned.
     *
     * Anybody may pass such money on at any moment, and an account made to
     * deceive can be emptied before it is. Neither is a reason to leave the
     * rest where it is, so what cannot be passed on is passed over. Returns
     * the numbers of the invoices that got some, and the reasons, one for
     * each account passed over. Whoever does not want to pay for one, or to
     * sign it, does not want to be asked for the next, so that ends it.
     */
    async function passOn(from, invoices, { payin, act }) {
      const reached = [], reasons = [];
      for (const lane of invoices.flatMap((i) => i.lanes)) {
        if (lane.held === 0n) continue;
        const xdr = await payin.forward(from, lane.account).catch((err) => (err.declined ? Promise.reject(err) : void reasons.push(err)));
        const sent = xdr && await act((n) => `Passed on ${fromUnits(n)} ${token.symbol} from invoice ${lane.number}'s pay-in account`, xdr)
          .catch((err) => (err.failed ? void reasons.push(err) : Promise.reject(err)));
        if (sent) reached.push(BigInt(lane.number));
      }
      return { reached, reasons };
    }

    return {
      lockbox,
      read,
      catchUp,

      /**
       * The checks on the lockbox's code; the transaction that created it,
       * which its invoices' links carry; and the ledger until which the
       * network has been paid to keep the lockbox and its code. That is 0 if
       * it has archived one of them, until a call brings it back.
       */
      async verify() {
        await begin();
        const [checks, kept] = await Promise.all([
          desk.checkCode(lockbox, config.seller, made),
          hashOf("tieout").then((code) => readEntries(server, [key.instance(lockbox), key.code(code)])),
        ]);
        made = checks.find((c) => c.made)?.made ?? made;
        save();
        return { checks, made, until: Math.min(...kept.map((entry) => entry?.liveUntilLedgerSeq ?? 0)) };
      },

      /**
       * Keeps what a list says that the contract does not: what the seller
       * calls each invoice and noted about it, and who the customer is. Takes
       * rows as `parseInvoices` gives them, or a name and its address alone,
       * `{ who, customer }`. None of it is on chain. A label and a note go
       * into the invoice's link, and a name goes nowhere.
       */
      keep(rows) {
        for (const row of rows) {
          noteDown(row.number, row);
          if (row.who) call(row.who, row.customer);
        }
        save();
      },

      /**
       * Records one invoice, or up to twenty: all of them or none. What the
       * seller calls each, and a note, are kept once it is there. What is
       * overpaid can only ever go back to the customer named here, so one
       * that nothing can be sent back to is refused.
       */
      async record(from, list) {
        const [shared] = await desk.memoOnly([...new Set(list.map((r) => r.customer))]);
        if (shared) {
          throw new Error(`The customer of invoice ${list.find((r) => r.customer === shared).number}, ${shared}, ${WANTS_MEMO}. A refund cannot carry one, so nobody there could tell whose it is. Ask the customer for an address of their own, or for one that starts with M, which has their number in it.`);
        }
        for (const { number, amount, customer, label, note, who } of list) {
          // Longer than the transaction can still be sent for.
          asked.set(String(number), { amount, customer, label, note, until: Date.now() + 600_000 });
          if (who) call(who, customer);
        }
        save();
        return list.length === 1
          ? sellers(from, "create_invoice", [u64(list[0].number), i128(list[0].amount), addr(list[0].customer)])
          : sellers(from, "create_many", [S.xdr.ScVal.scvVec(list.map(terms))]);
      },
      /**
       * Cancels the invoice with this number. What reaches it afterwards pays
       * for nothing, so what is in its pay-in accounts is passed on first;
       * what is at its own address the contract collects by itself. If that
       * pays it in full, the contract refuses to cancel it.
       *
       * What those accounts hold is read again for this, whatever a page
       * showed. And if any of it cannot be passed on now, the invoice is not
       * cancelled. Only money that nobody can move is left where it is: how
       * much that is, is returned.
       */
      async cancel(from, number, { payin, act }) {
        // The first finds accounts opened since. It may have been under way already, so the money in them is read after it.
        await catchUp();
        const invoice = (await read()).invoices.find((i) => i.number === BigInt(number));
        if (!invoice) throw new Error(`There is no invoice ${number} on the list.`);
        // Nothing reaches an address that the issuer has frozen.
        const { reasons: [why] } = invoice.frozen ? { reasons: [] } : await passOn(from, [invoice], { payin, act });
        if (why) {
          throw Object.assign(new Error(`Invoice ${number} is not cancelled: some of what was paid for it is still in a pay-in account, and could not be passed on just now. Try again in a moment.`), { cause: why });
        }
        await act(`Cancelled invoice ${number}`, await sellers(from, "cancel_invoice", [u64(number)]));
        return sum(invoice.lanes, (l) => l.stranded + (invoice.frozen ? l.held : 0n));
      },
      /**
       * Takes something off an invoice, as `creditNote` worked it out. What
       * had been paid of it comes out of the wallet of `from`, and that is
       * part of what is signed. If something else would come of it by now, it
       * is not prepared.
       */
      creditNote: (from, { number, total, credit }) => sellers(from, "credit_note", [u64(number), i128(total), i128(credit)], {
        inside: credit > 0n ? [{ contract: token.contract, fn: "transfer", args: [addr(from), addr(lockbox), i128(credit)] }] : [],
        answer: (owed) => { if (owed !== credit) throw new Error(`Invoice ${number} has just changed: ${fromUnits(owed)} would be owed back, not ${fromUnits(credit)}. Look at it again.`); },
      }),
      collect,

      /**
       * Books what has come for these invoices, as `read` gives them: passes
       * on what is in their pay-in accounts, then collects their addresses,
       * ten at a time. Returns the reasons for what could not be passed on.
       */
      async book(from, invoices, { payin, act }) {
        const { reached, reasons } = await passOn(from, invoices, { payin, act });
        const list = [...new Set([...invoices.filter((i) => i.waiting > 0n && !i.frozen).map((i) => i.number), ...reached])];
        for (let i = 0; i < list.length; i += MAX_BATCH) {
          const part = list.slice(i, i + MAX_BATCH);
          await act((n) => `Collected ${fromUnits(n)} ${token.symbol} for invoice${part.length > 1 ? "s" : ""} ${part.join(", ")}`, await collect(from, part));
        }
        if (list.length === 0 && reasons.length > 0) throw reasons[0];
        return reasons;
      },

      /**
       * Makes a pay-in account for an invoice, for a customer who pays from
       * an exchange. `wallet` pays for it, and signs twice. From then on the
       * invoice comes with its address, as `payin`, for its link.
       */
      async payInFor(wallet, { number, address }, payin, options) {
        const opened = await payin.create(wallet, { token, address }, options);
        lanes.set(opened.account, { number: String(number), floor: 0n, expires: 0, mine: true });
        save();
        return opened;
      },

      /** What was sent to the lockbox itself, or to an invoice's address, in a currency that is not its own; and that sent on, to the one place it can go: see currency.js. */
      misSent: (currency, invoice = {}) => currencies.misSent({ ...invoice, lockbox, token, treasury: config.treasury }, currency),
      sendOn: (from, currency, invoice = {}) => currencies.sendOn(from, { ...invoice, lockbox }, currency),

      /** Books what the lockbox holds and has not accounted for. */
      park: (from) => anyone(from, "park"),
      sweep: (from) => anyone(from, "sweep"),

      /** Sends a receipt's credit back to the recipient recorded on it, once however often it is asked for: see invoice.js. */
      refund: (from, credit) => desk.refund(from, lockbox, credit),

      propose: (from, { tx, index, invoice, amount }) => own(from, "propose", [bytes(tx), u32(index), u64(invoice), i128(amount)]),
      /** Approves a proposal as it was read: if it has changed since, the contract refuses. */
      approve: (from, { tx, index, invoice, amount }) => own(from, "approve", [bytes(tx), u32(index), u64(invoice), i128(amount)]),
      reject: (from, { tx, index }) => own(from, "reject", [bytes(tx), u32(index)]),
      withdraw: (from, { tx, index }) => own(from, "withdraw", [bytes(tx), u32(index)]),
      /** Puts back money the issuer took. The transfer from `from` is part of what is signed, and is for exactly `amount`. */
      cover: (from, amount) => own(from, "cover", [addr(from), i128(amount)],
        { inside: [{ contract: token.contract, fn: "transfer", args: [addr(from), addr(lockbox), i128(amount)] }] }),
      /**
       * Closes the period with this number. The contract closes whichever is
       * open, so somebody who asks twice, or in two tabs, could close the
       * next one as well. If it changes after this has looked, the
       * transaction names the wrong record and the network turns it away.
       */
      close: (from, period) => sellers(from, "close", [], { answer: (closed) => {
        if (closed.period !== Number(period)) throw new Error(`Period ${period} is closed already.`);
      } }),
    };
  }

  return {
    follow,
    /** What a currency is, whether an address could receive it, and the two transactions that opening a lockbox may need first. */
    currency: currencies.currency,
    cannotReceive: currencies.cannotReceive,
    addCurrency: currencies.addCurrency,
    trust: currencies.trust,

    /** Which of the two contracts' code the network does not have. None, unless testnet was reset. */
    async missingCode() {
      const names = ["collector", "tieout"];
      const found = await readEntries(server, (await Promise.all(names.map(hashOf))).map(key.code));
      return names.filter((_, i) => !found[i]);
    },
    upload: async (from, name) => prepare(from, S.Operation.uploadContractWasm({ wasm: await loadWasm(name) }), (sim) => authorisesOnly(sim, null), UPLOAD_FEE),

    /** Whether there is anything at a contract's address, such as a lockbox whose opening was never answered. */
    exists: async (contract) => (await readEntries(server, [key.instance(contract)]))[0] !== null,

    /**
     * A new lockbox with `from` as its seller: the transaction that creates
     * it, and the address it will have. Nothing chosen here can be changed
     * afterwards, by anyone.
     */
    async open(from, { treasury, currency, maker = from, checker }) {
      if (maker === checker) throw new Error("The two who release unexplained money together have to be two different accounts.");
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const [lockbox, code, collector] = await Promise.all([contractAddress(S, passphrase, from, salt), hashOf("tieout"), hashOf("collector")]);
      const op = S.Operation.createCustomContract({
        address: new S.Address(from), wasmHash: fromHex(code), salt,
        constructorArgs: [addr(from), addr(treasury), addr(currency.contract), addr(maker), addr(checker), bytes(collector)],
      });
      return { lockbox, xdr: await prepare(from, op, (sim) => authorisesOnly(sim, { creates: op.body.value.hostFunction }), SELLERS_FEE) };
    },
  };
}
