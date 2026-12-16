/** Budget accounting (port of core/ledger.py): R = 4k rollouts and P = 3k improvement
 * stages per mode. Base executions count toward each mode. Retries are separate invocation
 * counts; selection and reflection are recorded outside this ledger.
 *
 * assertIdentity is the honesty check: unless the recorded entries show exactly R=4k and
 * P=3k with no duplicate label, the run's own bookkeeping says a stage it counts was never
 * actually produced (or was produced twice under one label, silently overwriting). */

export interface LedgerEntry {
  kind: "rollout" | "session";
  label: string;
  usd: number;
  cached: boolean;
  attempts: number;
}

export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetError";
  }
}

/** R = 4k: k shared base + 2k candidates + k finals. */
export function expectedRollouts(k: number): number {
  return 4 * Math.trunc(k);
}

/** P = 3k: k INV + k DOM + k compositions (parallel agg1..aggk; sequential c1..ck). */
export function expectedSessions(k: number): number {
  return 3 * Math.trunc(k);
}

export class Ledger {
  readonly mode: string;
  readonly taskId: string;
  readonly k: number;
  readonly entries: LedgerEntry[] = [];

  constructor(mode: string, taskId: string, k: number) {
    this.mode = mode;
    this.taskId = taskId;
    this.k = k;
  }

  rollout(label: string, usd = 0, opts: { cached?: boolean } = {}): void {
    this.entries.push({ kind: "rollout", label, usd, cached: opts.cached ?? false, attempts: 1 });
  }

  session(
    label: string,
    usd = 0,
    opts: { cached?: boolean; attempts?: number } = {},
  ): void {
    this.entries.push({
      kind: "session",
      label,
      usd,
      cached: opts.cached ?? false,
      attempts: opts.attempts ?? 1,
    });
  }

  get R(): number {
    return this.entries.filter((e) => e.kind === "rollout").length;
  }

  get P(): number {
    return this.entries.filter((e) => e.kind === "session").length;
  }

  get usd(): number {
    return round6(this.entries.reduce((s, e) => s + e.usd, 0));
  }

  get rolloutUsd(): number {
    return round6(this.entries.filter((e) => e.kind === "rollout").reduce((s, e) => s + e.usd, 0));
  }

  get sessionUsd(): number {
    return round6(this.entries.filter((e) => e.kind === "session").reduce((s, e) => s + e.usd, 0));
  }

  labels(kind: LedgerEntry["kind"]): string[] {
    return this.entries.filter((e) => e.kind === kind).map((e) => e.label);
  }

  /** Raise unless the recorded entries show exactly R=4k and P=3k with no duplicate label.
   * Duplicates are checked before the counts, because a duplicate can satisfy them. */
  assertIdentity(): void {
    const wantR = expectedRollouts(this.k);
    const wantP = expectedSessions(this.k);
    const rl = this.labels("rollout");
    const sl = this.labels("session");
    const dupes = [
      ...new Set([
        ...rl.filter((l) => rl.filter((x) => x === l).length > 1),
        ...sl.filter((l) => sl.filter((x) => x === l).length > 1),
      ]),
    ].sort();
    if (dupes.length === 0 && this.R === wantR && this.P === wantP) return;
    const detail = [
      `${this.mode}-${this.k} ${this.taskId}: R=${this.R} (want ${wantR}), P=${this.P} (want ${wantP})`,
      `  rollouts: ${rl.join(", ") || "(none)"}`,
      `  sessions: ${sl.join(", ") || "(none)"}`,
    ];
    if (dupes.length > 0) {
      detail.push(
        `  DUPLICATE labels: ${JSON.stringify(dupes)} -- a repeated label means two stages ` +
          `wrote the same run id and one silently overwrote the other, so a candidate the ` +
          `ledger counts was never actually produced`,
      );
    }
    throw new BudgetError(detail.join("\n"));
  }

  toDict(): Record<string, unknown> {
    return {
      mode: this.mode,
      taskId: this.taskId,
      k: this.k,
      R: this.R,
      expected_R: expectedRollouts(this.k),
      P: this.P,
      session_attempts: this.entries
        .filter((e) => e.kind === "session")
        .reduce((s, e) => s + e.attempts, 0),
      expected_P: expectedSessions(this.k),
      usd: this.usd,
      rollout_usd: this.rolloutUsd,
      session_usd: this.sessionUsd,
      rollouts: this.labels("rollout"),
      sessions: this.labels("session"),
    };
  }
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}
