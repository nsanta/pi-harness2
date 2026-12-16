/** The benchmark seam, ported from core/spec.py: everything an adapter must supply and
 * nothing more. Three axes stay separate — method (recursion, prompts, selection, library),
 * substrate (the agent framework a rollout runs under) and benchmark (a BenchSpec value
 * plus an adapter). ChannelSpec describes the improver/selector channel; on the pi package
 * there is exactly one channel kind, "pi" (one-shot headless pi sessions).
 *
 * The pi package ships two adapters: PiTaskAdapter (a user-supplied task string probed
 * headlessly under pi) and the deterministic DemoAdapter (demo.ts). Nothing here is method
 * logic; implement it and the whole method works. */

/** The one channel kind this package runs. core/spec.py carries "claude_cli" and
 * "opencode"; both belong to benchmark deployments, so the pi port collapses the union to
 * the pi substrate itself. */
export const CHANNELS = ["pi"] as const;
export type ChannelKind = (typeof CHANNELS)[number];

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** How to reach one model on the improver/selector channel. */
export interface ChannelSpec {
  kind: ChannelKind;
  model: string;
  /** Kept for parity with core/spec.py; the pi channel ignores it. */
  effort: string;
  /** Kept for parity; the pi channel has no step cap. */
  steps: number;
  /** Wall budget per attempt, in seconds. */
  timeout: number;
}

export function channelSpec(model: string, overrides: Partial<ChannelSpec> = {}): ChannelSpec {
  const spec: ChannelSpec = { kind: "pi", model, effort: "high", steps: 120, timeout: 3600 };
  return { ...spec, ...overrides, kind: "pi" };
}

/** The benchmark-shaped text the shared prompts interpolate (core/spec.py BenchPrompts).
 * Only the values differ between deployments; the stage prompts are identical. No slot
 * may name the measurement of the work — see assertPromptsClean. */
export interface BenchPrompts {
  work: string;
  domainWord: string;
  invLevers: string;
  domLevers: string;
  yardstick: string;
  deliverableWord: string;
  domainGuidance: string;
  selectionChecks: string;
  selectionLead: string;
  selectionConformance: "full" | "value_only";
  promptPack: "adapt";
}

export function benchPrompts(slots: Partial<BenchPrompts> = {}): BenchPrompts {
  const bp: BenchPrompts = {
    work: "",
    domainWord: "domain",
    invLevers: "",
    domLevers: "",
    yardstick: "",
    deliverableWord: "deliverable",
    domainGuidance: "",
    selectionChecks: "",
    selectionLead: "",
    selectionConformance: "full",
    promptPack: "adapt",
    ...slots,
  };
  assertPromptsClean(bp);
  return bp;
}

/** The vocabulary guard, ported verbatim from BenchPrompts.__post_init__: visible slots
 * must describe the WORK, never its measurement. The user's task text does NOT pass
 * through here — it reaches the model as context/task.md, never as a prompt slot. */
export const FORBIDDEN_WORDS = ["benchmark", "evaluation", "grader", "rubric", "score"];

export function assertPromptsClean(bp: BenchPrompts): void {
  const visible: Array<[string, string]> = [
    ["work", bp.work],
    ["invLevers", bp.invLevers],
    ["domLevers", bp.domLevers],
    ["yardstick", bp.yardstick],
    ["domainGuidance", bp.domainGuidance],
    ["selectionChecks", bp.selectionChecks],
  ];
  for (const [field, value] of visible) {
    const low = value.toLowerCase();
    for (const bad of FORBIDDEN_WORDS) {
      if (low.includes(bad)) {
        throw new Error(
          `BenchPrompts.${field} must describe the WORK, not its measurement ` +
            `(found ${JSON.stringify(bad)}). Say what the practitioner needs.`,
        );
      }
    }
  }
}

