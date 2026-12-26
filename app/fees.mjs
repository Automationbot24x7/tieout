// What a call costs, worked out the way the network does it: by the formula
// in the source of Stellar's contract host (soroban-env-host, fees.rs), from
// rates that every Stellar network keeps in its own ledger. What the recorded
// calls used is in evidence/usage.json, so what they would cost can be said
// for a network they have never been on, or for a day with other rates.
import * as S from "@stellar/stellar-sdk";
import { hex, plain } from "../docs/ledger.js";

const { xdr } = S;
const up = (a, b) => (a + b - 1n) / b;
/** So much for every kilobyte, or every `unit`, and in proportion for a part of one. */
const per = (amount, rate, unit = 1024) => up(BigInt(amount) * BigInt(rate), BigInt(unit));
/** What each operation offers to be put on the ledger while there is room for everybody. */
const OFFER = 100n;
/** Written for every entry that is paid for further ahead: when that runs out. */
const NOTE = 48;
/** The network takes no less than this for keeping a kilobyte. */
const LEAST = 1000;

const SETTINGS = ["ContractComputeV0", "ContractLedgerCostV0", "ContractLedgerCostExtV0", "ContractHistoricalDataV0", "ContractEventsV0",
  "ContractBandwidthV0", "StateArchival", "LiveSorobanStateSizeWindow"];

/** Keeping a kilobyte costs more the more all contracts on the network store. `atItsSize` is what it takes once that is as much as it is meant for. */
function keeping(cost, sizes) {
  const [goal, low, atItsSize] = [cost.soroban_state_target_size_bytes, cost.rent_fee1_kb_soroban_state_size_low, cost.rent_fee1_kb_soroban_state_size_high].map(BigInt);
  const stored = sizes.reduce((sum, n) => sum + BigInt(n), 0n) / BigInt(sizes.length), over = BigInt(cost.soroban_state_rent_fee_growth_factor);
  const rent = stored < goal ? up((atItsSize - low) * stored, goal) + low : atItsSize + up((atItsSize - low) * (stored - goal) * over, goal);
  return { rent: Math.max(Number(rent), LEAST), atItsSize: Number(atItsSize) };
}

/** The rates a network charges at this moment, in stroops. */
export async function ratesOf(server) {
  const { entries } = await server.getLedgerEntries(...SETTINGS.map((name) => xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId[`configSetting${name}`] }))));
  const all = Object.assign({}, ...entries.map((entry) => plain(entry.val).config_setting)), cost = all.contract_ledger_cost_v0, keep = all.state_archival;
  return {
    instructions: Number(all.contract_compute_v0.fee_rate_per_instructions_increment),
    read_entry: Number(cost.fee_disk_read_ledger_entry), write_entry: Number(cost.fee_write_ledger_entry),
    read: Number(cost.fee_disk_read1_kb), write: Number(all.contract_ledger_cost_ext_v0.fee_write1_kb),
    history: Number(all.contract_historical_data_v0.fee_historical1_kb), events: Number(all.contract_events_v0.fee_contract_events1_kb),
    bandwidth: Number(all.contract_bandwidth_v0.fee_tx_size1_kb),
    ...keeping(cost, all.live_soroban_state_size_window),
    // A kilobyte is paid for again every so many ledgers, and whatever is new for at least so many.
    lasting: { every: Number(keep.persistent_rent_rate_denominator), least: keep.min_persistent_ttl },
    passing: { every: Number(keep.temp_rent_rate_denominator), least: keep.min_temporary_ttl },
  };
}

/** For the work: computing, reading, writing, and carrying the transaction and what it said. */
const workOf = (call, r) => per(call.instructions, r.instructions, 10_000) + BigInt(call.reads * r.read_entry + call.writes * r.write_entry)
  + per(call.read_bytes, r.read) + per(call.write_bytes, r.write) + per(call.bytes + 300, r.history) + per(call.bytes, r.bandwidth) + per(call.said, r.events);

/**
 * For keeping what it stored. An entry `was` so big and is now of another
 * `size`; it was paid for `ahead` so many ledgers, and is now `until` so many
 * after the call.
 */
