// npm run mutants: do the contract tests notice when a contract is wrong?
//
// Breaks the lockbox, the collector and the gateway on purpose, in one place
// at a time, and runs the tests against each broken contract. A break that no
// test notices is a missing test. The breaks are not chosen by hand: every
// function of the three contracts is gone through by the rules below, so
// every guard, signature check, sum, comparison, storage write and event is
// broken once in each way the rules know.
//
// All of them are compiled into one copy of the contracts, under target/, and
// the environment variable MUTANT says which one is in force. So there is one
// build, and then a run of the tests for each.
//
//   npm run mutants              the count, and every break nothing noticed
//   npm run mutants -- --all     every break, with the test that noticed it
//
// Exit code 0 means every break was noticed, apart from those in SAME below,
// which leave the contract doing exactly what it did.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const COPY = join(ROOT, "target", "mutants");
const CONTRACTS = ["tieout", "collector", "gateway"];
const all = process.argv.includes("--all");

/** Breaks that change nothing anyone could see, and why. They are checked too: a test that notices one is an error here. */
const SAME = {
  'tieout, rescue: "if other.balance(&address) <= 0" never': "the guard after the collector's sweep gives the same answer, and what was done before it is undone",
  'tieout, rescue: "&address) <= 0" becomes "&address) < 0"': "for the same reason",
  'tieout, refund: "&true" becomes "&false"': "only whether a request number is there is ever read, not what is stored under it",
  'tieout, record: "collector: false" becomes "collector: true"': "it is set again, from what is at the address, before the invoice is stored",
  'tieout, receipt_for: "credit: 0" becomes "credit: 1"': "it is set again before the receipt is stored",
  'tieout, post: "0" becomes "1"': "each of the entry's 49 bytes is written over",
};

// ---- making the broken copies ------------------------------------------------

const breaks = []; // { contract, line, fn, what }, numbered from 1 in this order

