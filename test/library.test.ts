import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type CallChannelOptions } from "../src/channel.ts";
import { emitLesson, Library, reflect, slugify } from "../src/library.ts";
import { fingerprint } from "../src/tree.ts";
import type { ChannelReply, Tree } from "../src/types.ts";

test("emitLesson wraps the body in stable frontmatter; pass adds the run verifier", () => {
  const now = new Date("2025-06-01T10:00:00.000Z");
  const out = emitLesson({
    taskSlug: "task-one",
    runId: "r-20251020-cafe",
    verdict: "pass",
    body: "# lesson\n",
    now,
  });
  assert.equal(
    out,
    "---\n" +
      "type: doc\n" +
      "resource: harness2-lessons-task-one\n" +
      "status: stable\n" +
      "generated:\n" +
      '  by: "h2:run/r-20251020-cafe"\n' +
      "  at: 2025-06-01T10:00:00.000Z\n" +
      "verified:\n" +
      '  - by: "h2:run/r-20251020-cafe"\n' +
      "    at: 2025-06-01T10:00:00.000Z\n" +
      "---\n" +
      "# lesson\n",
  );
});

test("emitLesson: partial and fail emit no verifier; stale_after only when provided", () => {
  const now = new Date("2025-06-01T10:00:00.000Z");
  for (const verdict of ["partial", "fail"] as const) {
    const out = emitLesson({ taskSlug: "t", runId: "r-x", verdict, body: "b", now });
    assert.ok(!out.includes("verified:"), `${verdict} verifies nothing`);
    assert.ok(!out.includes("- by:"), `${verdict} has no verifier events`);
    assert.ok(!out.includes("stale_after:"));
  }
  const stale = emitLesson({
    taskSlug: "t",
    runId: "r-x",
    verdict: "pass",
    body: "b",
    staleAfter: "2025-07-01T00:00:00.000Z",
    now,
  });
  assert.ok(stale.includes("stale_after: 2025-07-01T00:00:00.000Z"));
  // Key order stays stable: the verifier block precedes stale_after.
  assert.ok(stale.indexOf("verified:") < stale.indexOf("stale_after:"));
});

test("emitLesson normalizes the body and derives the resource from the task slug", () => {
  const now = new Date("2025-06-01T10:00:00.000Z");
  const out = emitLesson({
    taskSlug: "my-task",
    runId: "r-x",
    verdict: "fail",
    body: "\n\na lesson\n\n\n\nanother\n\n\n",
    now,
  });
  // Blank runs collapse and the body ends on exactly one newline.
  assert.ok(out.endsWith("a lesson\n\nanother\n"));
  assert.ok(out.includes("resource: harness2-lessons-my-task"));
  // Without a pinned instant, generated.at is a live ISO instant (nested by/at form).
  const live = emitLesson({ taskSlug: "t", runId: "r-x", verdict: "partial", body: "b" });
  assert.match(live, /^---\ntype: doc\n/);
  assert.match(live, /  at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n/);
});

const ALWAYS_ON_EMPTY: Tree = {
  "guardrails.md": "",
  "LongTermMEMORY.md": "",
  "tool_descriptions/tool_guidance.md": "",
};

const TREE_A: Tree = { "systemprompt.md": "a\n" };
const TREE_B: Tree = { "systemprompt.md": "b\n", "guardrails.md": "- rule\n" };

/** A fresh library under a temp stateDir, cleaned up by the caller. */
function tmpLib(): { lib: Library; root: string } {
  const root = mkdtempSync(join(tmpdir(), "h2-lib-"));
  return { lib: new Library(root), root };
}

function withCleanup(root: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .finally(() => rmSync(root, { recursive: true, force: true }));
}

test("add roundtrips tree, lessons and entries; the fingerprint ties the exact bytes", () => {
  const { lib, root } = tmpLib();
  return withCleanup(root, () => {
    lib.add({ taskSlug: "Task One", tree: TREE_A, lessons: "# lesson", summary: "first" });
    // write_tree materialises every always-on file, so the read-back tree is fuller than
    // the stored one (empty always-on files are part of a valid tree).
    assert.deepEqual(lib.treeOf("task-one"), { ...ALWAYS_ON_EMPTY, ...TREE_A });
    assert.equal(lib.lessonsOf("task-one"), "# lesson");
    const entries = lib.entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.taskSlug, "task-one");
    assert.equal(entries[0]!.summary, "first");
    assert.equal(entries[0]!.fingerprint, fingerprint(TREE_A));
    assert.match(entries[0]!.created, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(lib.treeOf("missing"), null);
    assert.equal(lib.lessonsOf("missing"), null);
    assert.equal(lib.entries().length, 1); // "missing" lookups created nothing
  });
});

