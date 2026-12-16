/** State-directory safety helpers: path containment, symlink refusal, atomic harness swap,
 * verbatim tree materialisation, and stale staging cleanup. */

import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { normalizeRel, PI_SURFACE, writeTree as writeTreeSurface } from "./tree.ts";
import type { Tree } from "./types.ts";

/** Validate one path segment taken from user/model input. Rejects empty strings,
 * separators, traversal segments and NUL so it can be joined under a trusted root. */
export function safeSegment(value: string, label: string): string {
  if (
    value === "" ||
    value === "." ||
    value === ".." ||
    /[\\/\0]/.test(value) ||
    value !== value.trim()
  ) {
    throw new Error(`invalid ${label} ${JSON.stringify(value)}: expected a single path segment`);
  }
  return value;
}

/** Refuse a state path that is itself a symlink. */
export function assertNotSymlink(path: string, label: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) throw new Error(`${label} must not be a symlink: ${path}`);
}

/** Resolve `parts` under `root` and refuse any result that escapes it, or traverses an
 * existing symlink component below the root (defense in depth even after segment checks). */
export function contained(root: string, ...parts: string[]): string {
  const base = resolve(root);
  const target = resolve(base, ...parts);
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error(`path escapes ${base}: ${target}`);
  }
  const rel = relative(base, target);
  if (rel !== "") {
    let cur = base;
    for (const seg of rel.split(sep)) {
      cur = join(cur, seg);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) {
        throw new Error(`refusing symlink in state path: ${cur}`);
      }
    }
  }
  return target;
}

/** Write every tree entry as a real file, INCLUDING empty ones — unlike tree.ts's
 * writeTree, whose ""-is-deletion contract must not apply to backups and seeds. */
export function materializeTree(tree: Tree, dest: string): void {
  for (const [rel, content] of Object.entries(tree)) {
    const target = join(dest, ...normalizeRel(rel).split("/"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
  }
}

/** Replace <stateDir>/harness with `after` atomically: copy current harness into staging,
 * apply the tree there, swap directories with a rollback on failure. */
export function swapHarness(stateDir: string, harnessDir: string, after: Tree): void {
  const stamp = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const staging = join(stateDir, `.harness-staging-${stamp}`);
  const retired = join(stateDir, `.harness-retired-${stamp}`);
  const hadHarness = lstatSync(harnessDir, { throwIfNoEntry: false }) !== undefined;
  try {
    if (hadHarness) cpSync(harnessDir, staging, { recursive: true });
    else mkdirSync(staging, { recursive: true, mode: 0o700 });
    writeTreeSurface(PI_SURFACE, after, staging);
    if (hadHarness) renameSync(harnessDir, retired);
    try {
      renameSync(staging, harnessDir);
    } catch (e) {
      if (hadHarness) renameSync(retired, harnessDir);
      throw e;
    }
    if (hadHarness) rmSync(retired, { recursive: true, force: true });
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

/** Remove leftover staging/retired directories from interrupted library or harness swaps. */
export function cleanupStaleState(stateDir: string): number {
  let removed = 0;
  const sweep = (dir: string, match: (name: string) => boolean): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!match(entry.name)) continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st?.isDirectory()) {
        rmSync(full, { recursive: true, force: true });
        removed++;
      }
    }
  };
  sweep(
    stateDir,
    (n) =>
      n.startsWith(".harness-staging-") ||
      n.startsWith(".harness-retired-") ||
      n.startsWith(".staging-"),
  );
  sweep(
    join(stateDir, "library"),
    (n) => n.startsWith(".staging-") || n.includes(".retired-"),
  );
  return removed;
}