function instrument(contract, source, errors) {
  const spaces = (m) => m.replace(/[^\n]/g, " ");
  const text = source.replace(/\/\/[^\n]*/g, spaces);
  const mask = text.replace(/"(?:\\.|[^"\\])*"/g, spaces); // for looking: every position is still the same
  let fn = "", returns = "";

  /** The position of the bracket that closes the one at `i`. */
  function close(i) {
    for (let depth = 0; ; i++) {
      if ("([{".includes(mask[i])) depth++;
      if (")]}".includes(mask[i]) && --depth === 0) return i;
    }
  }
  /** The first `what` between `from` and `to` that is inside no bracket, or -1. */
  function outside(what, from, to) {
    for (let i = from; i < to; i++) {
      if (mask.startsWith(what, i)) return i;
      if ("([{".includes(mask[i])) i = close(i);
    }
    return -1;
  }
  const squeeze = (s) => s.trim().replace(/\s+/g, " ");
  /** Lists a break and returns its number. */
  const add = (at, what) => breaks.push({ contract, fn, what, line: source.slice(0, at).split("\n").length });

  const SWAPS = { "<=": "<", "<": "<=", ">=": ">", ">": ">=", "==": "!=", "!=": "==", "&&": "||", "||": "&&", "+": "-", "-": "+", "+=": "-=", "-=": "+=" };
  /** Every change of one operator, number or name in an expression, as [number of the break, the changed text]. */
  function changes(from, to) {
    const out = [];
    const change = (i, length, put) => {
      // What is shown is the few words around the change, not the whole statement.
      const start = Math.max(from, mask.slice(0, i).search(/[^,;({[\n]*$/)), rest = mask.slice(i + length, to).search(/[,;)}\n]|$/);
      const [a, b] = [text.slice(start, i), text.slice(i + length, i + length + rest)];
      out.push([add(i, `"${squeeze(a + text.slice(i, i + length) + b)}" becomes "${squeeze(a + put + b)}"`), text.slice(from, i) + put + text.slice(i + length, to)]);
    };
    const part = mask.slice(from, to);
    for (const m of part.matchAll(/(?<= )(<=|>=|==|!=|<|>|&&|\|\||\+=|-=|\+|-)(?= )/g)) change(from + m.index, m[0].length, SWAPS[m[0]]);
    for (const m of part.matchAll(/\.(min|max)\(/g)) change(from + m.index, 5, m[1] === "min" ? ".max(" : ".min(");
    for (const m of part.matchAll(/\b(true|false)\b/g)) change(from + m.index, m[0].length, String(m[0] !== "true"));
    for (const m of part.matchAll(/(?<![\w.]|; )\d[\d_]*(?![\w.])/g)) change(from + m.index, m[0].length, String(Number(m[0].replaceAll("_", "")) + 1));
    for (const m of part.matchAll(/\bError::(\w+)/g)) change(from + m.index, m[0].length, `Error::${errors[(errors.indexOf(m[1]) + 1) % errors.length]}`);
    for (const m of part.matchAll(/\[(&\w+(?:, &\w+)+)\]/g)) {
      const names = m[1].split(", ");
      for (const name of names) change(from + m.index, m[0].length, `[${names.filter((n) => n !== name).join(", ")}]`);
    }
    return out;
  }
  const choose = (variants, original) => (variants.length === 0 ? original
    : `match mutant() { ${variants.map(([n, changed]) => `${n} => { ${changed} }`).join("\n")} _ => { ${original} } }`);

  /** An `if`, with its condition always false and always true as well, or its `let` never matching. */
  function conditional(from, to, tail) {
    const open = outside("{", from, to), shut = close(open), after = mask.slice(shut + 1, to);
    let out;
    const pattern = /^if (let .*? = )/.exec(mask.slice(from, open));
    if (pattern) {
      const start = from + pattern[0].length;
      out = `if ${pattern[1]}${text.slice(start, open)}.filter(|_| mutant() != ${add(from, `"${squeeze(text.slice(from, open))}" never`)}) `;
    } else {
      const start = from + 3, condition = squeeze(text.slice(start, open));
      const variants = [[add(from, `"if ${condition}" never`), "false"], [add(from, `"if ${condition}" always`), "true"]];
      // Turning around a condition that is one comparison would only repeat those two.
      const plain = / (==|!=) /.test(condition) && !/ (&&|\|\||<=|>=|<|>|\+|-) /.test(condition);
      if (!plain) variants.push(...changes(start, open));
      out = `if ${choose(variants, text.slice(start, open))} `;
    }
    out += `{ ${block(open + 1, shut, tail)} }`;
    const otherwise = /^\s*else\s*/.exec(after);
    if (!otherwise) return out;
    const next = shut + 1 + otherwise[0].length;
    return `${out} else ${mask[next] === "{" ? `{ ${block(next + 1, close(next), tail)} }` : conditional(next, to, tail)}`;
  }

  /** The statements between two positions, each with its breaks. `tail`: whether the last one is what the function returns. */
  function block(from, to, tail) {
    const out = [];
    for (let i = from; ;) {
      while (i < to && /\s/.test(mask[i])) i++;
      if (i >= to) return out.join("\n");
      const start = i, word = /^\w*/.exec(mask.slice(i, i + 12))[0];
      if (word === "if" || word === "for") {
        let end = close(outside("{", i, to));
        for (let more; (more = /^\s*else\s*/.exec(mask.slice(end + 1, to)));) end = close(outside("{", end + 1 + more[0].length, to));
        i = end + 1;
        if (word === "if") out.push(conditional(start, i, tail && mask.slice(i, to).trim() === ""));
        else {
          const open = outside("{", start, to);
          out.push(`${text.slice(start, open)} { ${block(open + 1, end, false)} }`);
        }
        continue;
      }
      const semicolon = outside(";", i, to);
      if (semicolon === -1) { // the value of the block
        const value = text.slice(start, to), variants = changes(start, to);
        if (tail && /^(i128|u64)$/.test(returns)) variants.push([add(start, `returns "${squeeze(value)}" and one more`), `(${value}) + 1`]);
        const ok = tail && /^Result<(i128|u64), Error>$/.test(returns) && /^Ok\(([^]*)\)$/.exec(value.trim());
        if (ok) variants.push([add(start, `returns "${squeeze(ok[1])}" and one more`), `Ok((${ok[1]}) + 1)`]);
        out.push(choose(variants, value));
        return out.join("\n");
      }
      i = semicolon + 1;
      if (word === "let") {
        const equals = outside(" = ", start, semicolon) + 3;
        out.push(`${text.slice(start, equals)}${choose(changes(equals, semicolon), text.slice(equals, semicolon))};`);
      } else if (word === "return") {
        out.push(`return ${choose(changes(start + 7, semicolon), text.slice(start + 7, semicolon))};`);
      } else {
        const statement = squeeze(text.slice(start, i));
        const without = [add(start, `without "${statement.length > 90 ? `${statement.slice(0, 60)} … ${statement.slice(-24)}` : statement}"`), ""];
        out.push(choose([without, ...changes(start, i)], text.slice(start, i)));
      }
    }
  }

  let out = "", done = 0;
  for (const m of mask.matchAll(/\bfn (\w+)/g)) {
    if (m.index < done) continue;
    const params = close(mask.indexOf("(", m.index)), open = mask.slice(params).search(/[{;]/) + params;
    if (mask[open] === ";") continue; // declared, not written, here
    fn = m[1];
    returns = squeeze(mask.slice(params + 1, open)).replace(/^-> /, "");
    const shut = close(open);
    out += `${text.slice(done, open + 1)}\n${block(open + 1, shut, true)}\n`;
    done = shut;
  }
  return `${out.replace("#![no_std]", "#![no_std]\n#![allow(warnings)]")}${text.slice(done)}
/// Which break is in force: none unless the environment says so.
fn mutant() -> u32 {
    extern crate std;
    static N: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    *N.get_or_init(|| std::env::var("MUTANT").map_or(0, |n| n.parse().unwrap()))
}
`;
}

function prepare() {
  rmSync(COPY, { recursive: true, force: true });
  mkdirSync(COPY, { recursive: true });
  for (const path of ["Cargo.toml", "Cargo.lock", "wasm", ...CONTRACTS.map((c) => join("contracts", c))]) cpSync(join(ROOT, path), join(COPY, path), { recursive: true });
  for (const contract of CONTRACTS) {
    // The copy is built where the original is, to share its dependencies. By any other name, cargo would take the one for the other.
    const manifest = join(COPY, "contracts", contract, "Cargo.toml");
    writeFileSync(manifest, readFileSync(manifest, "utf8").replace(`name = "${contract}"`, `name = "broken-${contract}"`));
    const src = join(COPY, "contracts", contract, "src");
    const source = readFileSync(join(src, "lib.rs"), "utf8").replaceAll("\r\n", "\n");
    const types = contract === "tieout" ? readFileSync(join(src, "types.rs"), "utf8") : source;
    const errors = [...(/pub enum Error \{([^]*?)\n\}/.exec(types)?.[1] ?? "").matchAll(/^ {4}(\w+) = \d+,/gm)].map((m) => m[1]);
    writeFileSync(join(src, "lib.rs"), instrument(contract, source, errors));
  }
  // The first hundred random sequences notice what a thousand do, or this script says that they do not.
  const random = join(COPY, "contracts", "tieout", "src", "test", "invariant.rs");
  writeFileSync(random, readFileSync(random, "utf8").replace("const SEQUENCES: u64 = 1_000;", "const SEQUENCES: u64 = 100;"));
}

/** Builds the tests of the copy, with the dependencies already built for the original. Returns their programs by contract. */
async function build() {
  const cargo = spawn("cargo", ["test", "--workspace", "--no-run", "--message-format=json"], {
    cwd: COPY, env: { ...process.env, CARGO_TARGET_DIR: join(ROOT, "target") }, stdio: ["ignore", "pipe", "inherit"],
  });
  const programs = {};
  for await (const line of createInterface({ input: cargo.stdout })) {
    const message = JSON.parse(line);
    if (message.reason === "compiler-message" && message.message.level === "error") console.error(message.message.rendered);
    if (message.executable && message.profile.test) programs[message.target.name.replace("broken_", "")] = message.executable;
  }
  const code = cargo.exitCode ?? await new Promise((done) => cargo.on("close", done));
  if (code !== 0) throw new Error("The broken copy does not build.");
  return programs;
}

/**
 * Runs tests with one break in force, until one fails. Returns that test's
 * name, or null if all passed. A break can also keep the tests going for ever:
 * one leaves the journal without a last page, and they read on until the
 * computer has no memory left. So a run is stopped after `limit` milliseconds,
 * and tests that do not end count as having noticed.
 */
function firstFailure(program, n, worker, args, threads, limit) {
  // The SDK writes a snapshot of each test's ledger where the test runs, so each worker has a place of its own.
  const cwd = join(COPY, "run", String(worker));
  mkdirSync(cwd, { recursive: true });
  return new Promise((done) => {
    const run = spawn(program, [`--test-threads=${threads}`, ...args], { cwd, env: { ...process.env, MUTANT: String(n) }, stdio: ["ignore", "pipe", "ignore"] });
    let failed = null;
    createInterface({ input: run.stdout }).on("line", (line) => {
      const name = /^test (\S+)(?: - should panic)? \.\.\. FAILED/.exec(line)?.[1];
      if (name && !failed) { failed = name.replace(/^test::/, ""); run.kill(); }
    });
    const timer = setTimeout(() => { failed ??= "the tests never end"; run.kill(); }, limit);
    run.on("close", (code) => { clearTimeout(timer); done(failed ?? (code === 0 ? null : "the tests stopped")); });
  });
}

/** Does `work` for every item, `width` at a time. */
async function each(items, width, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: width }, async (_, worker) => {
    while (queue.length) await work(queue.shift(), worker);
  }));
}

