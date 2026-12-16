import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runHarness } from "../src/extension.ts";

const enabled = process.env.H2_SMOKE === "1";
const pi = spawnSync("pi", ["--version"], { encoding: "utf8" });
const skip = !enabled
  ? "set H2_SMOKE=1 to run the real-pi smoke test (costs model calls)"
  : pi.status !== 0
    ? "pi binary is not runnable on PATH"
    : false;

/** Opt-in end-to-end smoke: a real headless pi run through propose → probe → compose.
 * Costs real model calls and needs a configured provider; never runs in CI by default. */
test("smoke: a real pi run produces report, stages and final tree", { skip, timeout: 15 * 60 * 1000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "h2-smoke-"));
  const saved = process.env.H2_ALLOW_UNSANDBOXED_PROBES;
  process.env.H2_ALLOW_UNSANDBOXED_PROBES = "1";
  try {
    const harness = join(stateDir, "harness");
    mkdirSync(harness, { recursive: true });
    writeFileSync(join(harness, "systemprompt.md"), "You are a careful assistant.\n");
    for (const [rel, body] of [
      ["guardrails.md", "- Verify before claiming done.\n"],
      ["LongTermMEMORY.md", ""],
      ["tool_descriptions/tool_guidance.md", ""],
    ] as const) {
      const p = join(harness, rel);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, body);
    }
    const outcome = await runHarness(
      { task: "Reply with the single word OK.", k: 1, mode: "sequential", stateDir },
      {},
    );
    assert.ok(existsSync(outcome.reportPath));
    assert.ok(readFileSync(outcome.reportPath, "utf8").includes(outcome.runId));
    assert.ok(existsSync(join(stateDir, "runs")));
  } finally {
    if (saved === undefined) delete process.env.H2_ALLOW_UNSANDBOXED_PROBES;
    else process.env.H2_ALLOW_UNSANDBOXED_PROBES = saved;
    rmSync(stateDir, { recursive: true, force: true });
  }
});
