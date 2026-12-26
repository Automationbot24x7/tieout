// Enough of a browser to use a page of docs/ from Node: its markup is parsed,
// its scripts run as they are written, and its buttons and forms work. At the
// other end is the network of model.mjs, and time passes when a test says so.
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(`../docs/${name}`, import.meta.url));
const tidy = (text) => text.replace(/\s+/g, " ").trim();

// ---- a document ----------------------------------------------------------------------------

class Node {
  parentNode = null;
  get parentElement() { return this.parentNode?.tagName === "#DOCUMENT" ? null : this.parentNode; }
  remove() { this.replaceWith(); }
  replaceWith(...others) {
    const up = this.parentNode;
    if (!up) return;
    up.insert(others, this);
    up.childNodes.splice(up.childNodes.indexOf(this), 1);
    this.parentNode = null;
    // What is taken out of the document loses the keyboard, even if it is put back.
    if (this.contains?.(up.document.keyboard)) up.document.keyboard = null;
  }
}
class Text extends Node {
  constructor(text) { super(); this.textContent = String(text); }
}
class Element extends Node {
  constructor(document, tag) {
    super();
    Object.assign(this, { document: document ?? this, tagName: tag.toUpperCase(), attributes: new Map(), childNodes: [], listeners: [], dataset: {} });
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith("data-")) this.dataset[name.slice(5)] = String(value);
  }

  insert(kids, before = null) {
    const nodes = kids.map((kid) => (kid instanceof Node ? kid : new Text(kid)));
    for (const node of nodes) node.remove();
    if (before && before.parentNode !== this) throw new Error("the node to insert before is not a child of this one");
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, ...nodes);
    for (const node of nodes) node.parentNode = this;
  }
  append(...kids) { this.insert(kids); }
  prepend(...kids) { this.insert(kids, this.childNodes[0]); }
  insertBefore(kid, before) { this.insert([kid], before); }
  replaceChildren(...kids) {
    for (const kid of [...this.childNodes]) kid.remove();
    this.insert(kids);
  }
  get children() { return this.childNodes.filter((n) => n instanceof Element); }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(text) { this.replaceChildren(...(text === "" ? [] : [text])); }

  *inside() { for (const kid of this.children) { yield kid; yield* kid.inside(); } }
  *upwards() { for (let at = this; at; at = at.parentNode) yield at; }
  contains(node) { return node instanceof Element && [...node.upwards()].includes(this); }
  /** Selectors of tags, classes, ids and attributes, one inside another, and lists of those. */
  matches(selector) {
    const has = (node, name, value) => node.attributes.has(name) && (value === undefined || node.getAttribute(name) === value);
    const fits = (node, part) => part.match(/\[[^\]]+\]|[.#]?[\w-]+/g).every((p) => (p[0] === "." ? node.classList.contains(p.slice(1)) : p[0] === "#" ? node.id === p.slice(1)
      : p[0] === "[" ? has(node, ...p.slice(1, -1).replaceAll('"', "").split("=")) : node.tagName === p.toUpperCase()));
    return selector.split(",").some((one) => {
      const [self, ...outer] = one.trim().split(/\s+/).reverse();
      if (!fits(this, self)) return false;
      for (const node of [...this.upwards()].slice(1)) if (outer.length && fits(node, outer[0])) outer.shift();
      return outer.length === 0;
    });
  }
  querySelectorAll(selector) { return [...this.inside()].filter((node) => node.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  get className() { return this.getAttribute("class") ?? ""; }
  set className(names) { this.setAttribute("class", names); }
  get classList() {
    const names = new Set(this.className.split(/\s+/)), keep = () => (this.className = [...names].join(" "));
    const [add, remove] = [(name) => { names.add(name); keep(); }, (name) => { names.delete(name); keep(); }];
    return { contains: (name) => names.has(name), add, remove, toggle: (name, on) => (on ? add : remove)(name) };
  }

  addEventListener(type, listener) { this.listeners.push([type, listener]); }
  dispatch(type) {
    let prevented = false;
    const event = { type, target: this, preventDefault() { prevented = true; } };
    for (const node of this.upwards()) for (const [wanted, listener] of node.listeners) if (wanted === type) listener(event);
    return !prevented;
  }
  click() {
    if (this.disabled) return;
    if (this.tagName === "BUTTON") this.focus();
    if (this.tagName === "SUMMARY") this.parentNode.open = !this.parentNode.open;
    if (this.tagName === "A" && this.attributes.has("download")) this.document.save(this.href);
    this.dispatch("click");
    const form = this.tagName === "BUTTON" && this.type !== "button" && [...this.upwards()].find((n) => n.tagName === "FORM");
    if (form && form.querySelectorAll("input").every((i) => i.complete) && form.dispatch("submit")) this.document.sent(form);
  }
  get isConnected() { return [...this.upwards()].at(-1) === this.document; }
  /** Whether it is folded away: in a "details" that is not open, and not the line that opens it. */
  get folded() { return this.parentElement?.tagName === "DETAILS" && !this.parentElement.open && this.tagName !== "SUMMARY"; }
  /** Whether it can be seen. */
  get seen() { return ![...this.upwards()].some((n) => n.hidden || n.folded); }
  /** Whether it can be seen and used, which it has to be to have the keyboard. */
  get usable() { return this.isConnected && !this.disabled && this.seen; }
  focus() {
    if (this.usable && (["A", "BUTTON", "INPUT", "SELECT", "SUMMARY", "TEXTAREA"].includes(this.tagName) || this.attributes.has("tabindex"))) this.document.keyboard = this;
  }
  get activeElement() { return this.keyboard?.usable ? this.keyboard : null; }
  scrollIntoView() { this.document.scrolledTo = this.id; }
  closest(selector) { return [...this.upwards()].find((node) => node.matches(selector)) ?? null; }
  /** Its place on the page is how many elements that are shown come before it; on the screen, that less how far `scrolled` says somebody has scrolled. */
  getBoundingClientRect() {
    const { scrolled = 0 } = this.document;
    let top = 0;
    const walk = (node) => node === this || (!node.hidden && !node.folded && ((top += 1), node.children.some(walk)));
    return { left: -scrolled, top: (walk(this.document) ? top : 0) - scrolled };
  }

  // ---- fields
  /** Whether the browser itself has nothing against what is in it. */
  get complete() {
    const pattern = this.getAttribute("pattern");
    return this.value === "" ? !this.required : !pattern || new RegExp(`^(?:${pattern})$`).test(this.value);
  }
  get options() { return this.querySelectorAll("option"); }
  get value() {
    if (this.tagName === "SELECT") return (this.options.find((o) => o === this.typed) ?? this.options.findLast((o) => o.selected) ?? this.options[0])?.value ?? "";
    return this.typed ?? this.getAttribute("value") ?? (["OPTION", "TEXTAREA"].includes(this.tagName) ? this.textContent : "");
  }
  set value(value) { this.typed = this.tagName === "SELECT" ? this.options.find((o) => o.value === String(value)) : String(value); }
  get checked() { return this.on ?? this.attributes.has("checked"); }
  set checked(on) {
    if (on) for (const other of this.document.querySelectorAll("input")) if (other.name === this.name) other.on = false;
    this.on = on;
  }
  get elements() {
    const fields = this.querySelectorAll("input"), chosen = (name) => fields.find((f) => f.name === name && f.checked)?.value ?? "";
    return Object.fromEntries(fields.filter((f) => f.type === "radio").map(({ name }) => [name, { value: chosen(name) }]));
  }
}
for (const name of ["id", "title", "href", "src", "type", "name"]) {
  Object.defineProperty(Element.prototype, name, { get() { return this.getAttribute(name) ?? ""; }, set(value) { this.setAttribute(name, value); } });
}
for (const name of ["hidden", "disabled", "required", "selected", "open"]) {
  Object.defineProperty(Element.prototype, name, { get() { return this.attributes.has(name); }, set(on) { if (on) this.setAttribute(name, ""); else this.attributes.delete(name); } });
}

/** The document a page's markup describes. Every attribute in docs/ is quoted, and every element that needs an end has one. */
function parse(html) {
  const document = new Element(null, "#document"), plain = (text) => text.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  let at = document;
  for (const [, end, tag, attributes, source, text] of html.matchAll(/<!--[^]*?-->|<!doctype[^>]*>|<(\/?)([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>(?:(?<=<script[^>]*>)([^]*?)(?=<\/script>))?|([^<]+)/gi)) {
    if (text) at.append(plain(text));
    if (!tag) continue;
    if (end) { at = at.parentNode; continue; }
    const node = new Element(document, tag);
    for (const [, name, value = ""] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) node.setAttribute(name, plain(value));
    if (source) node.append(source);
    at.append(node);
    if (!["META", "LINK", "INPUT", "BR"].includes(node.tagName)) at = node;
  }
  return Object.assign(document, {
    head: document.querySelector("head"), body: document.querySelector("body"), keyboard: null,
    createElement: (tag) => new Element(document, tag), createElementNS: (_space, tag) => new Element(document, tag),
    getElementById: (id) => document.querySelector(`#${id}`),
  });
}

// ---- a page, open in a tab -------------------------------------------------------------------

const AsyncFunction = (async () => {}).constructor;

/**
 * Opens a page and waits until it has nothing more to do. `shelf` is what the
 * browser has kept: give two pages the same and they are tabs of one browser.
 * `wallet` is a browser wallet, and `qr` what draws QR codes, for a page that
 * can load the scripts these come with. `site` is where docs/ is served.
 */
export async function open(name, { net, query = "", shelf = new Map(), wallet = null, qr = null, site = "http://127.0.0.1:4173/" }) {
  const document = parse(read(name).toString("utf8")), url = new URL(`${site}${name}${query}`);
  const files = [], warnings = [], went = [], copied = [], asked = [], waiting = [];

  // ---- time, which stands still between two calls of `pass`
  let skipped = 0, timers = [];
  const now = () => Date.now() + skipped;
  const timer = (repeats) => (run, ms = 0) => {
    const mine = { run, at: now() + ms, every: repeats ? ms : 0 };
    timers.push(mine);
    return mine;
  };
  const stop = (mine) => { timers = timers.filter((t) => t !== mine); };
  // What runs outside the thread of the page: only hashes do.
  let hashed = 0, hashing = 0;
  async function digest(...args) {
    hashing += 1;
    try { return await crypto.subtle.digest(...args); } finally { hashing -= 1; hashed += 1; }
  }
  /** Waits until every question has been answered, and nothing follows from the answers. */
  async function settle() {
    for (let quiet = 0, before = -1; quiet < 3;) {
      await new Promise(setImmediate);
      const done = net.asked + hashed;
      quiet = done === before && hashing === 0 ? quiet + 1 : 0;
      before = done;
    }
  }
  async function pass(ms) {
    const end = now() + ms;
    for (let next; (next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]);) {
      skipped = Math.max(skipped, next.at - Date.now());
      if (next.every) next.at += next.every;
      else stop(next);
      next.run();
      await settle();
    }
    skipped = Math.max(skipped, end - Date.now());
    proofread();
  }
  /** Nothing a page says, and nothing it links to, has a word in it that only a slip in its script can have put there. */
  function proofread() {
    const said = [page.text(), ...[...document.body.inside()].flatMap((node) => [...node.attributes.values()])];
    const slip = said.map((text) => /.{0,60}(?:\b(?:undefined|null|NaN)\b|\[object ).{0,20}/.exec(text)?.[0]).find(Boolean);
    if (slip) throw new Error(`the page says "${slip}"`);
  }

  // A question is answered with no, as by somebody who did not expect it, until a test says otherwise.
  const window = { confirm: (question) => { asked.push(question); return page.agrees; }, print: () => void files.push("printed") };
  const go = (to) => went.push(new URL(to, url).href);
  // A form that no script takes care of: the page is loaded again, with what was filled in in its address.
  document.sent = (form) => go(`?${new URLSearchParams(form.querySelectorAll("input").filter((i) => i.getAttribute("name")).map((i) => [i.getAttribute("name"), i.value]))}`);
  // What a script offers as a file takes up room until it is taken back, and is saved when a link to it is pressed.
  const offered = new Map();
  document.save = (href) => files.push(offered.get(href));
  /** The files next to the page, and the history server. Nothing else can be reached. */
  const fetch = async (to) => {
    const [, file] = /^\.\/(.+)$/.exec(to) ?? [];
    if (!file) return net.fetch(to);
    if (net.failing("file", file)) return { ok: false, status: 503 };
    if (file === "deployed.json" && !net.gateway) return { ok: false, status: 404 };
    return { ok: true, json: async () => ({ gateway: net.gateway }), arrayBuffer: async () => read(file) };
  };
  /** What a page's scripts find in a browser. */
  const globals = {
    window, document, Node, fetch, globalThis: { fetch }, setTimeout: timer(false), setInterval: timer(true), clearTimeout: stop,
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now()])); }
      static now() { return now(); }
    },
    crypto: { subtle: { digest }, getRandomValues: (bytes) => crypto.getRandomValues(bytes) },
    localStorage: { getItem: (key) => shelf.get(key) ?? null, setItem: (key, value) => void shelf.set(key, String(value)), removeItem: (key) => void shelf.delete(key) },
    location: { get href() { return url.href; }, set href(to) { go(to); }, get search() { return url.search; }, set search(to) { go(to); }, hostname: url.hostname, protocol: url.protocol, hash: url.hash, reload() { go(url); } },
    history: { pushState: (_state, _title, to) => { url.href = new URL(to, url).href; } },
    navigator: { clipboard: { writeText: async (text) => void copied.push(text) } },
    addEventListener: (type, listener) => waiting.push([type, listener]),
    console: { ...console, warn: (...said) => warnings.push(said.map((s) => s?.message ?? String(s)).join(" ")) },
    URL: Object.assign(class extends URL {}, { createObjectURL: (file) => { offered.set(`blob:${offered.size}`, file); return [...offered.keys()].at(-1); }, revokeObjectURL: (href) => void offered.delete(href) }),
  };
  // The scripts a page adds come from a CDN, and leave something in the window. One that this page is not given cannot be loaded.
  const scripts = { "stellar-sdk": { StellarSdk: net.sdk }, "varial-sdk": wallet && { freighterApi: wallet }, "qrcode-generator": qr && { qrcode: qr } };
  const { append } = document.head;
  document.head.append = (script) => {
    append.call(document.head, script);
    const [, brings] = Object.entries(scripts).find(([name]) => script.src.includes(`/${name}@`));
    Object.assign(window, brings);
    queueMicrotask(() => (brings ? script.onload : script.onerror)?.());
  };

  /** Runs a module as a function, with those globals, after the modules it imports. Returns what it exports. */
  const modules = new Map();
  async function load(from) {
    if (!modules.has(from)) modules.set(from, await run(read(from).toString("utf8"), from));
    return modules.get(from);
  }
  async function run(source, label) {
    const exported = [], imported = {};
    for (const [, from] of source.matchAll(/^import .* from "\.\/(.+)";$/gm)) imported[from] = await load(from);
    const body = source.replace(/^import (\{.*\}) from "\.\/(.+)";$/gm, 'const $1 = imported["$2"];').replace(/\bimport\("\.\/(.+?)"\)/g, 'load("$1")')
      .replace(/^export ((?:async )?(?:const|function|class) ([\w$]+))/gm, (_, start, id) => { exported.push(id); return start; });
    return new AsyncFunction("imported", "load", ...Object.keys(globals), `"use strict";${body}\nreturn { ${exported.join(", ")} };\n//# sourceURL=docs/${label}`)(imported, load, ...Object.values(globals));
  }

  const find = (label) => {
    const buttons = document.querySelectorAll("button").filter((b) => b.seen), is = (b) => (typeof label === "string" ? tidy(b.textContent) === label : label.test(tidy(b.textContent)));
    const [button] = buttons.filter(is);
    if (!button) throw new Error(`there is no button ${label}, only ${buttons.map((b) => tidy(b.textContent)).join(" | ")}`);
    return button;
  };
  const page = {
    document, files, warnings, went, copied, shelf, asked, offered, agrees: false, settle, pass, find,
    get url() { return url.href; },
    /** What the page's clock says. */
    get now() { return now(); },
    /** What can be read in an element, or on the whole page, without what is hidden. */
    text(id) {
      const visible = (node) => (node.hidden || node.folded || node.tagName === "SCRIPT" ? "" : node instanceof Element ? node.childNodes.map(visible).join(node.tagName === "TR" || node.tagName === "DL" ? " " : "") : node.textContent);
      return tidy(visible(id ? document.getElementById(id) : document.body));
    },
    /** Waits for as long as the page says that it is doing something. */
    async wait() {
      await settle();
      for (let tries = 0; document.querySelectorAll(".spin").some((n) => n.seen); tries++) {
        if (tries === 1000) throw new Error(`the page is still busy: ${page.text()}`);
        await pass(500);
      }
    },
    /** Goes back, as with the browser's own button, to where the page was before it put something else in its address. */
    back() { for (const [type, listener] of waiting) if (type === "popstate") listener(); },
    /** Lets time pass until something is so. */
    async until(so) {
      for (let tries = 0; !so(); tries++) {
        if (tries === 1000) throw new Error(`that did not come: ${page.text()}`);
        await pass(100);
      }
    },
    /** Presses a button as a person does: a moment after it came, and then waits for what comes of it. */
    async press(label) {
      await pass(1000);
      if (find(label).disabled) throw new Error(`the button ${label} is off: ${find(label).title}`);
      find(label).click();
      await page.wait();
    },
    /** Opens what is folded away under an element, if it is not open yet. */
    async unfold(id) {
      const [details] = [document.getElementById(id), ...document.getElementById(id).querySelectorAll("details")].filter((n) => n.tagName === "DETAILS");
      if (!details.open) details.querySelector("summary").click();
      await settle();
    },
    /** Puts something in a field, or chooses it. One that cannot be seen cannot be filled in. */
    async fill(field, value) {
      const node = typeof field === "string" ? document.getElementById(field) : field;
      if (!node.usable) throw new Error(`the field ${node.id} cannot be used`);
      node.focus();
      node.value = value;
      node.dispatch("input");
      node.dispatch("change");
      await settle();
    },
  };
  const script = document.querySelectorAll("script").at(-1);
  await Promise.race([run(script.textContent, name), page.wait()]);
  await page.wait();
  return page;
}
