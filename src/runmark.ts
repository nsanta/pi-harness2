/** Trial identity (port of core/runmark.py): was this rollout finished, and by this
 * configuration? Completion is recorded explicitly by the code that observed the run
 * return; presence of output is not enough. The marker fingerprints the harness that
 * produced the rollout and optionally the task inputs, so a rollout from a different
 * configuration — or one answering a task that has since changed — is never reused. */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MARK = ".adapt_complete";
export const VERSION = 1;

function ignored(name: string): boolean {
  return name === "__pycache__" || name.endsWith(".pyc") || name === ".DS_Store";
}

function ignoredPart(parts: string[]): boolean {
  return parts.some(ignored);
}

/** A stable digest of the harness tree that produced a rollout; null means a base rollout
 * on the inherited harness and digests to the shared value "base". */
export function harnessFingerprint(harnessDir: string | null): string {
  if (harnessDir === null) return "base";
  if (!statSync(harnessDir, { throwIfNoEntry: false })?.isDirectory()) return "absent";
  const h = createHash("sha1");
  walk(harnessDir, (rel, bytes) => {
    h.update(rel);
    h.update("\0");
    h.update(bytes);
    h.update("\0");
  });
  return h.digest("hex").slice(0, 16);
}

function walk(
  dir: string,
  visit: (rel: string, bytes: Buffer) => void,
): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (ignored(entry.name)) continue;
    const child = join(dir, entry.name);
    if (entry.isDirectory()) walk(child, visit);
    else if (entry.isFile()) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(child);
      } catch {
        bytes = Buffer.from("<unreadable>");
      }
      visit(entry.name, bytes);
    }
  }
}

/** A stable digest of what the agent was asked and what it was given: the model-visible
 * task prompt plus the source material, walked in sorted order and hashed by relative
 * path plus bytes. Adapters strip answer keys from the prompt before it reaches here. */
export function inputsFingerprint(taskPrompt: string, filesDir: string | null): string {
  const h = createHash("sha1");
  h.update("prompt\0");
  h.update(String(taskPrompt));
  h.update("\0");
  if (filesDir !== null && statSync(filesDir, { throwIfNoEntry: false })?.isDirectory()) {
    walkRel(filesDir, (rel, bytes) => {
      h.update(rel);
      h.update("\0");
      h.update(bytes);
      h.update("\0");
    });
  }
  return h.digest("hex").slice(0, 16);
}

function walkRel(dir: string, visit: (rel: string, bytes: Buffer) => void, prefix = ""): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (ignored(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const child = join(dir, entry.name);
    if (entry.isDirectory()) walkRel(child, visit, rel);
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

export interface AdaptMark {
  version: number;
  runId: string;
  at: number;
  harness: string;
  inputs?: string;
  [extra: string]: unknown;
}

/** Record that runId finished. Call only after the runner returned normally. `inputs` is
 * inputsFingerprint for the task this rollout answered, or null when the adapter does not
 * expose task inputs; it is omitted from the marker rather than written as null. */
export function markComplete(
  where: string,
  opts: { runId: string; harnessDir?: string | null; inputs?: string | null; extra?: Record<string, unknown> },
): string {
  mkdirSync(where, { recursive: true });
  const payload: AdaptMark = {
    version: VERSION,
    runId: opts.runId,
    at: Date.now() / 1000,
    harness: harnessFingerprint(opts.harnessDir ?? null),
    ...(opts.extra ?? {}),
  };
  if (opts.inputs != null) payload.inputs = opts.inputs;
  const final = join(where, MARK);
  writeFileSync(final, JSON.stringify(payload, null, 2), "utf8");
  return final;
}

export function readMark(where: string): AdaptMark | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(where, MARK), "utf8"));
    if (parsed !== null && typeof parsed === "object") return parsed as AdaptMark;
    return null;
  } catch {
    return null;
  }
}

function inputsMatch(m: AdaptMark, inputs: string | null | undefined): boolean {
  const recorded = m.inputs;
  return recorded === undefined || inputs == null || recorded === inputs;
}

/** Whether the artifacts at `where` may be reused: a current marker naming the same
 * harness and the same task inputs, unless either comparison is off. */
export function isComplete(
  where: string,
  opts: { harnessDir?: string | null; matchHarness?: boolean; inputs?: string | null } = {},
): boolean {
  const m = readMark(where);
  if (!m || m.version !== VERSION) return false;
  if (opts.inputs !== undefined && opts.inputs !== null && !inputsMatch(m, opts.inputs)) {
    return false;
  }
  if (opts.matchHarness === false) return true;
  return m.harness === harnessFingerprint(opts.harnessDir ?? null);
}

/** A sentence for a log line explaining why `where` is or is not reusable. */
export function whyNot(
  where: string,
  opts: { harnessDir?: string | null; inputs?: string | null } = {},
): string {
  const m = readMark(where);
  if (!m) {
    return `no ${MARK} -- never finished, or finished before completion was recorded`;
  }
  if (m.version !== VERSION) {
    return `marker version ${String(m.version)} != ${VERSION}`;
  }
  if (opts.inputs != null && !inputsMatch(m, opts.inputs)) {
    return (
      `task inputs ${m.inputs} != ${opts.inputs} -- the task prompt or its source files ` +
      `changed since this rollout finished`
    );
  }
  const want = harnessFingerprint(opts.harnessDir ?? null);
  const got = m.harness;
  if (want !== got) {
    return `harness fingerprint ${got} != ${want} -- produced by a different configuration`;
  }
  return "reusable";
}
