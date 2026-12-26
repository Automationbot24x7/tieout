// The network's state, read entry by entry. Reading a contract's own records
// this way needs no call to the contract, takes up to two hundred at a time,
// and gives them all as of one ledger.
const PER_REQUEST = 200;

export const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const fromHex = (text) => Uint8Array.from(text.match(/../g), (b) => parseInt(b, 16));
/** Something the SDK decoded, as plain data: names for the kinds of things, and big integers as text. */
export const plain = (xdrObject) => JSON.parse(JSON.stringify(xdrObject, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

/** The names ledger entries go by. `S` is the Stellar SDK. */
export function ledgerKeys(S) {
  const data = (contract, key, durability = "persistent") => S.xdr.LedgerKey.contractData(new S.xdr.LedgerKeyContractData({
    contract: new S.Address(contract).toScAddress(), key, durability: S.xdr.ContractDataDurability.fromName(durability),
  }));
  const named = (name, parts) => S.xdr.ScVal.scvVec([S.xdr.ScVal.scvSymbol(name), ...parts]);
  const accountId = (account) => S.Keypair.fromPublicKey(account).xdrAccountId();
  return {
    /** A contract's instance: what code it runs, and its instance storage. */
    instance: (contract) => data(contract, S.xdr.ScVal.scvLedgerKeyContractInstance()),
    /** Uploaded contract code, by its sha256 in hex. */
    code: (hash) => S.xdr.LedgerKey.contractCode(new S.xdr.LedgerKeyContractCode({ hash: fromHex(hash) })),
    /** One of a contract's records, e.g. `record(lockbox, "Invoice", u64(1))`. */
    record: (contract, name, ...parts) => data(contract, named(name, parts)),
    /** The same, for a record the contract keeps for a limited time only. */
    temporary: (contract, name, ...parts) => data(contract, named(name, parts), "temporary"),
    /** What a contract holds of a Stellar asset. An account's balance is in its own entry instead. */
    balance: (token, holder) => data(token, named("Balance", [new S.Address(holder).toScVal()])),
    account: (account) => S.xdr.LedgerKey.account(new S.xdr.LedgerKeyAccount({ accountId: accountId(account) })),
    /** Where an account says that every payment to it needs a memo (SEP-29). */
    memoRequired: (account) => S.xdr.LedgerKey.data(new S.xdr.LedgerKeyData({ accountId: accountId(account), dataName: "config.memo_required" })),
    trustline: (account, asset) => S.xdr.LedgerKey.trustline(new S.xdr.LedgerKeyTrustLine({
      accountId: accountId(account), asset: asset.toTrustLineXDRObject(),
    })),
  };
}

/**
 * The entries at `keys`, in the order asked, null where there is none, and
 * the ledger they are as of. Each two hundred are read as of one ledger, so
 * what has to agree goes together; `ledger` is the oldest of them.
 */
export async function readAsOf(server, keys) {
  const names = keys.map((key) => key.toXDR("base64")), parts = [];
  // The same key may be given twice. A request that has it twice is one the server fails to answer.
  for (let i = 0; i < keys.length; i += PER_REQUEST) parts.push(new Map(names.slice(i, i + PER_REQUEST).map((name, j) => [name, keys[i + j]])));
  const answers = await Promise.all(parts.map((part) => server.getLedgerEntries(...part.values())));
  const found = new Map(answers.flatMap((a) => a.entries).map((entry) => [entry.key.toXDR("base64"), entry]));
  return { entries: names.map((name) => found.get(name) ?? null), ledger: Math.min(...answers.map((a) => a.latestLedger)) };
}

/** The same, for whoever does not mind which ledger they are as of. */
export const readEntries = async (server, keys) => (await readAsOf(server, keys)).entries;

/** What a contract stored in a record, as plain values. Null for no entry. */
export const stored = (S, entry) => (entry ? S.scValToNative(entry.val.value.val) : null);

/** What a contract keeps in its instance, as a map from the name of each record. */
export const instanceStorage = (S, entry) => new Map((entry?.val.value.val.instance.storage ?? [])
  .map(({ key, val }) => [[S.scValToNative(key)].flat()[0], S.scValToNative(val)]));

/**
 * Whether an account asks for a memo with every payment, given that entry.
 * An exchange has it on an address that all of its customers share: the memo
 * says whose the money is. A contract can send none, so what a lockbox sent
 * there would arrive and be nobody's. An address with a customer number in
 * it, M or W, says that itself.
 */
export const wantsMemo = (entry) => entry !== null && plain(entry.val).data.data_value === "31"; // "1", in hex
/** The same, for a person. */
export const WANTS_MEMO = "asks for a memo with every payment, as an exchange does for an address its customers share";

/** What an account holds of an issued asset and may hold, given that entry. */
export const trustlineOf = (entry) => plain(entry.val).trustline;

/** What code a contract runs, as the SDK writes it: "stellar_asset", or `{ wasm: "<sha256 hex>" }`. */
export const executableOf = (entry) => plain(entry.val.value.val.instance.executable);

/** Whether any key can still sign for an account, given its entry. */
export function canSign(entry) {
  const { thresholds, signers } = plain(entry.val).account;
  return parseInt(thresholds.slice(0, 2), 16) > 0 || signers.length > 0;
}
