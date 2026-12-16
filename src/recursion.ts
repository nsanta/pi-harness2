/** The Propose–Probe–Compose recursion engine (port of core/recursion.py's run_parallel /
 * run_sequential, narrowed to the pi-harness2 method: no benchmark adapters, the LLM judge
 * replaces grader verdicts, and there is one composition per run whose final judgement is
 * the CLI's concern (G4), never probed here).
 *
 * Honesty invariants carried over:
 * - an "unavailable" judgement is never a zero: it excludes its candidate from composition
 *   and from the best-so-far adoption, exactly like core/judge.py's None;
 * - reflection failure never fails the run: it records a reflect stage with ok:false;
 * - compose candidates are anonymized ("candidate-1..n") before the composer sees them.
 *
 * All model-touching steps (propose/compose/runProbe/judge/reflect) are injectable for
 * offline tests and default to the real implementations. */

import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractLastAssistantText,
  judge,
  unavailableJudgement,
  type Judgement,
  type Verdict,
} from "./judge.ts";
import { PROPOSER_CONCURRENCY } from "./config.ts";
import { emitLesson, Library, reflect, slugify } from "./library.ts";
import { compose, propose, ProposerError } from "./proposer.ts";
import { readFileCapped } from "./process.ts";
import { renderTrajectory, runProbe, stageWorkspace } from "./runner.ts";
import { anonIds, orderGradedFirst, poolSlots } from "./selection.ts";
import { diversity, PI_SURFACE } from "./tree.ts";
import { costUsdOf } from "./stream.ts";
import { applyEdits, errText } from "./util.ts";
import type { ProbeResult, TrajectoryOptions, Tree } from "./types.ts";

/** One recorded step of a run. costUsd is the audit truth even when ok is false. */
export interface Stage {
  name: string;
  ok: boolean;
  attempts: number;
  costUsd: number;
  detail?: string;
}

/** What one mode run concluded. `best.label` is the internal slot name (e.g. "domain-1"),
 * never the anonymized id: anon ids exist only inside the compose mission. */
export interface ModeResult {
  ok: boolean;
  mode: "parallel" | "sequential";
  k: number;
  /** Grouping slug used for archived runs (runs/<taskSlug>/<runId>) and ledger rows. */
  taskSlug: string;
  stages: Stage[];
  finalTree: Tree | null;
  best: { label: string; score: number } | null;
  deliverable: string;
  fellBack: string[];
  /** Pairwise candidate-tree diversity census, recorded on parallel runs. */
  diversity?: { n: number; nDistinct: number; meanLineJaccard: number };
}

/** The headless-probe dependency, mirroring runner.ts's RunProbeOptions (minus the wall,
 * which the runner defaults): stage-independent so tests write a fake stream instead. */
export type RunProbeDep = (opts: {
  workspace: string;
  promptPath: string;
  runId: string;
  model: string;
  piBin?: string;
  signal?: AbortSignal;
  sandbox?: string[];
  allowUnsandboxed?: boolean;
}) => Promise<ProbeResult>;

/** Everything the engine needs from the outside. `reflect` is a fifth, optional-in-spirit
 * seam added beyond the four named in the brief: the required offline test "reflect failure
 * does not fail the run" needs a throwing seam, and the real reflect never throws. */
export interface RecursionDeps {
  propose: typeof propose;
  compose: typeof compose;
  runProbe: RunProbeDep;
  judge: typeof judge;
  reflect: typeof reflect;
}

function defaultDeps(): RecursionDeps {
  return { propose, compose, runProbe, judge, reflect };
}

