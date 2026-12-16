/** Headless probe execution: the verified pi argv contract, workspace staging, and the
 * JSONL event-stream → trajectory renderer.
 *
 * Two compatibility contracts live here, both verified against pi 1.3.0 and mirrored from
 * substrate/pi.py; do not improvise them:
 *  - argv: `pi --print --mode json --no-extensions --session-dir <ws>/sessions --session-id
 *    <id> --approve --model <m>` plus one `--append-system-prompt <file>` per staged
 *    always-on file, with the task prompt path ALWAYS last.
 *  - grammar: `[ACTION] name(<args>)`, `[OBSERVATION] <text>`, `[ERROR] <text>` on error,
 *    `[ASSISTANT] <text>`, clipped with the `…(+N chars — render truncation)` suffix.
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { providerKeys, scrubEnv } from "./config.ts";
import { blockText, isRecord, jsonEvents } from "./stream.ts";
import { killTree, readFileCapped } from "./process.ts";
import { normalizeRel, PI_SURFACE } from "./tree.ts";
import type { ProbeResult, SurfaceSpec, TrajectoryOptions, Tree } from "./types.ts";

export interface PiLaunchOptions {
  /** Staged probe workspace; doubles as the child's cwd and session storage root. */
  workspace: string;
  /** Task prompt file passed as the final argv element. */
  promptPath: string;
  /** pi session id for this probe. */
  runId: string;
  /** Model pattern handed to --model. */
  model: string;
  /** pi binary override; tests point this at the offline stub. */
  piBin?: string;
}

/** Pure argv builder for one headless probe. Always-on files are read from the staged
 * workspace and only existing ones become flags, so a half-staged file can never reach
 * the system prompt; the prompt path is appended last, unconditionally. */
export function piLaunchArgv(opts: PiLaunchOptions): string[] {
  const argv = [
    opts.piBin ?? "pi",
    "--print",
    "--mode",
    "json",
    "--no-extensions",
    "--session-dir",
    join(opts.workspace, "sessions"),
    "--session-id",
    opts.runId,
    "--approve",
    "--model",
    opts.model,
  ];
  for (const rel of PI_SURFACE.alwaysOn) {
    const p = join(opts.workspace, ...rel.split("/"));
    if (existsSync(p)) argv.push("--append-system-prompt", p);
  }
  argv.push(opts.promptPath);
  return argv;
}

/** Stage the candidate tree into a probe workspace: always-on files and scripts/ land
 * as-is, skills/<name>/* is relocated to <dest>/.agents/skills/<name>/* where pi discovers
 * skills, and .pi/extensions/*.ts lands as-is. Off-surface keys are ignored; "" entries
 * (the deletion marker) are never materialised. */
