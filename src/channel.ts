/** Improver sessions on one channel (port of core/proposer.py onto the pi substrate).
 *
 * A session is a headless `pi --print` process with FILE ACCESS in an isolated context
 * workspace: the evidence tree is copied to <tmp>/context, the process reads it with its
 * normal tools, and an edited tree comes back via `harvest` (a subpath copied out before
 * the directory is destroyed). This is the core-method evidence contract — the mission is
 * a short pointer, evidence is served as files, nothing is truncated to fit a prompt.
 *
 * Carries the Proposer contract: a wall timeout per attempt, retry with backoff, secret
 * scrubbing, cost accounting, JSON repair over the `--mode json` stream, a content-
 * addressed reply cache, and an audit trail (mission/system/response/meta + workspace).
 * The one-shot inline call (`callChannel`) remains for the judge, whose inputs are text. */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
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
import { scrubEnv, providerKeys, TRANSPORT_ATTEMPTS } from "./config.ts";
import { killTree } from "./process.ts";
import { blockText, isRecord } from "./runner.ts";
import type { ChannelSpec } from "./spec.ts";
import type { ChannelReply } from "./types.ts";

/** The default wall for channel sessions when the spec carries none. */
const DEFAULT_WALL = 3600;

export interface Reply {
  label: string;
  text: string;
  ok: boolean;
  costUsd: number;
  wallS: number;
  attempts: number;
  cached: boolean;
  channel: string;
  error: string;
  /** Audit response file, when an audit dir is set. */
  audit?: string;
  /** Harvested workspace (e.g. the edited context/harness), when harvest was requested. */
  workspace?: string;
}

export class ProposerError extends Error {
  attempts: number;
  costUsd: number;

  constructor(message: string, attempts: number, costUsd: number) {
    super(message);
    this.name = "ProposerError";
    this.attempts = attempts;
    this.costUsd = costUsd;
  }
}

/** Content-address one call: label, mission, system, and the evidence — including the
 * resolved context path, so the two modes can hold byte-identical k=1 evidence and stay
 * independent draws (core/proposer.py _call_fingerprint). */
function callFingerprint(
  label: string,
  mission: string,
  system: string,
  contextDir: string | null,
  model: string,
): string {
  const h = createHash("sha256");
  for (const value of [label, mission, system, model]) {
    h.update(Buffer.from(value, "utf8"));
    h.update("\0");
  }
  if (contextDir) {
    const root = contextDir;
    h.update(Buffer.from(root, "utf8"));
    h.update("\0");
    walkFiles(root, (rel, bytes) => {
      h.update(Buffer.from(rel, "utf8"));
      h.update("\0");
      h.update(bytes);
      h.update("\0");
    });
  }
  return h.digest("hex").slice(0, 16);
}

function walkFiles(dir: string, visit: (rel: string, bytes: Buffer) => void, prefix = ""): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === "__pycache__") continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const child = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(child, visit, rel);
    else if (entry.isFile()) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(child);
      } catch {
        bytes = Buffer.from("<unreadable>");
      }
      visit(rel, bytes);
    }
  }
}

export interface AuditPaths {
  mission: string;
  system: string;
  response: string;
  meta: string;
  workspace: string;
}

function safeLabel(label: string, cacheKey: string): string {
  const safe = label.replace(/[^A-Za-z0-9_.-]+/g, "_");
  return cacheKey ? `${safe}.${cacheKey}` : safe;
}

function auditPaths(auditDir: string, label: string, cacheKey: string): AuditPaths {
  const base = safeLabel(label, cacheKey);
  mkdirSync(auditDir, { recursive: true });
  return {
    mission: join(auditDir, `${base}.mission.md`),
    system: join(auditDir, `${base}.system.md`),
    response: join(auditDir, `${base}.response.md`),
    meta: join(auditDir, `${base}.meta.json`),
    workspace: join(auditDir, `${base}.workspace`),
  };
}

function dropWorkspace(paths: AuditPaths | null): void {
  if (paths) rmSync(paths.workspace, { recursive: true, force: true });
}

/** Hard cap on captured stdout: a runaway child cannot exhaust parent memory. */
const STDOUT_CAP_BYTES = 8 * 1024 * 1024;

/** One spawn of `pi --print` in a workspace: resolves {code, stdout} on close. A wall
 * timeout kills the child group (SIGTERM then SIGKILL) so a hung session degrades into a
 * retryable failure instead of hanging forever. */