/** One mode run's input. stateDir is explicit (G4 wires the <cwd>/.harness2 default). */
export interface RunInput {
  /** The work to adapt the harness for. */
  task: string;
  /** Archive grouping slug (runs/<taskSlug>/<runId>); defaults to slugify(task). Tasks
   * with the same slug share the slug directory; each run keeps its own <runId> subdir. */
  taskSlug?: string;
  /** Archived run id, recorded on every ledger row for audit attribution. */
  runId?: string;
  /** Slots per lens (parallel) or steps (sequential). */
  k: number;
  /** The tree every proposal starts from. */
  baseTree: Tree;
  /** Accumulated experience text, folded into parallel proposals and the compose mission. */
  experience?: string;
  /** State root: ledger.jsonl, archived runs, and the library live beneath it. */
  stateDir: string;
  /** Model pattern for channel calls (and probes' --model). */
  models: { channel: string };
  /** Wall budget per channel call, in seconds. */
  wallSeconds: number;
  /** pi binary override, passed through everywhere. */
  piBin?: string;
  /** Optional probe sandbox argv prefix (H2_PROBE_SANDBOX). */
  sandbox?: string[];
  /** Explicit sandbox opt-out (H2_ALLOW_UNSANDBOXED_PROBES=1). */
  allowUnsandboxed?: boolean;
  /** Optional per-run channel cost ceiling in USD (H2_MAX_COST_USD). */
  maxCostUsd?: number | null;
  /** Reserved headroom in USD checked before each probe (H2_PROBE_COST_ESTIMATE_USD). */
  probeCostEstimateUsd?: number;
  /** Optional cancellation signal propagated to probe children. */
  signal?: AbortSignal;
  /** Dependency overrides; each defaults to the real implementation. */
  deps?: Partial<RecursionDeps>;
}

function stage(
  name: string,
  ok: boolean,
  attempts: number,
  costUsd: number,
  detail: string,
): Stage {
  return { name, ok, attempts, costUsd, detail };
}

function proposerAudit(e: unknown): { attempts: number; costUsd: number } {
  if (e instanceof ProposerError) return { attempts: e.attempts, costUsd: e.costUsd };
  return { attempts: 0, costUsd: 0 };
}

/** Append one JSON line per stage to <stateDir>/ledger.jsonl. The ledger itself stays
 * flat and global; taskSlug only tags each row with the run's grouping slug. */