test("slugify is filesystem-safe and never empty", () => {
  assert.equal(slugify("Reconcile the Ledger/2024 Q1"), "reconcile-the-ledger-2024-q1");
  assert.equal(slugify("  ..//..  "), "task");
  assert.equal(slugify(""), "task");
});

test("retain keeps only the listed slugs; forget removes exactly the listed ones", () => {
  const { lib, root } = tmpLib();
  return withCleanup(root, () => {
    for (const s of ["alpha", "beta", "gamma"]) {
      lib.add({ taskSlug: s, tree: TREE_A, lessons: "l", summary: s });
    }
    assert.deepEqual(lib.retain(["alpha", "gamma"]), ["alpha", "gamma"]);
    assert.deepEqual(
      lib.entries().map((e) => e.taskSlug),
      ["alpha", "gamma"],
    );
    assert.ok(!existsSync(join(lib.dir, "beta")));
    assert.deepEqual(lib.forget(["alpha"]), ["gamma"]);
    assert.ok(!existsSync(join(lib.dir, "alpha")));
    assert.deepEqual(lib.forget(["nope"]), ["gamma"]); // unknown slugs are ignored
  });
});

test("rebuildIndex writes one '- slug: summary' line per entry, slug-sorted", () => {
  const { lib, root } = tmpLib();
  return withCleanup(root, () => {
    lib.add({ taskSlug: "zulu", tree: TREE_A, lessons: "l", summary: "last words" });
    lib.add({ taskSlug: "alpha", tree: TREE_A, lessons: "l", summary: "first words" });
    const text = lib.rebuildIndex();
    assert.deepEqual(
      text.split("\n").filter((l) => l.startsWith("- ")),
      ["- alpha: first words", "- zulu: last words"],
    );
    assert.equal(readFileSync(join(lib.dir, "index.md"), "utf8"), text);
  });
});

test("add overwrites an existing slug atomically and leaves exactly one entry", () => {
  const { lib, root } = tmpLib();
  return withCleanup(root, () => {
    lib.add({ taskSlug: "dup", tree: TREE_A, lessons: "old", summary: "old" });
    lib.add({ taskSlug: "dup", tree: TREE_B, lessons: "new", summary: "new" });
    assert.deepEqual(lib.treeOf("dup"), { ...ALWAYS_ON_EMPTY, ...TREE_B });
    assert.equal(lib.lessonsOf("dup"), "new");
    const entries = lib.entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.fingerprint, fingerprint(TREE_B));
    assert.equal(entries[0]!.summary, "new");
    // No staging or retired residue is left behind.
    const residue = readdirSync(lib.dir).filter((n) => n.startsWith("."));
    assert.deepEqual(residue, []);
    assert.ok(existsSync(join(lib.dir, "dup", "entry.json")));
  });
});

test("reflect returns lessons; any failure returns empty, never throws", async () => {
  const good: ChannelReply = {
    ok: true,
    text: JSON.stringify({ lessons: "# shared lesson" }),
    costUsd: 0.01,
    raw: "",
    attempts: 1,
  };
  const calls: CallChannelOptions[] = [];
  const costs: number[] = [];
  const lessons = await reflect({
    task: "t",
    trajectory: "traj",
    tree: TREE_A,
    model: "m",
    wallSeconds: 5,
    channel: async (opts: CallChannelOptions): Promise<ChannelReply> => {
      calls.push(opts);
      return good;
    },
    onCost: (c) => costs.push(c),
  });
  assert.equal(lessons, "# shared lesson");
  assert.deepEqual(costs, [0.01]);
  assert.ok(calls[0]!.system.includes("VERBATIM"));
  assert.ok(calls[0]!.mission.includes("# THE FINAL HARNESS"));

  const bad: ChannelReply = { ok: true, text: "garbage", costUsd: 0.01, raw: "", attempts: 1 };
  const badCall = async (): Promise<ChannelReply> => bad;
  const badInput = {
    task: "t",
    trajectory: "traj",
    tree: TREE_A,
    model: "m",
    wallSeconds: 5,
    channel: badCall,
  };
  assert.equal(await reflect(badInput), "");
  const throwing = async (): Promise<ChannelReply> => {
    throw new Error("channel down");
  };
  const thrownCall = {
    task: "t",
    trajectory: "traj",
    tree: TREE_A,
    model: "m",
    wallSeconds: 5,
    channel: throwing,
  };
  assert.equal(await reflect(thrownCall), "");
});
