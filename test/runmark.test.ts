import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  harnessFingerprint,
  inputsFingerprint,
  isComplete,
  markComplete,
  readMark,
  whyNot,
  MARK,
} from "../src/runmark.ts";

test("harnessFingerprint: null is base, content-addressed otherwise", () => {
  assert.equal(harnessFingerprint(null), "base");
  assert.equal(harnessFingerprint("/does/not/exist"), "absent");
  const dir = mkdtempSync(join(tmpdir(), "h2-runmark-"));
  try {
    writeFileSync(join(dir, "systemprompt.md"), "v1");
    const f1 = harnessFingerprint(dir);
    assert.match(f1, /^[0-9a-f]{16}$/);
    writeFileSync(join(dir, "systemprompt.md"), "v2");
    assert.notEqual(harnessFingerprint(dir), f1);
    writeFileSync(join(dir, "__pycache__", "x.pyc").replace("x.pyc", ""), "", { flag: "ax" });
  } catch {
    // best-effort pycache dir
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markComplete records completion; isComplete enforces version + harness + inputs", () => {
  const runDir = mkdtempSync(join(tmpdir(), "h2-run-"));
  const hDir = mkdtempSync(join(tmpdir(), "h2-h-"));
  try {
    markComplete(runDir, { runId: "r-1", harnessDir: hDir, inputs: "abc123" });
    const mark = readMark(runDir);
    assert.equal(mark?.runId, "r-1");
    assert.equal(mark?.version, 1);
    assert.equal(mark?.inputs, "abc123");
    assert.ok(isComplete(runDir, { harnessDir: hDir, inputs: "abc123" }));
    // different harness -> not reusable
    writeFileSync(join(hDir, "systemprompt.md"), "changed");
    assert.equal(isComplete(runDir, { harnessDir: hDir, inputs: "abc123" }), false);
    // different inputs -> not reusable
    writeFileSync(join(hDir, "systemprompt.md"), "v1");
    assert.equal(isComplete(runDir, { harnessDir: hDir, inputs: "other" }), false);
    // matchHarness off ignores the harness
    assert.equal(isComplete(runDir, { matchHarness: false }), true);
    // legacy marker without inputs is not invalidated by input identity
    const { writeFileSync: wf, rmSync: rm } = require_fs();
    rm(join(runDir, MARK));
    wf(join(runDir, MARK), JSON.stringify({ version: 1, runId: "r-1", at: 0, harness: harnessFingerprint(hDir) }));
    assert.equal(isComplete(runDir, { harnessDir: hDir, inputs: "abc123" }), true);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
    rmSync(hDir, { recursive: true, force: true });
  }
});

test("whyNot explains each failure mode", () => {
  const runDir = mkdtempSync(join(tmpdir(), "h2-run2-"));
  const hDir = mkdtempSync(join(tmpdir(), "h2-h2-"));
  try {
    assert.match(whyNot(runDir, { harnessDir: hDir }), /never finished/);
    markComplete(runDir, { runId: "r", harnessDir: hDir });
    assert.equal(whyNot(runDir, { harnessDir: hDir }), "reusable");
    writeFileSync(join(hDir, "systemprompt.md"), "changed");
    assert.match(whyNot(runDir, { harnessDir: hDir }), /different configuration/);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
    rmSync(hDir, { recursive: true, force: true });
  }
});

test("inputsFingerprint moves when the prompt or files change", () => {
  const files = mkdtempSync(join(tmpdir(), "h2-src-"));
  try {
    writeFileSync(join(files, "ledger.csv"), "amount\n10\n");
    const f1 = inputsFingerprint("do the task", files);
    assert.match(f1, /^[0-9a-f]{16}$/);
    assert.equal(inputsFingerprint("do the task", files), f1);
    assert.notEqual(inputsFingerprint("other task", files), f1);
    writeFileSync(join(files, "ledger.csv"), "amount\n20\n");
    assert.notEqual(inputsFingerprint("do the task", files), f1);
    assert.equal(inputsFingerprint("do the task", null), inputsFingerprint("do the task", null));
  } finally {
    rmSync(files, { recursive: true, force: true });
  }
});

// Tiny helper so the legacy-marker test can rewrite the file without top-level imports churn.
import { writeFileSync as wfSync, rmSync as rmSyncFs } from "node:fs";
function require_fs() {
  return { writeFileSync: wfSync, rmSync: rmSyncFs };
}
