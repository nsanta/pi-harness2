/** Small shared helpers used across the harness² modules. */

import type { Tree } from "./types.ts";

/** Collapse blank runs and end on exactly one newline. */
export function tidy(text: string): string {
  return `${text.replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

/** Round a USD amount to six decimal places (the ledger/report precision). */
export function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/** Apply omitted-is-inherited edits onto a base tree: non-empty values set, "" deletes. */
export function applyEdits(base: Tree, edits: Tree): Tree {
  const merged: Tree = { ...base };
  for (const [rel, content] of Object.entries(edits)) {
    if (content === "") delete merged[rel];
    else merged[rel] = content;
  }
  return merged;
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