function runOnce(
  argv: string[],
  wallMs: number,
  cwd: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const [bin = "pi", ...args] = argv;
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let settled = false;
    const wall = setTimeout(() => killTree(child), wallMs);
    const onAbort = (): void => killTree(child);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(wall);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length >= STDOUT_CAP_BYTES) return;
      stdout += chunk.toString("utf8");
      if (stdout.length > STDOUT_CAP_BYTES) stdout = stdout.slice(0, STDOUT_CAP_BYTES);
    });
    // Drain stderr so a noisy child cannot block on a full pipe.
    child.stderr?.on("data", () => {});
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

/** usage.cost.total from one usage record, or 0 when the shape is not what the docs
 * promise. (Shared parser semantics with callChannel's costUsdOf.) */
export function usageCost(usage: unknown): number {
  if (!isRecord(usage) || !isRecord(usage["cost"])) return 0;
  const t = usage["cost"]["total"];
  return typeof t === "number" ? t : 0;
}

export function costUsdOf(stdout: string): number {
  let total = 0;
  for (const line of stdout.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(s);
    } catch {
      continue;
    }
    if (!isRecord(ev)) continue;
    const msgUsage = isRecord(ev["message"]) ? ev["message"]["usage"] : undefined;
    total += usageCost(ev["usage"]) + usageCost(msgUsage);
  }
  return total;
}

/** The model's one JSON object from a `pi --mode json` capture (channel.ts's parser,
 * replicated here so the session layer is self-contained). */
