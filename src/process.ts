/** Child-process and bounded-read helpers shared by the channel and probe runners. */

import type { ChildProcess } from "node:child_process";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** Kill a spawned child and its process group: SIGTERM, then SIGKILL after a grace period.
 * `detached` must have been set at spawn time for the group kill to take effect. */
export function killTree(child: ChildProcess, graceMs = 5000): void {
  const pid = child.pid;
  const signal = (sig: NodeJS.Signals): void => {
    if (pid !== undefined) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // not a process-group leader (or already gone): fall back to the direct child
      }
    }
    try {
      child.kill(sig);
    } catch {
      // already gone
    }
  };
  signal("SIGTERM");
  const t = setTimeout(() => signal("SIGKILL"), graceMs);
  t.unref?.();
}

/** Atomic, owner-only file write: write a sibling temp file then rename it into place. A
 * crash can never leave a half-written report or state record behind. */
export function writeFileAtomic(path: string, data: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(
    dir,
    `.${basename(path)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

/** Read at most maxBytes of a UTF-8 file. Oversized streams are truncated instead of
 * being loaded whole into memory; a missing/unreadable file returns null. */
export function readFileCapped(path: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const n = Math.max(0, Math.min(size, maxBytes));
    const buf = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const got = readSync(fd, buf, off, n - off, off);
      if (got <= 0) break;
      off += got;
    }
    return buf.subarray(0, off).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
