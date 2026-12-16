import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { callChannel, parsePiJson } from "../src/channel.ts";

const STUB = fileURLToPath(new URL("./fixtures/stub-pi.mjs", import.meta.url));

// The stub is executed through its shebang, so Windows cannot spawn it directly. The cases
// that need it are skipped there instead of left failing; everything else still runs.
const stubSkip =
  process.platform === "win32" ? "the offline stub is a POSIX shebang script" : false;

test("callChannel parses the stub assistant JSON and reports cost", { skip: stubSkip }, async () => {
  const reply = await callChannel({
    mission: "return the edits json",
    system: "you are a proposer",
    model: "m",
    wallSeconds: 10,
    piBin: STUB,
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.text, '{"edits": []}');
  assert.equal(reply.attempts, 1);
  assert.ok(reply.costUsd > 0);
  assert.equal(reply.costUsd, 0.0003);
  assert.ok(reply.raw.includes('"type":"tool_execution_start"'));
});

test("callChannel retries once on a failing channel and reports attempts", { skip: stubSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "h2-failbin-"));
  const failBin = join(dir, "fail-pi.mjs");
  writeFileSync(failBin, "#!/usr/bin/env node\nprocess.exit(3);\n");
  chmodSync(failBin, 0o755);
  try {
    const reply = await callChannel({
      mission: "m",
      system: "s",
      model: "m",
      wallSeconds: 10,
      piBin: failBin,
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.attempts, 2);
    assert.equal(reply.text, "");
    assert.equal(reply.raw, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parsePiJson extracts fenced, prose-wrapped and nested JSON, rejects garbage", () => {
  assert.equal(parsePiJson('```json\n{"a": 1}\n```'), '{"a": 1}');
  assert.equal(parsePiJson('Sure \u2014 here it is: {"a": 1} hope that helps'), '{"a": 1}');
  assert.equal(parsePiJson('{"a": {"b": [1, 2]}}'), '{"a": {"b": [1, 2]}}');
  assert.equal(parsePiJson("no structured answer here"), null);
  assert.equal(parsePiJson('{"a": 1'), null);
});

test("callChannel aborts a hanging child when the signal fires", { skip: stubSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "h2-hangbin-"));
  const hangBin = join(dir, "hang-pi.mjs");
  writeFileSync(hangBin, "#!/usr/bin/env node\nsetTimeout(() => {}, 60000);\n");
  chmodSync(hangBin, 0o755);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 100);
  try {
    const t0 = Date.now();
    const reply = await callChannel({
      mission: "m",
      system: "s",
      model: "m",
      wallSeconds: 30,
      piBin: hangBin,
      signal: ac.signal,
    });
    clearTimeout(timer);
    assert.equal(reply.ok, false);
    assert.ok(Date.now() - t0 < 8000, "abort kills the child instead of waiting the wall");
  } finally {
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
});