export function stageWorkspace(tree: Tree, surface: SurfaceSpec, dest: string): void {
  for (const [rel, content] of Object.entries(tree)) {
    if (content === "") continue;
    const safeRel = normalizeRel(rel);
    const target = safeRel.startsWith(`${surface.skillDir}/`)
      ? join(dest, ".agents", ...safeRel.split("/"))
      : join(dest, ...safeRel.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
}

export interface RunProbeOptions extends PiLaunchOptions {
  /** Wall budget in seconds; the child is SIGTERMed (then SIGKILLed) when it elapses. */
  wallSeconds?: number;
  /** Optional cancellation signal: aborts the probe with the same kill escalation. */
  signal?: AbortSignal;
  /** Optional argv prefix sandboxing the child (H2_PROBE_SANDBOX); `{workspace}` tokens
   * are replaced with the staged workspace path. */
  sandbox?: string[];
  /** Explicit opt-out of the sandbox requirement (H2_ALLOW_UNSANDBOXED_PROBES=1). */
  allowUnsandboxed?: boolean;
}

/** Prepend the sandbox argv prefix to a probe command, substituting `{workspace}`. */
export function sandboxArgv(sandbox: readonly string[] | undefined, workspace: string, argv: string[]): string[] {
  if (!sandbox || sandbox.length === 0) return argv;
  return [
    ...sandbox.map((token) => token.replaceAll("{workspace}", workspace)),
    ...argv,
  ];
}

/** Run one headless probe with cwd=workspace, streaming the child's stdout into
 * <runDir>/stream.jsonl and stderr into <runDir>/stderr.log. pi has no timeout flag, so
 * the wall is enforced here; a killed run resolves with exitCode null and never rejects. */
export function runProbe(opts: RunProbeOptions): Promise<ProbeResult> {
  if ((!opts.sandbox || opts.sandbox.length === 0) && !opts.allowUnsandboxed) {
    return Promise.reject(
      new Error(
        "probe refused: no sandbox configured; set H2_PROBE_SANDBOX to a sandbox argv " +
          "prefix (use {workspace} for the workspace path) or " +
          "H2_ALLOW_UNSANDBOXED_PROBES=1 to explicitly run probes unsandboxed",
      ),
    );
  }
  const wallSeconds = opts.wallSeconds ?? 600;
  const runDir = join(opts.workspace, "runs", opts.runId);
  const streamPath = join(runDir, "stream.jsonl");
  mkdirSync(runDir, { recursive: true });
  const argv = sandboxArgv(opts.sandbox, opts.workspace, piLaunchArgv(opts));
  const [bin = "pi", ...args] = argv;
  return new Promise((resolve) => {
    const out = openSync(streamPath, "w");
    const err = openSync(join(runDir, "stderr.log"), "w");
    // Allowlisted env: a probe executes model-authored scripts/skills, so it must not
    // inherit arbitrary host secrets. Provider credentials for its model are kept.
    const env = scrubEnv(undefined, { keep: providerKeys(opts.model) });
    const child = spawn(bin, args, {
      cwd: opts.workspace,
      env,
      stdio: ["ignore", out, err],
      detached: process.platform !== "win32",
    });
    let settled = false;
    const wall = setTimeout(() => killTree(child), wallSeconds * 1000);
    const onAbort = (): void => killTree(child);
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(wall);
      opts.signal?.removeEventListener("abort", onAbort);
      closeSync(out);
      closeSync(err);
      resolve({ runDir, streamPath, exitCode });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

const TRUNC_FMT = "…(+{n} chars — render truncation)";

/** The grammar's clip: NUL-stripped text cut to n characters with a suffix naming the
 * drop; n <= 0 disables clipping. Exported for reuse across renderers. */
export function clip(text: string, n: number): string {
  // eslint-disable-next-line no-control-regex -- intentional NUL strip (grammar clip contract)
  const s = (text ?? "").replace(/\x00/g, "");
  if (n <= 0 || s.length <= n) return s;
  return s.slice(0, n) + TRUNC_FMT.replace("{n}", String(s.length - n));
}

/** The observation text of a tool_execution_end result, defensive across pi versions:
 * a string result passes through, a dict renders its text blocks or, failing that, its
 * JSON, and anything else is stringified. */
function resultText(result: unknown): string {
  if (result === null || result === undefined) return "";
  if (typeof result === "string") return result;
  if (isRecord(result)) return blockText(result["content"]) || JSON.stringify(result);
  return String(result);
}

/** Render pi's `--mode json` JSONL event stream into the shared grammar. The session
 * header carries no grammar line. Parsing is defensive because the event schema can vary
 * across pi versions; input with no parseable events renders as a single fallback line. */
/** Upper bound on the bytes read from a probe's JSONL stream: a runaway tool output can
 * produce a huge file, and the renderer only needs a bounded window anyway. */
const STREAM_READ_CAP_BYTES = 64 * 1024 * 1024;

export function renderTrajectory(streamPath: string, opts: TrajectoryOptions): string {
  const raw = readFileCapped(streamPath, STREAM_READ_CAP_BYTES);
  if (raw === null) return `(failed to read trajectory: unable to read ${streamPath})`;
  const lines: string[] = [];
  for (const ev of jsonEvents(raw)) {
    const etype = ev["type"];
    if (etype === "tool_execution_start") {
      const name = typeof ev["toolName"] === "string" ? ev["toolName"] : "tool";
      const args =
        ev["args"] === undefined || ev["args"] === null ? "" : JSON.stringify(ev["args"]);
      lines.push(`[ACTION] ${name}(${clip(args, opts.argsTrunc)})`);
    } else if (etype === "tool_execution_end") {
      const text = resultText(ev["result"]);
      lines.push(`${ev["isError"] ? "[ERROR]" : "[OBSERVATION]"} ${clip(text, opts.obsTrunc)}`);
    } else if (etype === "message_end") {
      const msg = isRecord(ev["message"]) ? ev["message"] : {};
      if (msg["role"] === "assistant") {
        const txt = blockText(msg["content"]);
        if (txt.trim()) lines.push(`[ASSISTANT] ${clip(txt, opts.obsTrunc)}`);
      }
    }
  }
  let rendered = lines.join("\n").trim();
  if (!rendered) return "(no parseable events in trajectory)";
  if (rendered.length > opts.maxChars) {
    rendered =
      rendered.slice(0, opts.maxChars) +
      "\n" +
      TRUNC_FMT.replace("{n}", String(rendered.length - opts.maxChars));
  }
  return rendered;
}
