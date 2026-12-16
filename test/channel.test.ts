import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { callChannel, callSession, parsePiJson, ProposerError, type CallSessionOptions } from "../src/channel.ts";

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

function sessionScript(dir: string, body: string): string {
  const path = join(dir, "session-pi.mjs");
  writeFileSync(path, `#!/usr/bin/env node\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

const sessionSpec = {
  kind: "pi" as const,
  model: "m",
  effort: "high",
  steps: 120,
  timeout: 10,
};

test("callSession caches replies, writes audit files, harvests workspace and keys by model", { skip: stubSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "h2-session-"));
  const auditDir = join(dir, "audit");
  const contextDir = join(dir, "context");
  mkdirSync(contextDir, { recursive: true });
  writeFileSync(join(contextDir, "note.txt"), "evidence");
  const script = sessionScript(
    dir,
    [
      'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'mkdirSync(join(process.cwd(), "out"), { recursive: true });',
      'writeFileSync(join(process.cwd(), "out", "edited.txt"), "edited");',
      'let seen = "";',
      'try { seen = readFileSync(join(process.cwd(), "context", "note.txt"), "utf8"); } catch {}',
      'writeFileSync(join(process.cwd(), "out", "context.txt"), seen.trim());',
      'process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "{\\"ok\\":true}" }], usage: { cost: { total: 0.002 } } } }) + "\\n");',
    ].join("\n"),
  );
  try {
    const opts: CallSessionOptions = {
      mission: "do the work",
      system: "you are a session",
      contextDir,
      label: "general-1",
      spec: sessionSpec,
      timeout: 10,
      maxAttempts: 1,
      harvest: "out",
      auditDir,
      piBin: script,
    };
    const first = await callSession(opts);
    assert.equal(first.ok, true);
    assert.equal(first.cached, false);
    assert.equal(first.attempts, 1);
    assert.equal(first.costUsd, 0.002);
    assert.ok(first.workspace);
    assert.equal(readFileSync(join(first.workspace, "edited.txt"), "utf8"), "edited");
    assert.equal(readFileSync(join(first.workspace, "context.txt"), "utf8"), "evidence");
    const files = readdirSync(auditDir);
    for (const suffix of [".mission.md", ".system.md", ".response.md", ".meta.json"]) {
      assert.ok(files.some((f) => f.endsWith(suffix)), `audit ${suffix}`);
    }

    const cached = await callSession(opts);
    assert.equal(cached.cached, true);
    assert.equal(cached.costUsd, 0);
    assert.ok(cached.workspace && existsSync(cached.workspace));

    // A different model is a different cache entry, not a stale hit.
    const otherModel = await callSession({ ...opts, spec: { ...sessionSpec, model: "m2" } });
    assert.equal(otherModel.cached, false);
    assert.equal(otherModel.costUsd, 0.002);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("callSession records a failed session in audit and raises ProposerError", { skip: stubSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "h2-session-fail-"));
  const auditDir = join(dir, "audit");
  const script = sessionScript(dir, "process.exit(3);\n");
  try {
    await assert.rejects(
      () =>
        callSession({
          mission: "m",
          label: "domain-1",
          spec: sessionSpec,
          timeout: 5,
          maxAttempts: 1,
          auditDir,
          piBin: script,
        }),
      (e: unknown) => e instanceof ProposerError && e.attempts === 1,
    );
    const files = readdirSync(auditDir);
    assert.ok(files.some((f) => f.endsWith(".meta.json")));
    const meta = files.find((f) => f.endsWith(".meta.json"))!;
    assert.equal(JSON.parse(readFileSync(join(auditDir, meta), "utf8")).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("callSession aborts a hanging session when its signal fires", { skip: stubSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "h2-session-abort-"));
  const script = sessionScript(dir, "setTimeout(() => {}, 60000);\n");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 100);
  try {
    const t0 = Date.now();
    await assert.rejects(
      () =>
        callSession({
          mission: "m",
          label: "lbl",
          spec: sessionSpec,
          timeout: 30,
          maxAttempts: 1,
          piBin: script,
          signal: ac.signal,
        }),
      ProposerError,
    );
    assert.ok(Date.now() - t0 < 8000);
  } finally {
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
});
