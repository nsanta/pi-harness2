import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetError, Ledger, expectedRollouts, expectedSessions } from "../src/ledger.ts";

function fullLedger(mode: string, taskId: string, k: number): Ledger {
  const l = new Ledger(mode, taskId, k);
  for (let i = 1; i <= k; i++) l.rollout(`base${i}`);
  for (let i = 1; i <= k; i++) {
    l.rollout(`inv${i}`);
    l.rollout(`dom${i}`);
  }
  for (let i = 1; i <= k; i++) l.rollout(`c${i}`);
  for (let i = 1; i <= k; i++) {
    l.session(`inv${i}`, 0.01);
    l.session(`dom${i}`, 0.01);
    l.session(`c${i}`, 0.02);
  }
  return l;
}

test("budget identity: R=4k and P=3k with no duplicates passes", () => {
  assert.equal(expectedRollouts(2), 8);
  assert.equal(expectedSessions(2), 6);
  const l = fullLedger("agg", "t1", 2);
  assert.equal(l.R, 8);
  assert.equal(l.P, 6);
  l.assertIdentity(); // must not throw
  assert.equal(l.usd, 0.08);
  assert.equal(l.rolloutUsd, 0);
  assert.equal(l.sessionUsd, 0.08);
});

test("a dropped stage breaks the identity and names what is missing", () => {
  const l = fullLedger("seq", "t1", 1);
  l.entries.pop(); // drop the compose session
  assert.throws(() => l.assertIdentity(), (e: BudgetError) => e.message.includes("P=2 (want 3)"));
});

test("a duplicate label is flagged before the counts", () => {
  const l = fullLedger("agg", "t1", 1);
  l.entries.push({ kind: "rollout", label: "base1", usd: 0, cached: false, attempts: 1 });
  assert.throws(() => l.assertIdentity(), (e: BudgetError) => e.message.includes("DUPLICATE"));
});

test("toDict carries the audit the judge/report CLIs read", () => {
  const d = fullLedger("agg", "t1", 1).toDict();
  assert.equal(d.R, 4);
  assert.equal(d.expected_R, 4);
  assert.equal(d.P, 3);
  assert.equal(d.session_attempts, 3);
  assert.deepEqual(d.rollouts, ["base1", "inv1", "dom1", "c1"]);
  assert.deepEqual(d.sessions, ["inv1", "dom1", "c1"]);
});
