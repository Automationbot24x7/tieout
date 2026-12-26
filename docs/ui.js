// What the invoice page and the seller's desk share: elements, pinned
// scripts, wallets. No logic about invoices is here; that is in invoice.js,
// payin.js, desk.js, sheet.js and journal.js, which have no page code in them.
import { USUAL_FEE, signer } from "./invoice.js";
import { fromUnits, unanswered } from "./base.js";

// Each script is pinned to a version and to the sha384 of its bytes, so the CDN cannot serve something else.
const SDK = ["https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@17.5.0/dist/stellar-sdk.min.js", "sha384-aNdKfB2RHoGc/Ywyjf+Uuen9CehQ/YPSLNiD8kYm1EyaTmGwXOwKeou7PYdo1rqm"];
const QR = ["https://cdn.jsdelivr.net/npm/qrcode-generator@2.0.4/dist/qrcode.js", "sha384-e9EFD6BGC90bkW9aDV5xbbBfzwN7G8YImHao2lfLVKV/hPB0E0go+H3I64h7oHtA"];
// Varial is the browser wallet that was called Freighter until October 2026. Its script still sets window.freighterApi.
const VARIAL = ["https://cdn.jsdelivr.net/npm/@stellar/varial-sdk@7.0.0/build/index.min.js", "sha384-lzvSjmEw9dH/7dv1rpOH1AVh8Mf27+S6hwGF2mUlWb/1n40fO8rKqJWc8HascKd7"];

