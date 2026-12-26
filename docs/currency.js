// Currencies: which one somebody means, what its issuer can do to those who
// hold it, whether an address could receive it, and what becomes of one that
// was sent by mistake.
//
// It has no page code in it and takes the Stellar SDK as an argument, like
// the modules beside it.
import { authorisesOnly, withNumber } from "./invoice.js";
import { canSign, ledgerKeys, plain, readEntries, stored, trustlineOf, wantsMemo, WANTS_MEMO } from "./ledger.js";
import { UNIT, fromUnits } from "./base.js";

/** Circle's USDC on testnet, with the issuer its documentation gives. */
export const USDC = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

/** The limit a trustline has when none was given. */
const NO_LIMIT = (1n << 63n) - 1n;

/** `desk` is an invoice desk from invoice.js, for reading and preparing. */
export function createCurrencies(S, desk) {
  const { passphrase, server, prepare } = desk;
  const key = ledgerKeys(S);
  const addr = (a) => new S.Address(a).toScVal();
  /** XLM is the one without an issuer. */
  const assetOf = ({ symbol, issuer }) => new S.Asset(symbol, issuer);

  /** The entries that say whether an address could receive a currency: three, whatever the address. XLM needs no trustline, nor does an issuer, so there the second is not found. */
  const receiving = (address, currency) => (S.StrKey.isValidContract(address) ? Array(3).fill(key.balance(currency.contract, address))
    : [key.account(address), key.trustline(address, assetOf(currency)), key.memoRequired(address)]);

  /** Why it could not, going by those entries, or null if it could: receive `amount`, or without one, whatever may come. */
  function unpayable(address, currency, [first, second, third], amount) {
    const refused = `is not allowed by the issuer to hold ${currency.symbol}`;
    if (S.StrKey.isValidContract(address)) return stored(S, first)?.authorized === false ? refused : null;
    if (wantsMemo(third)) return `${WANTS_MEMO}, and a contract cannot send one`;
    if (!currency.issuer) {
      // XLM sent to an account that is not there creates it, if it is enough for the reserve every account keeps.
      return !first && amount > 0n && amount < UNIT ? "has no account on testnet yet, and it takes at least 1 XLM to create one" : null;
    }
    if (!first) return "has no account on testnet yet";
    if (address === currency.issuer) return null;
    if (!second) return `has no trustline for ${currency.symbol}`;
    const line = trustlineOf(second);
    if ((Number(line.flags) & 1) === 0) return refused;
    const room = BigInt(line.limit) - BigInt(line.balance) - BigInt(line.ext?.v1?.liabilities?.buying ?? 0);
    return (amount === undefined ? BigInt(line.limit) < NO_LIMIT : room < amount) ? `has a trustline that leaves room for only ${fromUnits(room)} ${currency.symbol}` : null;
  }

  return {
    assetOf,
    receiving,
    unpayable,

    /**
     * What a currency is on this network: "XLM", or "CODE:ISSUER". With the
     * issuer's rules, because a lockbox can only ever hold the one currency
     * it was opened with; and whether those are `fixed`, because an issuer
     * that can still sign can change them whenever it likes.
     */
    async currency(name) {
      const text = String(name).trim();
      const [code, issuer] = text.split(/[:-]/).map((part) => part.trim());
      const native = /^(xlm|native)$/i.test(text);
      if (!native && !(/^[A-Za-z0-9]{1,12}$/.test(code) && S.StrKey.isValidEd25519PublicKey(issuer))) {
        throw new Error("Write the currency as CODE:ISSUER, for example USDC:G…, or XLM.");
      }
      const token = { symbol: native ? "XLM" : code, issuer: native ? null : issuer };
      const contract = assetOf(token).contractId(passphrase);
      const [deployed, account] = await readEntries(server, [key.instance(contract), ...(native ? [] : [key.account(issuer)])]);
      if (!native && !account) throw new Error("That issuer has no account on testnet.");
      const flags = native ? 0 : Number(plain(account.val).account.flags);
      return {
        ...token, contract, builtIn: true, deployed: deployed !== null,
        rules: { approvesHolders: (flags & 1) !== 0, canFreeze: (flags & 2) !== 0, canTakeBack: (flags & 8) !== 0, fixed: native || (flags & 4) !== 0 || !canSign(account) },
      };
    },

    /** Puts a currency's contract on the network, for one nobody has used from a contract yet. Its code is the network's own. */
    addCurrency: (from, currency) => prepare(from, S.Operation.createStellarAssetContract({ asset: assetOf(currency) }), (sim) => authorisesOnly(sim, null)),

    /** Lets `from` hold an issued currency, as much of it as may come. An ordinary transaction: no contract is called. */
    async trust(from, currency) {
      return new S.TransactionBuilder(await server.getAccount(from), { fee: "1000", networkPassphrase: passphrase })
        .addOperation(S.Operation.changeTrust({ asset: assetOf(currency) })).setTimeout(300).build().toXDR();
    },

    /** Why an address could not receive `amount` of a currency, or, without one, whatever may come. Null if it can. */
    cannotReceive: async (address, currency, amount) => unpayable(address, currency, await readEntries(server, receiving(address, currency)), amount),

    /**
     * What has come of a currency that a lockbox does not take. Given an
     * invoice, as `desk.load` gives it, that is what is at its address: it
     * pays nothing, and the contract gives it back to the invoice's customer
     * and to nobody else. Given only `{ lockbox, token, treasury }`, it is
     * what was sent to the lockbox itself, and goes to the treasury.
     *
     * Returns how much there is, where it can go `to`, and `why` that cannot
     * be done just now, or null.
     */
    async misSent({ lockbox, token, treasury, address = lockbox, customer: to = treasury, customerId = null }, currency) {
      if (currency.contract === token.contract) throw new Error(`${token.symbol} is what this lockbox takes: what has come of it is on this page already.`);
      const [there, first, second, memo] = await readEntries(server, [key.balance(currency.contract, address), ...receiving(to, currency)]);
      const amount = stored(S, there)?.amount ?? 0n;
      // With the customer's number in it, an address says itself whose the money is.
      return { amount, to, why: unpayable(to, currency, [first, second, customerId === null ? memo : null], amount) };
    },

    /** Sends that on, to the one place it can go. Anyone may, so whoever signs is asked to authorise nothing. */
    sendOn(from, { lockbox, number, amount, customer, customerId = null }, currency) {
      const call = (...args) => prepare(from, new S.Contract(lockbox).call(...args), (sim) => authorisesOnly(sim, null));
      if (number === undefined) return call("sweep_other", addr(currency.contract));
      return call("rescue", S.nativeToScVal(BigInt(number), { type: "u64" }), S.nativeToScVal(amount, { type: "i128" }), addr(withNumber(S, customer, customerId)), addr(currency.contract));
    },
  };
}