function keepingOf({ kept }, r) {
  let fee = 0n, longer = 0;
  for (const { lasting, was, size, ahead, until } of kept) {
    const { every, least } = lasting ? r.lasting : r.passing, rent = (bytes, ledgers) => per(bytes * ledgers, r.rent, 1024 * every);
    // Where new entries start with longer than here, those already there did as well.
    const before = was ? Math.max(ahead, least - 1) : -1, after = Math.max(until, least - 1);
    if (after > before) (fee += rent(size, after - before), longer++);
    if (was && size > was) fee += rent(size - was, before + 1);
  }
  return fee + BigInt(longer * r.write_entry) + per(longer * NOTE, r.write);
}

/** All that a call is charged. One that only moves money between accounts is charged its offer and nothing else. */
export const feeOf = (call, r) => BigInt(call.offers) * OFFER + (call.kept ? workOf(call, r) + keepingOf(call, r) : 0n);

/**
 * What the steps of a run used and stored, read from the network, which
 * remembers transactions for a week, and its `rates` that day. The one for
 * keeping a kilobyte moves from hour to hour, so each call has its own. That
 * is found by trying: only the right one gives what was charged, and it has
 * to be nearly the same for all of them.
 */
export async function usageOf(server, steps) {
  const [{ rent: _now, atItsSize: _most, lasting, passing, ...fixed }, ...answers] = await Promise.all([ratesOf(server), ...steps.map(({ tx }) => server.getTransaction(tx))]);
  // What the network reports has its own least time in it already.
  const rates = { ...fixed, lasting: { ...lasting, least: 0 }, passing: { ...passing, least: 0 } }, known = new Map(), calls = [];
  const idOf = (key) => hex(S.hash(key.toXDR()));
  const keyOf = ({ type, value: { contract, key, durability } }) => (type === "contractData" ? idOf(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }))) : null);
  for (const [i, { n, fee_stroops: charged }] of steps.entries()) {
    const { status, ledger, envelopeXdr: envelope, resultMetaXdr } = answers[i];
    if (status !== "SUCCESS") throw new Error(`the network no longer knows the transaction of step ${n}`);
    const bumped = envelope.type === "envelopeTypeTxFeeBump", signed = bumped ? envelope.value.tx.innerTx : envelope, { operations, ext } = signed.value.tx;
    const meta = resultMetaXdr.value, call = { n, ledger, offers: operations.length + (bumped ? 1 : 0) };
    calls.push(call);
    if (!meta.sorobanMeta) continue;

    const { resources } = ext.value, { readOnly, readWrite } = resources.footprint, named = new Map([...readOnly, ...readWrite].map((key) => [idOf(key), key]));
    const [{ changes, events }] = meta.operations, touched = new Map();
    const at = (id) => touched.get(id) ?? touched.set(id, { was: 0, size: 0, before: 0, after: 0 }).get(id);
    for (const { type, value } of changes) {
      if (type === "ledgerEntryRemoved") continue;
      const then = type === "ledgerEntryState", { data } = value;
      if (data.type === "ttl") at(hex(data.value.keyHash.value ?? data.value.keyHash))[then ? "before" : "after"] = data.value.liveUntilLedgerSeq;
      else if (keyOf(data)) at(keyOf(data))[then ? "was" : "size"] = value.toXDR().length;
    }
    const kept = [];
    for (const [id, entry] of touched) {
      // The network tells of an entry only what changed. How long one was paid for is known from when it was made, and how big one is from the ledger.
      if (!entry.size) entry.was = entry.size = (await server.getLedgerEntries(named.get(id))).entries[0].val.toXDR().length + 8;
      entry.before ||= known.get(id) ?? 0;
      entry.after ||= entry.before;
      known.set(id, entry.after);
      if (entry.after === entry.before && entry.size <= entry.was) continue;
      const { type, value } = named.get(id);
      kept.push({ lasting: type !== "contractData" || plain(value).durability !== "temporary", was: entry.was, size: entry.size, ahead: entry.was ? entry.before - ledger : 0, until: entry.after - ledger });
    }
    Object.assign(call, {
      instructions: resources.instructions, reads: [...named.values()].filter(({ type }) => type === "account" || type === "trustline").length, writes: readWrite.length,
      read_bytes: resources.diskReadBytes, write_bytes: resources.writeBytes, bytes: signed.toXDR().length,
      said: events.reduce((sum, event) => sum + event.toXDR().length, 0) + meta.sorobanMeta.returnValue.toXDR().length, kept,
    });
    if (!kept.length) continue;
    call.rent = LEAST;
    while (feeOf(call, { ...rates, rent: call.rent }) < BigInt(charged)) call.rent++;
  }
  return { rates, calls };
}