export const $ = (id) => document.getElementById(id);
export const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === "text" ? (n.textContent = v) : n.setAttribute(k, v);
  n.append(...kids.filter((k) => k !== null));
  return n;
};
const script = ([src, integrity]) => new Promise((resolve, reject) => {
  const s = el("script", { src, integrity, crossorigin: "anonymous" });
  s.onload = resolve;
  s.onerror = () => reject(new Error(`could not load ${src}`));
  document.head.append(s);
});
export const short = (s) => `${s.slice(0, 6)}…${s.slice(-6)}`;
export const explorer = (kind, id) => `https://stellar.expert/explorer/testnet/${kind}/${id}`;
/** Offers text as a file to save. */
export function download(name, text, type = "text/csv") {
  const a = el("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

export const link = (kind, id, text) => el("a", { href: explorer(kind, id), text: text ?? short(id), class: "mono", target: "_blank", rel: "noopener" });

/** Replaces what is in `box`, leaving out anything null. */
export const fill = (box, ...kids) => box.replaceChildren(...kids.filter((k) => k !== null));

/** Shows `text` on a button for a moment. */
export function flash(b, text, ms = 1400) {
  b.dataset.label ??= b.textContent;
  b.textContent = text;
  clearTimeout(b.timer);
  b.timer = setTimeout(() => (b.textContent = b.dataset.label), ms);
}

/** Since when each button has stood where it does: by what it says, what the row or panel it is in says, what is filled in there, and its place on the page. */
let stood = new Map();
/** Said by a page whenever it has drawn itself again, under the eyes of whoever is looking at it. */
export function redrawn() {
  const page = document.body.getBoundingClientRect(), standing = new Map();
  for (const b of document.querySelectorAll("button")) {
    const { left, top } = b.getBoundingClientRect(), around = b.closest("tr, .case, .panel");
    const place = JSON.stringify([b.textContent, around?.textContent, [...(around?.querySelectorAll("input, select, textarea") ?? [])].map((field) => field.value),
      Math.round(left - page.left), Math.round(top - page.top)]);
    b.since = stood.get(place) ?? Date.now();
    standing.set(place, b.since);
  }
  stood = standing;
}
/** Whether a press comes so soon after that changed that it was meant for what stood there before. The button says so. */
export function tooSoon(b) {
  if (Date.now() - (b.since ?? 0) >= 700) return false;
  flash(b, "This just changed");
  return true;
}

/**
 * Draws, and leaves people where they were. Drawing replaces what is on the
 * page, and a browser that loses the button somebody's keyboard is on starts
 * again from the top. So the keyboard goes back to that button or, if it is
 * there no longer, to the link its row begins with or the heading over it:
 * never to a button that does something else. What was unfolded stays so.
 */
export function keepingPlace(draw) {
  const had = document.activeElement, around = [];
  for (let at = had; at; at = at.parentElement) if (at.id) around.push(at.id);
  const line = (n) => n.closest("tr, .case")?.children[0].textContent;
  const mark = (n) => JSON.stringify([n.textContent, line(n)]);
  const [row, was] = had ? [line(had), mark(had)] : [];
  const unfolded = [...document.querySelectorAll("details")].filter((d) => d.open).map((d) => d.id);
  draw();
  for (const d of document.querySelectorAll("details")) if (unfolded.includes(d.id)) d.open = true;
  if (document.activeElement === had) return;
  const seen = (n) => n && !n.closest("[hidden]"), [box, ...over] = around.map($);
  const there = (what, where = box) => (seen(where) ? [...where.querySelectorAll(what)].filter(seen) : []);
  const next = there(had.tagName).find((n) => mark(n) === was) ?? there("tr").find((r) => r.children[0].textContent === row)?.querySelector("a")
    ?? [box, ...over].flatMap((where) => there("h1, h2", where))[0];
  if (next?.tagName.startsWith("H")) next.setAttribute("tabindex", "-1");
  next?.focus({ preventScroll: true });
}

/** Does `work` again for as long as the testnet server, or this site, does not answer, and says so in `line`. Whatever else goes wrong is passed on. */
export async function insist(work, line) {
  for (;;) {
    try {
      return await work();
    } catch (err) {
      if (!unanswered(err)) throw err;
      console.warn("not answered:", err.cause ?? err);
      const [what] = err.silent ? /^.*? just now/.exec(err.message) : ["The testnet server is not answering just now"];
      line.textContent = `${what}. This page keeps trying…`;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

/** The results of a module's `check`, as a list. */
export const checkList = (checks, id) => el("ul", { class: "checks", ...(id ? { id } : {}) }, ...checks.map((c) => el("li", {},
  el("span", { class: `tag ${c.pass === false ? "no" : c.pass === null ? "wait" : "ok"}`, text: c.mark }),
  el("span", {}, c.title, el("small", { text: c.detail })))));

export function drawQr(text, box) {
  box.replaceChildren();
  if (!window.qrcode) return void (box.hidden = true);
  const q = window.qrcode(0, "M");
  q.addData(text, "Alphanumeric");
  q.make();
  const n = q.getModuleCount();
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${n} ${n}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  let d = "";
  for (let r = 0; r < n; r += 1) for (let c = 0; c < n; c += 1) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d);
  svg.append(path);
  box.append(svg);
}

/** The Stellar SDK. The QR code script is an extra: without it the pages show addresses as text only. */
export async function loadSdk() {
  await Promise.all([script(SDK), script(QR).catch(() => {})]);
  return window.StellarSdk;
}

/** A contract file published with these pages. */
export async function loadWasm(name) {
  const res = await fetch(`./wasm/${name}.wasm`);
  if (!res.ok) throw new Error(`could not load the published ${name} contract`);
  return new Uint8Array(await res.arrayBuffer());
}

/** The gateway these pages were published with, or null if they were published without one. No link can name another. */
export async function publishedGateway() {
  const res = await fetch("./deployed.json").catch((cause) => ({ cause }));
  if (res.status === 404) return null;
  if (!res.ok) throw Object.assign(new Error("This site is not answering just now. Try again in a moment."), { cause: res.cause, silent: true });
  return (await res.json()).gateway;
}

/** What is kept in this browser. Reading gives the fallback, and writing does nothing, where it is not allowed. `keeps` says whether it is. */
export const inBrowser = {
  keeps() {
    try {
      localStorage.setItem("tieout:keeps", "1");
      localStorage.removeItem("tieout:keeps");
      return true;
    } catch { return false; }
  },
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode, or full */ }
  },
};

const WALLETS = "tieout:test-wallets";
/**
 * Test wallets, by number: on the desk 1 is the seller, 2 the second person
 * and 3 a customer. Their keys are made here and kept in this browser, so
 * that a lockbox opened with them can still be run tomorrow, and an invoice
 * can be paid by the customer it names in another tab. They hold test money
 * from the faucet and nothing else. Testnet is wiped now and then, and their
 * accounts with it, so ones that are not there are funded again.
 */
export async function testWallets(S, desk, numbers) {
  const kept = inBrowser.get(WALLETS, {});
  const keys = numbers.map((n) => [n, kept[n] ? S.Keypair.fromSecret(kept[n]) : S.Keypair.random()]);
  const missing = await desk.missing(keys.map(([, kp]) => kp.publicKey()));
  await Promise.all(missing.map((address) => desk.fund(address)));
  // Read again: another tab may have made the same ones meanwhile, and every tab has to use the same.
  const all = { ...Object.fromEntries(keys.map(([n, kp]) => [n, kp.secret()])), ...inBrowser.get(WALLETS, {}) };
  inBrowser.set(WALLETS, all);
  return numbers.map((n) => signer(S, desk.passphrase, S.Keypair.fromSecret(all[n]), `Test wallet ${n}`));
}
/** Whether this browser has a test seller, and so perhaps lockboxes that only it can run. */
export const haveTestWallets = () => Boolean(inBrowser.get(WALLETS, {})[1]);

/** Asked before a wallet is shown a transaction that could cost far more in network fees than such calls do. */
export const dear = async (fee, usual) => window.confirm(`The testnet server says this could cost up to ${fromUnits(fee)} XLM in network fees. Such a call usually costs ${usual > USUAL_FEE ? `less than ${fromUnits(usual)}` : "a few hundredths of one"}.

It can be right. What nobody has used for a month has to be brought back, and whoever needs it next pays for that. A seller's calls also pay for keeping the contract's code on the network for 120 days, about 1 XLM for each day no seller has paid for yet. It can also mean that the server is wrong, or lying.

Go ahead?`);

/**
 * The Varial browser wallet as `{ name, address, sign(xdr) -> signed xdr }`.
 * These pages never see a real wallet's key.
 */
export async function varial(passphrase) {
  if (!window.freighterApi) await script(VARIAL).catch(() => {});
  const api = window.freighterApi;
  // Every call answers with an `error` field instead of throwing.
  const there = api && (await api.isConnected().catch(() => null));
  if (!there?.isConnected) {
    throw new Error("The Varial wallet (formerly Freighter) was not found in this browser. Install it from varialwallet.com, or use a test wallet.");
  }
  const access = await api.requestAccess();
  if (!access.address) throw new Error(access.error?.message ?? "Varial did not share an address.");
  const net = await api.getNetwork();
  if (net.networkPassphrase !== passphrase) {
    throw new Error("Varial is not on Testnet. Switch its network to Testnet and connect again.");
  }
  return {
    name: "Varial",
    address: access.address,
    sign: async (xdr) => {
      const out = await api.signTransaction(xdr, { networkPassphrase: passphrase, address: access.address });
      if (!out.signedTxXdr) throw new Error(out.error?.message ?? "Varial did not sign the transaction.");
      return out.signedTxXdr;
    },
  };
}
