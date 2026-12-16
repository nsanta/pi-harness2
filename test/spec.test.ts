import assert from "node:assert/strict";
import { test } from "node:test";
import {
  benchPrompts,
  benchSpec,
  channelSpec,
  resolvePrompts,
  type BenchmarkAdapter,
} from "../src/spec.ts";

test("benchPrompts rejects measurement vocabulary in visible slots", () => {
  assert.throws(() => benchPrompts({ work: "grade the score" }), /must describe the WORK/);
  assert.throws(() => benchPrompts({ yardstick: "the evaluation rubric" }), /must describe the WORK/);
  assert.deepEqual(benchPrompts({ work: "reconcile a ledger" }).work, "reconcile a ledger");
});

test("benchSpec requires proposer and selector channels and a sane obsTrunc", () => {
  const channels = { proposer: channelSpec("m"), selector: channelSpec("m") };
  assert.throws(() => benchSpec({ runsRoot: "/r", channels: {} }), /channels must define/);
  assert.throws(
    () => benchSpec({ runsRoot: "/r", channels, obsTrunc: 100 }),
    /fabricates defects/,
  );
  const spec = benchSpec({ runsRoot: "/r", channels });
  assert.equal(spec.obsTrunc, 50_000);
});

test("resolvePrompts prefers the task-specific profile", () => {
  const custom = benchPrompts({ work: "task-specific work" });
  const adapter: BenchmarkAdapter = {
    spec: benchSpec({ runsRoot: "/r", channels: { proposer: channelSpec("m"), selector: channelSpec("m") } }),
    substrate: { name: "pi", surface: () => { throw new Error("unused"); } },
    tasks: () => ["t"],
    domainOf: () => "d",
    taskPrompt: () => "p",
    taskFiles: () => null,
    execute: async () => "/run",
    delivered: () => true,
    trajectory: () => "",
    deliverableText: () => "",
    deliverableFiles: () => ({}),
    baseHarness: () => "/base",
    promptsFor: () => custom,
  };
  assert.equal(resolvePrompts(adapter, "t"), custom);
  const { promptsFor: _drop, ...without } = adapter;
  assert.notEqual(resolvePrompts(without as BenchmarkAdapter, "t"), custom);
  assert.equal(resolvePrompts(without as BenchmarkAdapter, "t").work, "");
});
