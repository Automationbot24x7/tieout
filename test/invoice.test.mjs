// Offline checks of the invoice page's module (docs/invoice.js). What it
// does on testnet is checked by `npm run invoice` and `npm run playground`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { explain } from "../docs/invoice.js";

const page = readFileSync(new URL("../docs/pay.html", import.meta.url), "utf8");

test("a refusal by the token is not explained with the lockbox's error names", () => {
  const ten = "HostError: Error(Contract, #10)\n\nEvent log (newest first): ...";
  assert.match(explain(ten, "token"), /does not hold enough/);
  assert.match(explain(ten, "lockbox"), /NoCredit/);
  assert.match(explain("HostError: Error(Contract, #13)", "token"), /trustline/);
  assert.match(explain("HostError: Error(Contract, #5)"), /NothingToCollect/);
  assert.match(explain("HostError: Error(Contract, #99)"), /error 99/);
});

test("anything else is passed on as its first line, cut short", () => {
  assert.equal(explain(new Error("The user rejected this request.\nstack")), "The user rejected this request.");
  assert.ok(explain("x".repeat(1000)).length <= 220);
});

test("the invoice page loads pinned versions and never builds markup from text", () => {
  for (const url of page.match(/https:\/\/cdn\.jsdelivr\.net\/[^"]+/g)) assert.match(url, /@\d+\.\d+\.\d+\//, url);
  assert.doesNotMatch(page, /innerHTML|document\.write|eval\(/);
});

test("the Stellar SDK the pages load from the CDN is, byte for byte, the one in node_modules", async () => {
  const { createHash } = await import("node:crypto");
  const sdk = readFileSync(new URL("../node_modules/@stellar/stellar-sdk/dist/stellar-sdk.min.js", import.meta.url));
  const expected = `sha384-${createHash("sha384").update(sdk).digest("base64")}`;
  const version = JSON.parse(readFileSync(new URL("../node_modules/@stellar/stellar-sdk/package.json", import.meta.url))).version;
  for (const file of ["../docs/pay.html", "../docs/index.html"]) {
    const html = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(html.includes(`@stellar/stellar-sdk@${version}/dist/stellar-sdk.min.js`), `${file} loads version ${version}`);
    assert.ok(html.includes(expected), `${file} pins that file's hash`);
  }
  assert.equal(page.match(/sha384-[A-Za-z0-9+/=]+/g).length, 3, "every script pay.html loads is pinned");
});
