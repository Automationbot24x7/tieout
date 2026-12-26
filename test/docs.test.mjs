// The documents name tests, files, commands and counts. These checks fail
// when one of those moves on and the document does not.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as S from "@stellar/stellar-sdk";
import { createSellerDesk } from "../docs/desk.js";
import { signer } from "../docs/invoice.js";
import { parseInvoices, statementCsv } from "../docs/sheet.js";
import { G, keyOf } from "./model.mjs";
import { ANN, SELLER, shop } from "./shop.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const DOCUMENTS = ["README.md", "AGENTS.md", ...readdirSync(join(root, "docs")).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)];
const rust = (dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".rs")).map((f) => read(join(dir, f))).join("\n");
const [lockbox, gateway, collector] = ["tieout", "gateway", "collector"].map((contract) => rust(`contracts/${contract}/src`));
const count = (text, pattern) => [...text.matchAll(pattern)].length;

test("every contract test named in the documents exists", () => {
  for (const path of DOCUMENTS) {
    // Test names are sentences: at least four words joined by underscores.
    for (const [, name] of read(path).matchAll(/`([a-z0-9]+(?:_[a-z0-9]+){3,})`/g)) {
      assert.ok(new RegExp(`fn ${name}\\(`).test(lockbox + gateway + collector), `${path} names ${name}`);
    }
  }
});

test("every offline test the documents quote exists", () => {
  let quoted = 0;
  for (const path of DOCUMENTS) {
    for (const [, file, name] of read(path).matchAll(/`(test\/[\w-]+\.test\.mjs)`, "([^"]+)"/g)) {
      quoted++;
      assert.ok(read(file).includes(`test("${name}"`), `${path} quotes "${name}" from ${file}`);
    }
  }
  assert.ok(quoted > 1);
});

/** The places in a file a link can point at: the headings of a document, named as GitHub names them, or the ids of a page. */
const places = (path) => (path.endsWith(".md")
  ? [...read(path).matchAll(/^#+ (.+)$/gm)].map(([, title]) => title.toLowerCase().replace(/[^\w\- ]/g, "").replaceAll(" ", "-"))
  : [...read(path).matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id));

test("every file linked from the documents and the pages exists, and has the place linked to", () => {
  const targets = [
    ...DOCUMENTS.flatMap((path) => [...read(path).matchAll(/\]\(([^)\s]+)\)/g)].map(([, to]) => [path, to])),
    ...["docs/desk.html", "docs/pay.html", "docs/index.html"].flatMap((path) => [...read(path).matchAll(/(?:href|src)="([^"]+)"/g)].map(([, to]) => [path, to])),
  ].filter(([, to]) => !/^(https?:|data:)/.test(to));
  assert.ok(targets.length > 20);
  for (const [from, to] of targets) {
    const [file, place] = to.replace(/\?[^#]*/, "").split("#");
    const path = file ? join(dirname(from), file) : from;
    assert.ok(existsSync(join(root, path)), `${from} links to ${to}`);
    if (place) assert.ok(places(statSync(join(root, path)).isDirectory() ? join(path, "index.html") : path).includes(place), `${from} links to ${to}`);
  }
});

test("every command in the documents exists", () => {
  const { scripts } = JSON.parse(read("package.json"));
  for (const path of [...DOCUMENTS, "app/page.template.html", ".github/workflows/ci.yml"]) {
    for (const [, name] of read(path).matchAll(/npm run ([a-z][a-z:]*)/g)) assert.ok(scripts[name], `${path} says npm run ${name}`);
  }
});

test("the code in the documents does what is said of it", async () => {
  const [, code] = read("docs/HOW-IT-WORKS.md").match(/```js\n([^]*?)```/), { net, box, send } = await shop({ invoices: [] });
  const AsyncFunction = (async () => {}).constructor, sample = new AsyncFunction("given", `with (given) { ${code.replace(/^import .*$/gm, "")} }`), files = {};
  const wallet = signer(S, S.Networks.TESTNET, keyOf(SELLER));
  const run = (rows, names = { Acme: G(ANN) }) => sample({
    S, createSellerDesk, parseInvoices, statementCsv, createInvoiceDesk: (_, { loadWasm }) => Object.assign(net.desk(), { loadWasm }), readFile: (path) => readFile(join(root, path)),
    writeFile: async (path, text) => { files[path] = text; }, lockbox: box.address, seller: G(SELLER), sign: wallet.sign, names, csv: ["Number,Customer,Amount Due", ...rows].join("\n"),
  });
  // More than one signature's worth, and then the same list again, which has nothing new in it but one line.
  const rows = Array.from({ length: 23 }, (_, i) => `${i + 1},Acme,${100 + i}`);
  await run(rows);
  assert.equal(box.books.invoices, 23n);
  net.close();
  send(ANN, box.addressFor(5n), 104);
  net.call(box.address, "collect", 5n);
  net.close();
  await run([...rows, "24,Acme,7"]);
  assert.equal(box.books.invoices, 24n);
  assert.match(files["statement.csv"], /^Date,Amount,Payee,.*\r?\n[\d-]+,104\.00,/);
  // What is unclear is said, and nothing of that list is recorded.
  await assert.rejects(run(["25,Acme,5", "26,Zenith,5", "27,Acme,five"]), /^Error: Row \d+: .*\nNo address yet for Zenith$/);
  assert.equal(box.books.invoices, 24n);
});

test("the numbers of tests the documents give are right", () => {
  const counts = [lockbox, gateway, collector].map((source) => count(source, /^\s*#\[test\]/gm)), [a, b, c] = counts;
  const all = a + b + c, says = (path, words) => assert.ok(new RegExp(words).test(read(path)), `${path} does not say: ${words}`);
  says("README.md", `\`npm run test:contracts\`, ${all} tests`);
  says("docs/CHECKS.md", `${all} contract tests: ${a} of the lockbox,.* ${b} of the gateway,.* and ${c} of the collector`);
  says("AGENTS.md", `\`${a} passed; 0 failed\` for the lockbox, \`${b} passed; 0 failed\` for the gateway and \`${c} passed; 0 failed\` for the collector`);
  says(".github/workflows/ci.yml", `${all} tests: ${a} of the lockbox,[^]*?${b} of the gateway and ${c} of the collector`);
  const offline = readdirSync(join(root, "test")).reduce((sum, file) => sum + count(read(`test/${file}`), /^\s*test\(/gm), 0);
  says("README.md", `\`npm test\`, ${offline} offline checks`);
  says("docs/CHECKS.md", `\\| ${offline} offline checks`);
  says("AGENTS.md", `Runs ${offline} checks .*\`pass ${offline}\``);
  const forged = read("test/payin.test.mjs"), creating = count(forged, /^  bad\((?!")/gm), opening = count(forged, /^  bad\("/gm);
  says("docs/CHECKS.md", `${creating} forged creating transactions and ${opening} forged opening ones`);
  says("docs/DESIGN.md", `runs ${creating} wrong creating transactions and ${opening} wrong opening ones`);
  // Only `npm run mutants` can count its breaks, so this is that they all give the same count, and that nothing was left to be filled in.
  const broken = DOCUMENTS.flatMap((path) => [...read(path).matchAll(/(\d+) (?:places|breaks|broken versions)\b/g)].map(([, n]) => n)).filter((n) => Number(n) > 443);
  assert.ok(broken.length > 3 && new Set(broken).size === 1, `the contracts are broken in ${[...new Set(broken)].join(" or ")} places`);
  for (const path of DOCUMENTS) assert.ok(!read(path).includes("@@"), `${path} has a gap in it`);
});