function appendLedger(
  stateDir: string,
  mode: string,
  k: number,
  taskSlug: string,
  runId: string,
  stages: Stage[],
): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  for (const s of stages) {
    const row = {
      ts: new Date().toISOString(),
      mode,
      k,
      taskSlug,
      runId,
      stage: s.name,
      ok: s.ok,
      attempts: s.attempts,
      costUsd: s.costUsd,
      detail: s.detail ?? "",
    };
    appendFileSync(join(stateDir, "ledger.jsonl"), `${JSON.stringify(row)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
}

const PROBE_RENDER: TrajectoryOptions = { obsTrunc: 50000, maxChars: 100000, argsTrunc: 4000 };

export interface ProbeOutcome {
  trajectory: string;
  deliverable: string;
  streamPath: string;
  exitCode: number | null;
  costUsd: number;
}

/** Probe one candidate tree on the task in a throwaway mkdtemp workspace: stage the tree,
 * write the task prompt at <ws>/tasks/<runId>.md, run the headless child, render the
 * trajectory, and extract the deliverable (last assistant text). When stateDir is set,
 * stream.jsonl and trajectory.md are archived to <stateDir>/runs/<taskSlug>/<runId>/
 * (taskSlug defaults to slugify(task)) BEFORE the workspace is removed; the workspace is
 * always removed, success or not. */
export async function probe(
  input: {
    task: string;
    taskSlug?: string;
    model: string;
    piBin?: string;
    stateDir?: string;
    signal?: AbortSignal;
    sandbox?: string[];
    allowUnsandboxed?: boolean;
    runProbe: RunProbeDep;
  },
  tree: Tree,
  runId: string,
): Promise<ProbeOutcome> {
  const ws = mkdtempSync(join(tmpdir(), "h2-probe-"));
  try {
    stageWorkspace(tree, PI_SURFACE, ws);
    const tasksDir = join(ws, "tasks");
    mkdirSync(tasksDir, { recursive: true });
    const promptPath = join(tasksDir, `${runId}.md`);
    writeFileSync(promptPath, input.task, "utf8");
    const res = await input.runProbe({
      workspace: ws,
      promptPath,
      runId,
      model: input.model,
      piBin: input.piBin,
      signal: input.signal,
      sandbox: input.sandbox,
      allowUnsandboxed: input.allowUnsandboxed,
    });
    const trajectory = renderTrajectory(res.streamPath, PROBE_RENDER);
    const deliverable = extractLastAssistantText(res.streamPath);
    if (input.stateDir) {
      const archive = join(input.stateDir, "runs", input.taskSlug ?? slugify(input.task), runId);
      mkdirSync(archive, { recursive: true, mode: 0o700 });
      if (existsSync(res.streamPath)) {
        const dest = join(archive, "stream.jsonl");
        copyFileSync(res.streamPath, dest);
        chmodSync(dest, 0o600);
      }
      writeFileSync(join(archive, "trajectory.md"), trajectory, "utf8");
    }
    const raw = readFileCapped(res.streamPath, 64 * 1024 * 1024);
    const costUsd = raw === null ? 0 : costUsdOf(raw);
    return { trajectory, deliverable, streamPath: res.streamPath, exitCode: res.exitCode, costUsd };
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

interface Candidate {
  /** Internal slot name, e.g. "general-1"; never shown to the composer. */
  name: string;
  /** The probe run id this candidate executed under; archived under runs/<taskSlug>/ and
   * the provenance named in the lesson verifier when this candidate becomes the best. */
  runId: string;
  edits: Tree;
  trajectory: string;
  deliverable: string;
  judgement: Judgement;
}

const isGraded = (c: Candidate): boolean => c.judgement.verdict !== "unavailable";

/** The best executed candidate's evidence, as the stored lesson's frontmatter needs it. */
interface BestEvidence {
  runId: string;
  verdict: Verdict;
  score: number;
}

/** Only a pass scoring >= 0.8 verifies the lesson; every other graded outcome (and no best
 * at all) stays honest with no verifier -- the consumer's unverified tier, never a faked
 * confirmation. "unavailable" never maps to pass, so it lands here too. */
function lessonVerdict(best: BestEvidence | null): "pass" | "partial" {
  return best !== null && best.verdict === "pass" && best.score >= 0.8 ? "pass" : "partial";
}

/** Reflect on the adopted tree and store it in the library, frontmatter-wrapped via
 * emitLesson. Best-effort by contract: a thrown reflector records a reflect stage with
 * ok:false; empty lessons skip the add; and with no judged trajectory at all there is
 * nothing to reflect on, so nothing runs. The wrapper owns the frontmatter: the verifier
 * names the best candidate's archived probe run, never anything the model claimed. */
async function reflectAndStore(
  input: RunInput,
  deps: RecursionDeps,
  result: ModeResult,
  trajectory: string,
  best: BestEvidence | null,
): Promise<number> {
  if (result.finalTree === null || !trajectory) return 0;
  let reflectCost = 0;
  try {
    const lessons = await deps.reflect({
      task: input.task,
      trajectory,
      tree: result.finalTree,
      model: input.models.channel,
      wallSeconds: input.wallSeconds,
      piBin: input.piBin,
      signal: input.signal,
      onCost: (c) => {
        reflectCost += c;
      },
    });
    if (lessons) {
      new Library(input.stateDir).add({
        taskSlug: slugify(input.task),
        tree: result.finalTree,
        lessons: emitLesson({
          taskSlug: result.taskSlug,
          runId: best?.runId ?? "",
          verdict: lessonVerdict(best),
          body: lessons,
        }),
        summary: input.task.slice(0, 100),
      });
      result.stages.push(stage("reflect", true, 1, reflectCost, "lessons stored"));
    } else {
      result.stages.push(stage("reflect", true, 1, reflectCost, "no lessons; library skipped"));
    }
  } catch (e) {
    result.stages.push(stage("reflect", false, 0, reflectCost, errText(e)));
  }
  return reflectCost;
}

/** Run `worker` over `items` with at most `limit` in flight, preserving input order in the
 * returned results (so stage/candidate ordering stays deterministic regardless of timing). */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length }, () => undefined as R);
  let next = 0;
  const run = async (): Promise<void> => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  };
  const width = Math.max(1, Math.min(Math.trunc(limit), items.length));
  await Promise.all(Array.from({ length: width }, () => run()));
  return results;
}

/** WIDTH: k general + k domain candidates from shared evidence, one composition over the
 * graded ones. ok requires at least one judged candidate AND a successful compose. */
export async function runParallel(input: RunInput): Promise<ModeResult> {
  const deps: RecursionDeps = { ...defaultDeps(), ...input.deps };
  const { task, k, baseTree, stateDir, models, wallSeconds, piBin } = input;
  const taskSlug = input.taskSlug ?? slugify(task);
  const runIdForLedger = input.runId ?? "";
  const stages: Stage[] = [];
  const fellBack: string[] = [];
  const candidates: Candidate[] = [];
  const maxCost = input.maxCostUsd ?? null;
  const probeEstimate = input.probeCostEstimateUsd ?? 1;
  let spentUsd = 0;
  let reservedUsd = 0;
  const overBudget = (): boolean => maxCost !== null && spentUsd >= maxCost;
  const probeWouldExceed = (): boolean =>
    maxCost !== null && spentUsd + reservedUsd + probeEstimate > maxCost;
  const budgetStage = (label: string): Stage =>
    stage(`${label}-budget`, false, 0, 0, `cost budget exhausted (max $${maxCost!.toFixed(6)})`);
  const slots = poolSlots(k);
  interface SlotResult {
    stages: Stage[];
    fellBack: string[];
    candidate: Candidate | null;
  }
  const runSlot = async (variant: string, i: number): Promise<SlotResult> => {
    // Per-variant index (general-1..k, domain-1..k), matching the Python label convention.
    const idx = (i % k) + 1;
    const name = `${variant}-${idx}`;
    const runId = `${randomUUID().slice(0, 8)}-${variant}-${idx}`;
    const slotStages: Stage[] = [];
    if (overBudget()) {
      return { stages: [budgetStage(`propose-${name}`)], fellBack: [name], candidate: null };
    }
    let proposedEdits: Tree;
    let candidateTree: Tree;
    try {
      const p = await deps.propose({
        task,
        baseTree,
        candidates: input.experience ? [{ label: "experience", trajectory: input.experience }] : [],
        lens: variant as "general" | "domain",
        model: models.channel,
        wallSeconds,
        piBin,
        signal: input.signal,
      });
      slotStages.push(stage(`propose-${name}`, true, p.attempts, p.costUsd, p.notes));
      spentUsd += p.costUsd;
      proposedEdits = p.edits;
      candidateTree = applyEdits(baseTree, p.edits);
    } catch (e) {
      const { attempts, costUsd } = proposerAudit(e);
      slotStages.push(stage(`propose-${name}`, false, attempts, costUsd, errText(e)));
      return { stages: slotStages, fellBack: [name], candidate: null };
    }
    if (overBudget() || probeWouldExceed()) {
      slotStages.push(budgetStage(`probe-${name}`));
      return { stages: slotStages, fellBack: [name], candidate: null };
    }
    reservedUsd += probeEstimate;
    let outcome: ProbeOutcome;
    try {
      outcome = await probe(
        {
          task,
          taskSlug,
          model: models.channel,
          piBin,
          stateDir,
          signal: input.signal,
          sandbox: input.sandbox,
          allowUnsandboxed: input.allowUnsandboxed,
          runProbe: deps.runProbe,
        },
        candidateTree,
        runId,
      );
      slotStages.push(
        stage(`probe-${name}`, outcome.exitCode === 0, 1, outcome.costUsd, `exit ${outcome.exitCode}`),
      );
      reservedUsd -= probeEstimate;
      spentUsd += outcome.costUsd;
    } catch (e) {
      reservedUsd -= probeEstimate;
      slotStages.push(stage(`probe-${name}`, false, 0, 0, errText(e)));
      return { stages: slotStages, fellBack: [name], candidate: null };
    }
    if (overBudget()) {
      slotStages.push(budgetStage(`judge-${name}`));
      return { stages: slotStages, fellBack: [name], candidate: null };
    }
    let judgement: Judgement;
    try {
      judgement = await deps.judge({
        task,
        trajectory: outcome.trajectory,
        deliverable: outcome.deliverable,
        model: models.channel,
        wallSeconds,
        piBin,
        signal: input.signal,
      });
    } catch (e) {
      judgement = unavailableJudgement(errText(e));
    }
    slotStages.push(
      stage(
        `judge-${name}`,
        judgement.verdict !== "unavailable",
        1,
        judgement.costUsd,
        `${judgement.verdict} ${judgement.score}`,
      ),
    );
    spentUsd += judgement.costUsd;
    return {
      stages: slotStages,
      fellBack: [],
      candidate: {
        name,
        runId,
        edits: proposedEdits,
        trajectory: outcome.trajectory,
        deliverable: outcome.deliverable,
        judgement,
      },
    };
  };
  // Bounded fan-out across slots; results are flattened in slot order so stages, ledger
  // rows and candidate order stay identical to the sequential loop.
  const slotResults = await mapWithConcurrency(
    slots.map((slot) => slot.variant),
    PROPOSER_CONCURRENCY,
    (variant, i) => runSlot(variant, i),
  );
  for (const r of slotResults) {
    stages.push(...r.stages);
    fellBack.push(...r.fellBack);
    if (r.candidate) candidates.push(r.candidate);
  }
  // Stable score sort (ties keep slot order), then graded-first: the top of the result is
  // the best JUDGED candidate, and "unavailable" candidates are excluded from compose --
  // they are not zeros, they are absent evidence.
  const byScore = [...candidates].sort((a, b) => b.judgement.score - a.judgement.score);
  const top = orderGradedFirst(byScore, isGraded).filter(isGraded);
  let finalTree: Tree | null = null;
  if (top.length > 0 && overBudget()) {
    stages.push(budgetStage("compose"));
    fellBack.push("compose");
  } else if (top.length > 0) {
    // Assign anonymous labels in a stable order INDEPENDENT of score (by internal slot
    // name), so the composer cannot read the ranking from the label order. The best
    // candidate is still computed from the score-sorted `top`.
    const ordered = [...top].sort((a, b) => a.name.localeCompare(b.name));
    const ids = anonIds(ordered.length);
    try {
      const comp = await deps.compose({
        task,
        baseTree,
        candidates: ordered.map((c, i) => ({
          label: ids[i]!,
          edits: c.edits,
          trajectory: c.trajectory,
        })),
        experience: input.experience,
        model: models.channel,
        wallSeconds,
        piBin,
        signal: input.signal,
      });
      stages.push(stage("compose", true, comp.attempts, comp.costUsd, comp.notes));
      spentUsd += comp.costUsd;
      finalTree = comp.tree;
    } catch (e) {
      const { attempts, costUsd } = proposerAudit(e);
      stages.push(stage("compose", false, attempts, costUsd, errText(e)));
      fellBack.push("compose");
    }
  }
  const best = top[0];
  const candidateTrees: Record<string, Tree> = {};
  for (const c of candidates) candidateTrees[c.name] = applyEdits(baseTree, c.edits);
  const diversityStats = candidates.length > 0 ? diversity(candidateTrees) : undefined;
  const result: ModeResult = {
    ok: top.length > 0 && finalTree !== null,
    mode: "parallel",
    k,
    taskSlug,
    stages,
    finalTree,
    best: best ? { label: best.name, score: best.judgement.score } : null,
    deliverable: best?.deliverable ?? "",
    fellBack,
    ...(diversityStats ? { diversity: diversityStats } : {}),
  };
  const bestEvidence: BestEvidence | null = best
    ? { runId: best.runId, verdict: best.judgement.verdict, score: best.judgement.score }
    : null;
  if (overBudget()) {
    result.stages.push(stage("reflect", false, 0, 0, "skipped: cost budget exhausted"));
  } else {
    spentUsd += await reflectAndStore(input, deps, result, best?.trajectory ?? "", bestEvidence);
  }
  appendLedger(stateDir, "parallel", k, taskSlug, runIdForLedger, result.stages);
  return result;
}

/** DEPTH: k propose–probe–judge steps carrying the refined tree and the previous best's
 * trajectory as evidence. A step adopts only when its judgement is graded AND beats the
 * previous best; otherwise the current tree is kept and the decision recorded. On the
 * FIRST step there is no baseline judgement, so any graded candidate adopts over the
 * unjudged base; comparison is strict (>). ok means at least one judged candidate was
 * adopted. */
export async function runSequential(input: RunInput): Promise<ModeResult> {
  const deps: RecursionDeps = { ...defaultDeps(), ...input.deps };
  const { task, k, baseTree, stateDir, models, wallSeconds, piBin } = input;
  const taskSlug = input.taskSlug ?? slugify(task);
  const runIdForLedger = input.runId ?? "";
  const stages: Stage[] = [];
  const fellBack: string[] = [];
  const maxCost = input.maxCostUsd ?? null;
  const probeEstimate = input.probeCostEstimateUsd ?? 1;
  let spentUsd = 0;
  let reservedUsd = 0;
  const overBudget = (): boolean => maxCost !== null && spentUsd >= maxCost;
  const probeWouldExceed = (): boolean =>
    maxCost !== null && spentUsd + reservedUsd + probeEstimate > maxCost;
  const budgetStage = (label: string): Stage =>
    stage(`${label}-budget`, false, 0, 0, `cost budget exhausted (max $${maxCost!.toFixed(6)})`);
  let current: Tree = { ...baseTree };
  let priorBest: {
    label: string;
    score: number;
    trajectory: string;
    deliverable: string;
    runId: string;
    verdict: Verdict;
  } | null = null;
  for (let stepNo = 1; stepNo <= k; stepNo++) {
    const lens: "general" | "domain" = stepNo % 2 === 0 ? "general" : "domain";
    const name = `step-${stepNo}`;
    if (overBudget()) {
      stages.push(budgetStage(`${name}-propose`));
      fellBack.push(`${name}:${lens}`);
      break;
    }
    const runId = `${randomUUID().slice(0, 8)}-step${stepNo}`;
    let candidateTree: Tree;
    try {
      const p = await deps.propose({
        task,
        baseTree: current,
        candidates: priorBest ? [{ label: "previous-best", trajectory: priorBest.trajectory }] : [],
        lens,
        model: models.channel,
        wallSeconds,
        piBin,
        signal: input.signal,
      });
      stages.push(stage(`${name}-propose`, true, p.attempts, p.costUsd, p.notes));
      spentUsd += p.costUsd;
      candidateTree = applyEdits(current, p.edits);
    } catch (e) {
      const { attempts, costUsd } = proposerAudit(e);
      stages.push(stage(`${name}-propose`, false, attempts, costUsd, errText(e)));
      fellBack.push(`${name}:${lens}`);
      continue;
    }
    if (overBudget() || probeWouldExceed()) {
      stages.push(budgetStage(`${name}-probe`));
      fellBack.push(`${name}:${lens}`);
      break;
    }
    reservedUsd += probeEstimate;
    let outcome: ProbeOutcome;
    try {
      outcome = await probe(
        {
          task,
          taskSlug,
          model: models.channel,
          piBin,
          stateDir,
          signal: input.signal,
          sandbox: input.sandbox,
          allowUnsandboxed: input.allowUnsandboxed,
          runProbe: deps.runProbe,
        },
        candidateTree,
        runId,
      );
      stages.push(
        stage(`${name}-probe`, outcome.exitCode === 0, 1, outcome.costUsd, `exit ${outcome.exitCode}`),
      );
      reservedUsd -= probeEstimate;
      spentUsd += outcome.costUsd;
    } catch (e) {
      reservedUsd -= probeEstimate;
      stages.push(stage(`${name}-probe`, false, 0, 0, errText(e)));
      fellBack.push(`${name}:${lens}`);
      continue;
    }
    if (overBudget()) {
      stages.push(budgetStage(`${name}-judge`));
      fellBack.push(`${name}:${lens}`);
      break;
    }
    let judgement: Judgement;
    try {
      judgement = await deps.judge({
        task,
        trajectory: outcome.trajectory,
        deliverable: outcome.deliverable,
        model: models.channel,
        wallSeconds,
        piBin,
        signal: input.signal,
      });
    } catch (e) {
      judgement = unavailableJudgement(errText(e));
    }
    const adopt =
      judgement.verdict !== "unavailable" &&
      (priorBest === null || judgement.score > priorBest.score);
    stages.push(
      stage(
        `${name}-judge`,
        judgement.verdict !== "unavailable",
        1,
        judgement.costUsd,
        `${judgement.verdict} ${judgement.score} ${adopt ? "adopted" : "kept current"}`,
      ),
    );
    spentUsd += judgement.costUsd;
    if (adopt) {
      current = candidateTree;
      priorBest = {
        label: name,
        score: judgement.score,
        trajectory: outcome.trajectory,
        deliverable: outcome.deliverable,
        runId,
        verdict: judgement.verdict,
      };
    }
  }
  const result: ModeResult = {
    ok: priorBest !== null,
    mode: "sequential",
    k,
    taskSlug,
    stages,
    finalTree: current,
    best: priorBest ? { label: priorBest.label, score: priorBest.score } : null,
    deliverable: priorBest?.deliverable ?? "",
    fellBack,
  };
  const bestEvidence: BestEvidence | null =
    priorBest === null
      ? null
      : { runId: priorBest.runId, verdict: priorBest.verdict, score: priorBest.score };
  if (overBudget()) {
    result.stages.push(stage("reflect", false, 0, 0, "skipped: cost budget exhausted"));
  } else {
    spentUsd += await reflectAndStore(input, deps, result, priorBest?.trajectory ?? "", bestEvidence);
  }
  appendLedger(stateDir, "sequential", k, taskSlug, runIdForLedger, result.stages);
  return result;
}

/** Dispatch on the mode token; exactly two modes exist. */
export function runMode(mode: "parallel" | "sequential", input: RunInput): Promise<ModeResult> {
  if (mode === "parallel") return runParallel(input);
  if (mode === "sequential") return runSequential(input);
  throw new Error(`unknown mode ${String(mode)}; the method has exactly two: parallel, sequential`);
}