const started = Date.now();
prepare();
console.log(`${breaks.length} breaks in ${CONTRACTS.length} contracts. Building them into one copy.`);
const programs = await build();
let limit = 60_000;
for (const contract of CONTRACTS) {
  const from = Date.now(), failed = await firstFailure(programs[contract], 0, 0, [], 4, 3_600_000);
  if (failed) throw new Error(`With no break in force, ${contract} fails ${failed}.`);
  limit = Math.max(limit, 10 * (Date.now() - from));
}
console.log(`Built, and with none in force every test passes: ${Math.round((Date.now() - started) / 1000)} seconds.`);

const numbered = breaks.map((b, i) => ({ ...b, n: i + 1, by: null }));
const width = Math.max(2, Math.floor(availableParallelism() / 2));
await each(numbered, width, async (b, worker) => { b.by = await firstFailure(programs[b.contract], b.n, worker, ["--skip", "invariant"], 1, limit); });
// The random sequences take longest, so only what the other tests missed is run through them.
await each(numbered.filter((b) => !b.by && b.contract === "tieout"), Math.max(1, Math.floor(width / 3)),
  async (b, worker) => { b.by = await firstFailure(programs.tieout, b.n, worker, ["invariant"], 4, limit); });

const name = (b) => `${b.contract}, ${b.fn}: ${b.what}`;
if (all) for (const b of numbered) console.log(`  ${b.by ? "noticed" : name(b) in SAME ? "same   " : "MISSED "} contracts/${b.contract}/src/lib.rs:${b.line}  ${b.fn}: ${b.what}${b.by ? `  <- ${b.by}` : ""}`);
const missed = numbered.filter((b) => !b.by && !(name(b) in SAME));
const stale = Object.keys(SAME).filter((key) => !numbered.some((b) => name(b) === key && !b.by));
if (!all) for (const b of missed) console.log(`  MISSED  contracts/${b.contract}/src/lib.rs:${b.line}  ${b.fn}: ${b.what}`);
for (const key of stale) console.log(`  STALE   said to change nothing, but it is noticed or gone: ${key}`);
const noticed = numbered.filter((b) => b.by).length;
console.log(`\n${noticed} of ${numbered.length} breaks noticed by a test, ${numbered.length - noticed - missed.length} that change nothing, ${missed.length} missed, in ${Math.round((Date.now() - started) / 1000)} seconds.`);
process.exit(missed.length || stale.length ? 1 : 0);
