// A lockbox with some invoices on the network in memory (model.mjs), opened by
// a transaction so that every check a page makes has an answer; its seller's
// and buyers' pages in the small browser (browser.mjs); and their wallets.
import * as S from "@stellar/stellar-sdk";
import { createSellerDesk } from "../docs/desk.js";
import { signer } from "../docs/invoice.js";
import { open } from "./browser.mjs";
import { G, Network, keyOf } from "./model.mjs";

export const [SELLER, TREASURY, CHECKER, ANN, BOB, EVE, ISSUER] = [1, 2, 3, 10, 11, 12, 50];
export const TUSD = 10_000_000n;
export const units = (n) => BigInt(Math.round(n * 1000)) * (TUSD / 1000n);
export const short = (address) => `${address.slice(0, 6)}…${address.slice(-6)}`;
/** What a browser keeps that has these test wallets in it: the seller's, the second person's and a customer's. */
export const browserOf = (...keys) => new Map([["tieout:test-wallets", JSON.stringify(Object.fromEntries(keys.map((n, i) => [i + 1, keyOf(n).secret()])))]]);

/** The Varial wallet, holding the key of a numbered account. `ask` is given each transaction, and says whether to sign it. */
export const varialOf = (n, ask = async () => true) => ({
  isConnected: async () => ({ isConnected: true }), requestAccess: async () => ({ address: G(n) }), getNetwork: async () => ({ networkPassphrase: S.Networks.TESTNET }),
  signTransaction: async (xdr) => (await ask(xdr) ? { signedTxXdr: await signer(S, S.Networks.TESTNET, keyOf(n)).sign(xdr) } : { error: { message: "The user declined." } }),
});

/** Notes what a page says it is doing each time it asks the network something: what whoever waits is told. `fails` says which questions get no answer. */
export function overheard(net, page, fails = () => false) {
  const said = [], bar = page.document.getElementById("bar");
  net.failing = (...asked) => {
    const now = bar ? bar.textContent : page.document.querySelector(".pay-side .busy")?.textContent ?? "";
    if (now !== said.at(-1) && (bar ? now.endsWith("…") : now)) said.push(now);
    return fails(...asked);
  };
  return said;
}

/** A lockbox of the seller's with these invoices, `[number, amount, customer]`, and ways to open its pages. Its currency is TUSD, or without an issuer XLM. */
export async function shop({ invoices = [[1, 500, ANN], [2, 300, BOB]], code = null, issuer = G(ISSUER) } = {}) {
  const net = new Network({ issuer }), desk = net.desk(), office = createSellerDesk(S, desk, { gateway: net.gateway });
  for (const n of [SELLER, TREASURY, CHECKER, ANN, BOB, EVE]) net.fund(G(n));
  net.close();
  let { lockbox, xdr } = await office.open(G(SELLER), { treasury: G(TREASURY), currency: await office.currency(issuer ? `TUSD:${issuer}` : "XLM"), checker: G(CHECKER) });
  if (code) xdr = Buffer.from(Buffer.from(xdr, "base64").toString("hex").replaceAll(code.of, code.is), "hex").toString("base64");
  const { hash } = await desk.submit(await signer(S, desk.passphrase, keyOf(SELLER)).sign(xdr));
  const box = net.lockboxes.get(lockbox);
  for (const [number, amount, customer] of invoices) net.call(lockbox, "create_invoice", BigInt(number), units(amount), G(customer));
  net.close();
  const query = `?lockbox=${lockbox}&made=${hash}`;
  return {
    net, box, made: hash, address: (n) => box.addressFor(BigInt(n)),
    /** Money sent from one of the numbered accounts, in a ledger of its own. */
    send(from, to, amount, options) { const sent = net.send(G(from), to, units(amount), options); net.close(); return sent.hash; },
    seller: (more = {}) => open("desk.html", { net, query, shelf: browserOf(SELLER, CHECKER, ANN), ...more }),
    buyer: (number, { link = "", ...more } = {}) => open("pay.html", { net, query: `${query}&invoice=${number}${link}`, shelf: browserOf(EVE, EVE, ANN), ...more }),
  };
}
