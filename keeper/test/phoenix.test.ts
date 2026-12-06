// The Phoenix price check: when it holds rounds and when it stands aside.
// Run: npm run test:keeper
import assert from "node:assert/strict";
import { test } from "node:test";
import { GAP_LIMIT_BPS, Phoenix } from "../src/phoenix.js";

const quiet = () => {};
/** An oracle at $100.00 (8 decimals, as the rollup feed reports it). */
const at100 = () => 100_00000000;

test("prices within the limit: rounds play", () => {
  const p = new Phoenix(at100, quiet);
  for (let i = 0; i < 5; i++) p.update(100.5); // 50 bps apart
  assert.equal(p.gapBps(), 50);
  assert.equal(p.disagrees(), false);
});

test("one bad update is not enough; two in a row hold rounds", () => {
  assert.equal(GAP_LIMIT_BPS, 100);
  const p = new Phoenix(at100, quiet);
  p.update(102); // 200 bps apart
  assert.equal(p.disagrees(), false);
  p.update(102);
  assert.equal(p.disagrees(), true);
  assert.equal(p.view().holding, true);
});

test("prices agreeing again clears the hold", () => {
  const p = new Phoenix(at100, quiet);
  p.update(97);
  p.update(97);
  assert.equal(p.disagrees(), true);
  p.update(100.1);
  assert.equal(p.disagrees(), false);
});

test("no Phoenix price, or a stale one, never holds rounds", () => {
  const p = new Phoenix(at100, quiet);
  assert.equal(p.disagrees(), false);
  assert.equal(p.gapBps(), null);
  p.update(150);
  p.update(150);
  assert.equal(p.disagrees(), true);
  p.at = Date.now() - 6_000; // the stream went quiet
  assert.equal(p.disagrees(), false);
  assert.equal(p.view().mark, null);
});

test("no oracle price yet: no gap and no hold", () => {
  const p = new Phoenix(() => 0, quiet);
  p.update(100);
  p.update(100);
  assert.equal(p.gapBps(), null);
  assert.equal(p.disagrees(), false);
});