export function parsePiJson(stdout: string): string | null {
  const texts: string[] = [];
  for (const line of (stdout ?? "").split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(s);
    } catch {
      continue;
    }
    if (!isRecord(ev) || ev["type"] !== "message_end") continue;
    const msg = isRecord(ev["message"]) ? ev["message"] : {};
    if (msg["role"] !== "assistant") continue;
    const txt = blockText(msg["content"]);
    if (txt.trim()) texts.push(txt);
  }
  const source = texts.length > 0 ? texts.join("\n") : (stdout ?? "");
  for (let i = source.indexOf("{"); i !== -1; i = source.indexOf("{", i + 1)) {
    const end = balancedEnd(source, i);
    if (end === -1) continue;
    const candidate = source.slice(i, end + 1);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function balancedEnd(s: string, open: number): number {
  let depth = 0;
  let inString = false;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface CallSessionOptions {
  mission: string;
  system?: string;
  /** Evidence tree copied to <tmp>/context for the session. */
  contextDir?: string | null;
  label: string;
  spec: ChannelSpec;
  /** Wall budget per attempt override (seconds); default spec.timeout. */
  timeout?: number;
  /** Transport attempts override; default TRANSPORT_ATTEMPTS. */
  maxAttempts?: number;
  /** Subpath of the session workspace to copy out before it is destroyed. */
  harvest?: string | null;
  /** Audit + cache root; no cache and no audit when null. */
  auditDir?: string | null;
  /** pi binary override; tests point this at the offline stub. */
  piBin?: string;
  /** Optional cancellation signal: aborts the child session. */
  signal?: AbortSignal;
}

/** One session (Proposer.call): cached when the audit dir holds the same fingerprint,
 * retried with backoff on empty/error/timeout replies, harvested on success. Raises
 * ProposerError if no usable reply after `maxAttempts`. */
export async function callSession(opts: CallSessionOptions): Promise<Reply> {
  const { spec } = opts;
  if (!spec.model.trim()) {
    throw new Error("Set channelModel before starting model sessions");
  }
  const contextDir = opts.contextDir ?? null;
  const cacheKey = callFingerprint(
    opts.label,
    opts.mission,
    opts.system ?? "",
    contextDir,
    spec.model,
  );
  const paths = opts.auditDir ? auditPaths(opts.auditDir, opts.label, cacheKey) : null;

  // Cache: a stored response (plus its harvested workspace, when one is required) serves
  // the call at zero cost.
  if (paths && existsSync(paths.response)) {
    const requireWorkspace = Boolean(opts.harvest);
    if (!requireWorkspace || existsSync(paths.workspace)) {
      const txt = readFileSync(paths.response, "utf8");
      if (txt.trim()) {
        return {
          label: opts.label,
          text: txt,
          ok: true,
          costUsd: 0,
          wallS: 0,
          attempts: 1,
          cached: true,
          channel: spec.kind,
          error: "",
          audit: paths.response,
          workspace: requireWorkspace && existsSync(paths.workspace) ? paths.workspace : undefined,
        };
      }
    }
  }

  const wall = Math.trunc(opts.timeout ?? spec.timeout ?? DEFAULT_WALL);
  const tries = Math.max(1, Math.trunc(opts.maxAttempts ?? TRANSPORT_ATTEMPTS));
  const env = scrubEnv(undefined, { keep: providerKeys(spec.model) });
  let last = "";
  let spentUsd = 0;
  const t0 = Date.now();
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (attempt > 1) await sleep(10_000 * (attempt - 1));
    const tmp = mkdtempSync(join(tmpdir(), "harness2-prop-"));
    try {
      if (contextDir && existsSync(contextDir)) {
        cpSync(contextDir, join(tmp, "context"), { recursive: true });
      }
      const argv = [
        opts.piBin ?? "pi",
        "--print",
        "--mode",
        "json",
        "--no-extensions",
        "--approve",
        "--model",
        spec.model,
        ...(opts.system ? ["--system-prompt", opts.system] : []),
        opts.mission,
      ];
      const { code, stdout } = await runOnce(argv, wall * 1000, tmp, env, opts.signal);
      spentUsd += costUsdOf(stdout);
      const text = code === 0 ? (parsePiJson(stdout) ?? "") : "";
      if (!text.trim()) {
        // Never persist raw child stdout in error details: it can echo task content or
        // secrets back into the ledger/report. Report only the exit status.
        last = code === 0 ? "empty reply" : `rc=${code}`;
        continue;
      }
      const reply: Reply = {
        label: opts.label,
        text,
        ok: true,
        costUsd: round6(spentUsd),
        wallS: Math.round((Date.now() - t0) / 100) / 10,
        attempts: attempt,
        cached: false,
        channel: spec.kind,
        error: "",
      };
      if (opts.harvest) {
        reply.workspace = harvestDir(tmp, opts.harvest, paths);
        if (reply.workspace === undefined) {
          dropWorkspace(paths);
        }
      }
      writeAudit(reply, paths, opts.mission, opts.system ?? "");
      return reply;
    } catch (e) {
      last = `${(e as Error).name}: ${(e as Error).message}`;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  const failed: Reply = {
    label: opts.label,
    text: "",
    ok: false,
    wallS: Math.round((Date.now() - t0) / 100) / 10,
    attempts: tries,
    channel: spec.kind,
    error: last,
    costUsd: round6(spentUsd),
  };
  writeAudit(failed, paths, opts.mission, opts.system ?? "");
  throw new ProposerError(
    `[${opts.label}] ${spec.kind}/${spec.model}: ${last}`,
    tries,
    round6(spentUsd),
  );
}

/** Copy <tmp>/<harvest> somewhere durable before the session directory is removed. */
function harvestDir(tmp: string, sub: string, paths: AuditPaths | null): string | undefined {
  const src = join(tmp, sub);
  if (!existsSync(src)) return undefined;
  const dest = paths
    ? paths.workspace
    : join(mkdtempSync(join(tmpdir(), "harness2-harvest-")), "workspace");
  rmSync(dest, { recursive: true, force: true });
  cpSync(src, dest, { recursive: true });
  return dest;
}

function writeAudit(r: Reply, paths: AuditPaths | null, mission: string, system: string): void {
  if (!paths) return;
  writeFileSync(paths.mission, mission, "utf8");
  if (system) writeFileSync(paths.system, system, "utf8");
  writeFileSync(paths.response, r.text, "utf8");
  writeFileSync(
    paths.meta,
    `${JSON.stringify(
      {
        label: r.label,
        ok: r.ok,
        channel: r.channel,
        attempts: r.attempts,
        wall_s: r.wallS,
        cost_usd: r.costUsd,
        error: r.error,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  r.audit = paths.response;
}

/** One-shot inline channel call (the judge's surface): no workspace, no cache. Retries
 * exactly once on nonzero exit, wall timeout, or an unparseable reply — 2 attempts total,
 * and `attempts` reports the truth. */
export async function callChannel(opts: {
  mission: string;
  system: string;
  model: string;
  wallSeconds: number;
  cwd?: string;
  piBin?: string;
  signal?: AbortSignal;
}): Promise<ChannelReply> {
  const argv = [
    opts.piBin ?? "pi",
    "--print",
    "--mode",
    "json",
    "--no-extensions",
    "--approve",
    "--model",
    opts.model,
    "--system-prompt",
    opts.system,
    opts.mission,
  ];
  let spent = 0;
  let lastRaw = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const { code, stdout } = await runOnce(
      argv,
      opts.wallSeconds * 1000,
      opts.cwd ?? tmpdir(),
      scrubEnv(undefined, { keep: providerKeys(opts.model) }),
      opts.signal,
    );
    lastRaw = stdout;
    spent += costUsdOf(stdout);
    if (code !== 0) continue;
    const text = parsePiJson(stdout);
    if (text === null) continue;
    return { ok: true, text, costUsd: round6(spent), raw: stdout, attempts: attempt };
  }
  return { ok: false, text: "", costUsd: round6(spent), raw: lastRaw, attempts: 2 };
}
