// What the commands in app/ print, on the network in memory (model.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as S from "@stellar/stellar-sdk";
import { loadWasm } from "../app/chain.mjs";
import { paidFor } from "../app/extend.mjs";
import { report } from "../app/invoice.mjs";
import { createPayIn } from "../docs/payin.js";
import { G, LOCKBOX_CODE } from "./model.mjs";
import { ANN, BOB, EVE, shop, units } from "./shop.mjs";

test("an invoice's address is printed once every comparison has passed, and what they came to comes first", async () => {
  const good = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB]] }), { net, box, made, address, send } = good;
  const asked = ({ net, box, made }, number = "1", more = {}) => report(net.desk(), { lockbox: box.address, number, made, ...more });
  const text = async (...args) => { const { lines, passed } = await asked(...args); return [lines.join("\n"), passed]; };
  send(ANN, address(1), 200);
  net.call(box.address, "credit_note", 1n, units(50), "");
  net.close();
  const [open, fine] = await text(good);
  assert.equal(fine, true);
  assert.match(open, /^Invoice 1   Part paid\n\nEvery comparison below passed\./);
  assert.ok(open.includes(`
  invoiced     500 TUSD
  taken off    50 TUSD since, by the seller
  booked       0 TUSD
  waiting      200 TUSD at the address, not yet collected
  still due    250 TUSD
  pay to       ${address(1)}
  token        TUSD, issued by ${G(50)}
  refunds to   ${G(ANN)}
`));
  assert.equal(open.match(/^  same  /gm).length, 5);

  // Nothing says how it was created; it was created with other code.
  const rigged = await shop({ code: { of: LOCKBOX_CODE, is: "ab".repeat(32) } });
  net.failing = (method) => method === "history";
  for (const [from, says, more] of [
    [good, /^A check could not be made: see the line marked "unchecked"\. Do not pay this invoice until it can\./m, { made: null }],
    [rigged, /^A check FAILED\. Do not pay this invoice\. Its address is not given here\.$/m, {}],
  ]) {
    const [out, passed] = await text(from, "1", more);
    assert.equal(passed, false);
    assert.match(out, says);
    assert.ok(out.search(says) < out.indexOf("  invoiced"), "before anything else");
    assert.ok(!out.includes(from.address(1)));
  }
  net.failing = () => false;
  await assert.rejects(asked(good, "9"), /#2\b/, "there is none");
});

test("the pay-in accounts of an invoice are printed with what they hold, and only a good one is called that", async () => {
  const { net, box, made, address, send } = await shop({ invoices: [[1, 500, ANN], [2, 300, BOB]] }), desk = net.desk();
  const payin = createPayIn(S, desk, { gateway: net.gateway, loadWasm }), funder = await desk.throwaway();
  const about = async (number, more = {}) => (await report(net.desk(), { lockbox: box.address, number, made, payin, ...more })).lines.join("\n");
  assert.doesNotMatch(await about("1"), /pay-in/);
  const { account } = await payin.create(funder, await desk.load(box.address, 1n));
  send(EVE, account, 40);
  assert.match(await about("1"), new RegExp(`pay-in address  ${account}\\n +passes every check: an ordinary payment to it can only end up at this invoice\\n(?:  same .*\\n.*\\n){5}  read  It holds 40 TUSD that has not been passed on\\. Anyone can call forward\\(${account}\\) on ${net.gateway}, before about 2`));

  // Somebody else has the gateway name another one, which a key can sign for. The money in the first is not forgotten.
  net.payIn(G(70), address(1), { weight: 1 });
  net.payIn(G(71), address(1), { approved: false });
  net.payIn(G(72), address(1), { weight: 1 });
  net.close();
  send(EVE, G(71), 7);
  const now = await about("1", { named: G(70) });
  assert.equal(now.match(/TURNED DOWN: do not pay it/g).length, 2, "the one in the link, and the one the gateway names");
  assert.match(now, new RegExp(`pay-in address  ${account}\\n  read  It holds 40 TUSD`));
  assert.match(now, new RegExp(`pay-in address  ${G(71)}\\n  read  7 TUSD is in this account, that does not let the gateway move it\\. Nobody can move it\\.`));
  assert.match(now, /^Every comparison below passed/m, "none of which is the invoice's fault");
  net.failing = (method) => method === "getEvents";
  assert.match(await about("1"), /Which other pay-in accounts it has been given this week could not be looked up\./);
  net.failing = (method, tx) => method === "simulateTransaction" && /"latest"/.test(JSON.stringify(tx.operations?.[0].func ?? ""));
  assert.match(await about("1"), /pay-in addresses could not be read: The testnet server is not answering just now\./);
});

test("what the network has archived is said to be, and is not taken for something paid for", () => {
  const day = 17_280, now = 1_000_000;
  assert.equal(paidFor([now + 3 * day, null, now + 2 * day + 5], now), `all 2 entries are paid for until ledger ${now + 2 * day + 5}, about 2 days from now`);
  assert.equal(paidFor([now + 3 * day, 0, null, now], now), `2 of 3 entries are paid for until ledger ${now}, about 0 days from now; the other 1 the network has archived: nothing is lost, and the next call that needs it brings it back for a fee`);
  assert.equal(paidFor([0, now - 1], now), "all of it the network has archived: nothing is lost, and the next call that needs them brings them back for a fee");
});