/** Static description of one (deployment, substrate) cell. A value, not a code path. */
export interface BenchSpec {
  name: string;
  runsRoot: string;
  prompts: BenchPrompts;
  channels: Record<string, ChannelSpec>;
  domainWord: string;
  /** Minimum per-observation clip; smaller values fabricate defects (BenchSpec rule). */
  obsTrunc: number;
  /** Answer-key path globs refused before any context reaches a model. */
  leakGlobs: string[];
  /** "contents" serves extracted deliverable files; "names" serves only the file set. */
  proposerDeliverables: "contents" | "names";
  /** When true, a state-style deliverable lets selection fall back to the trajectory. */
  stateDeliverable: boolean;
  /** Whether sub_agents may ship on this deployment (tree validation). */
  allowSubagents: boolean;
  /** Basenames of runtime-provided scripts exempt from the must-ship check. */
  reservedScripts: string[];
}

export function benchSpec(parts: Partial<BenchSpec> & { runsRoot: string }): BenchSpec {
  const spec: BenchSpec = {
    name: parts.name ?? "pi",
    runsRoot: parts.runsRoot,
    prompts: parts.prompts ?? benchPrompts(),
    channels: parts.channels ?? {},
    domainWord: parts.domainWord ?? "domain",
    obsTrunc: parts.obsTrunc ?? 50_000,
    leakGlobs: parts.leakGlobs ?? [],
    proposerDeliverables: parts.proposerDeliverables ?? "contents",
    stateDeliverable: parts.stateDeliverable ?? false,
    allowSubagents: parts.allowSubagents ?? false,
    reservedScripts: parts.reservedScripts ?? [],
  };
  for (const role of ["proposer", "selector"]) {
    if (!(role in spec.channels)) {
      throw new Error(`BenchSpec.channels must define ${JSON.stringify(role)}`);
    }
  }
  if (spec.obsTrunc < 10_000) {
    throw new Error(
      `obsTrunc=${spec.obsTrunc} is in the range that fabricates defects; use >= 10_000`,
    );
  }
  return spec;
}

/** What the method knows about one finished rollout. Never carries a score. */
export interface RunView {
  label: string;
  runId: string;
  runDir: string;
  ok: boolean;
  delivered: boolean;
  costUsd: number;
  wallS: number;
  error: string;
}

/** The subset of a substrate the method needs (core/spec.py SubstrateLike). */
export interface SubstrateLike {
  name: string;
  surface(): import("./types.ts").SurfaceSpec;
}

/** The full adapter seam (core/spec.py BenchmarkAdapter). Implement it and the whole
 * method works: recursion, selection, reflection and the schedule driver are generic. */
export interface BenchmarkAdapter {
  spec: BenchSpec;
  substrate: SubstrateLike;

  /** Stable task ids — library state must be reproducible. */
  tasks(): string[];
  /** The grouping unit: practice area / occupation / role. */
  domainOf(taskId: string): string;
  /** The task as the agent received it, criteria and expected output stripped. */
  taskPrompt(taskId: string): string;
  /** The source material the work was done against, or null. */
  taskFiles(taskId: string): string | null;
  /** Run one rollout and return its run directory, idempotently by runId.
   * harnessDir null means the unmodified base harness. */
  execute(taskId: string, harnessDir: string | null, runId: string): Promise<string>;
  /** Did this rollout produce the artifact the task asked for? */
  delivered(runDir: string): boolean;
  /** Readable trajectory in the shared [ACTION]/[OBSERVATION]/[ERROR] grammar. */
  trajectory(runDir: string, obsTrunc: number): string;
  /** The artifact as text, extracted from agent-authored bytes only. */
  deliverableText(runDir: string): string;
  /** filename -> readable text, one entry per artifact produced. */
  deliverableFiles(runDir: string): Record<string, string>;
  /** Directory holding the unmodified c1–c8 tree this deployment starts from. */
  baseHarness(): string;
  /** Deployment-specific harness invariants; message is fed back as retry feedback. */
  validateTree?(tree: Record<string, string>): void;
  /** Task-specific prompt profile, when the adapter supplies one. */
  promptsFor?(taskId: string): BenchPrompts;}

/** Return the task-specific prompt profile when the adapter supplies one. */
export function resolvePrompts(adapter: BenchmarkAdapter, taskId: string): BenchPrompts {
  const fn = adapter.promptsFor;
  const prompts = fn ? fn(taskId) : adapter.spec.prompts;
  if (!prompts || typeof prompts !== "object" || !("work" in prompts)) {
    throw new TypeError(`promptsFor(${JSON.stringify(taskId)}) did not return BenchPrompts`);
  }
  return prompts;
}
