import assert from "node:assert/strict";
import {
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
import { test } from "node:test";
import { Library } from "../src/library.ts";
import { runMode, runParallel, runSequential, type RecursionDeps } from "../src/recursion.ts";
import type { ComposeInput, ProposeInput } from "../src/proposer.ts";
import type { ReflectInput } from "../src/library.ts";
import type { JudgeInput } from "../src/judge.ts";
import type { ProbeResult, Tree } from "../src/types.ts";

const BASE: Tree = { "systemprompt.md": "base\n" };
const ALWAYS_ON_EMPTY: Tree = {
  "guardrails.md": "",
  "LongTermMEMORY.md": "",
  "tool_descriptions/tool_guidance.md": "",
};

/** A fake headless probe: writes a one-line assistant stream into the workspace run dir so
 * the real renderer and deliverable extractor run over genuine artifacts. */
function probeWriter(): RecursionDeps["runProbe"] {
  return async (opts): Promise<ProbeResult> => {
    const runDir = join(opts.workspace, "runs", opts.runId);
    mkdirSync(runDir, { recursive: true });
    const text = `done ${opts.runId}`;
    writeFileSync(
      join(runDir, "stream.jsonl"),
      `${JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text }] },
      })}\n`,
      "utf8",
    );
    return { runDir, streamPath: join(runDir, "stream.jsonl"), exitCode: 0 };
  };
}

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "h2-rec-"));
}

const INPUT = (root: string, deps: Partial<RecursionDeps>) => ({
  task: "summarize invoices",
  k: 1,
  baseTree: BASE,
  stateDir: root,
  models: { channel: "m" },
  wallSeconds: 5,
  deps,
});

test("runParallel k=1: both lenses proposed, compose sees only anonymized labels", async () => {
  const root = tmpRoot();
  try {
    const proposeCalls: ProposeInput[] = [];
    const composeCalls: ComposeInput[] = [];
    const reflectCalls: ReflectInput[] = [];
    const deps: Partial<RecursionDeps> = {
      propose: async (input: ProposeInput) => {
        proposeCalls.push(input);
        return {
          edits: { [`scripts/${input.lens}_helper.py`]: `print("${input.lens}")\n` },
          notes: `note ${input.lens}`,
          attempts: 1,
          costUsd: 0.01,
        };
      },
      compose: async (input: ComposeInput) => {
        composeCalls.push(input);
        return {
          tree: { ...input.baseTree, "scripts/composed.py": "yes\n" },
          notes: "merged",
          attempts: 1,
          costUsd: 0.02,
        };
      },
      runProbe: probeWriter(),
      judge: async (input: JudgeInput) => {
        const domain = input.trajectory.includes("domain");
        return {
          verdict: domain ? "pass" : "partial",
          score: domain ? 0.9 : 0.6,
          evidence: ["[ASSISTANT] done"],
          notes: "",
          costUsd: 0.005,
        };
      },
      reflect: async (input: ReflectInput) => {
        reflectCalls.push(input);
        return "# shared lesson";
      },
    };
    const res = await runParallel(INPUT(root, deps));

    assert.equal(res.ok, true);
    assert.equal(res.mode, "parallel");
    assert.equal(res.k, 1);
    assert.equal(res.taskSlug, "summarize-invoices");
    // k=1 builds exactly two slots: one general, one domain, each proposed under its lens.
    assert.deepEqual(
      proposeCalls.map((c) => c.lens),
      ["general", "domain"],
    );
    assert.deepEqual(
      proposeCalls[0]!.candidates.map((c) => c.label),
      [],
    );
    // The composed tree is exactly what compose returned; the composition is not probed.
    assert.deepEqual(res.finalTree, { ...BASE, "scripts/composed.py": "yes\n" });
    assert.equal(composeCalls.length, 1);

    // Anonymization: the composer saw candidate ids, never "general"/"domain", and the
    // label order is independent of score (stable slot-name order, not ranking).
    const composed = composeCalls[0]!.candidates;
    assert.deepEqual(
      composed.map((c) => c.label),
      ["candidate-1", "candidate-2"],
    );
    for (const c of composed) {
      assert.ok(!c.label.includes("general") && !c.label.includes("domain"));
    }
    // Slot names sort domain-1 < general-1, so the lower-scored domain candidate is
    // candidate-1: the order does not reveal which one scored higher.
    assert.ok(composed[0]!.edits["scripts/domain_helper.py"]!.includes("domain"));
    assert.ok(composed[1]!.edits["scripts/general_helper.py"]!.includes("general"));

    // Best is the higher-scored candidate under its internal slot name.
    assert.deepEqual(res.best, { label: "domain-1", score: 0.9 });
    assert.ok(res.deliverable.includes("domain-1"));

    // Streams archived into stateDir, grouped by task slug, BEFORE the workspace was
    // removed: runs/summarize-invoices/<runid>/ holds each probe's artifacts.
    const slugDir = join(root, "runs", "summarize-invoices");
    const runDirs = readdirSync(slugDir).sort();
    assert.equal(runDirs.length, 2);
    for (const d of runDirs) {
      assert.ok(existsSync(join(slugDir, d, "stream.jsonl")));
      assert.ok(existsSync(join(slugDir, d, "trajectory.md")));
      const rendered = readFileSync(join(slugDir, d, "trajectory.md"), "utf8");
      assert.ok(rendered.includes("[ASSISTANT]"));
    }

    // Ledger: 2 propose + 2 probe + 2 judge + 1 compose + 1 reflect, all ok.
    const rows = readFileSync(join(root, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(rows.length, 8);
    assert.ok(rows.every((r) => r["ok"] === true));
    // Every ledger row carries the run's grouping slug.
    assert.ok(rows.every((r) => r["taskSlug"] === "summarize-invoices"));
    assert.ok(rows.some((r) => r["stage"] === "compose"));

    // Reflection ran on the best candidate's trajectory and stored the composed tree.
    assert.equal(reflectCalls.length, 1);
    assert.ok(reflectCalls[0]!.trajectory.includes("domain"));
    const lib = new Library(root);
    assert.deepEqual(
      lib.entries().map((e) => e.taskSlug),
      ["summarize-invoices"],
    );
    // The stored lesson is frontmatter-wrapped by the wrapper (never the model): the pass
    // best (0.9) verifies it with the best candidate's archived probe run id; the body
    // follows the closing fence.
    const stored = lib.lessonsOf("summarize-invoices")!;
    assert.ok(stored.startsWith("---\ntype: doc\n"));
    assert.ok(stored.includes("resource: harness2-lessons-summarize-invoices"));
    assert.match(stored, /verified:\n  - by: "h2:run\/[0-9a-f]+-domain-1"\n    at: \d{4}-/);
    assert.ok(stored.endsWith("---\n# shared lesson\n"));
    // write_tree materialises the always-on files, read_tree hands them back.
    assert.deepEqual(lib.treeOf("summarize-invoices"), {
      ...BASE,
      ...ALWAYS_ON_EMPTY,
      "scripts/composed.py": "yes\n",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runSequential k=2: a lower score is not adopted; the final tree is step 1's", async () => {
  const root = tmpRoot();
  try {
    const proposeCalls: ProposeInput[] = [];
    const reflectCalls: ReflectInput[] = [];
    const deps: Partial<RecursionDeps> = {
      propose: async (input: ProposeInput) => {
        proposeCalls.push(input);
        const n = proposeCalls.length;
        return {
          edits: { [`step${n}.md`]: `edit ${n}\n` },
          notes: `n${n}`,
          attempts: 1,
          costUsd: 0.01,
        };
      },
      compose: async () => {
        throw new Error("compose is never used in sequential mode");
      },
      runProbe: probeWriter(),
      judge: async (input: JudgeInput) => {
        const first = input.trajectory.includes("step1");
        return {
          verdict: "pass",
          score: first ? 0.8 : 0.3,
          evidence: [],
          notes: "",
          costUsd: 0.004,
        };
      },
      reflect: async (input: ReflectInput) => {
        reflectCalls.push(input);
        return "# lesson";
      },
    };
    const res = await runSequential({
      task: "audit contracts",
      k: 2,
      baseTree: BASE,
      stateDir: root,
      models: { channel: "m" },
      wallSeconds: 5,
      deps,
    });

    assert.equal(res.ok, true);
    assert.equal(res.mode, "sequential");
    assert.equal(proposeCalls.length, 2);
    // Step 1 proposes against the base with no previous-best; step 2 carries both the
    // adopted tree and the previous-best trajectory as evidence.
    assert.deepEqual(proposeCalls[0]!.candidates, []);
    assert.deepEqual(
      proposeCalls[1]!.candidates.map((c) => c.label),
      ["previous-best"],
    );
    assert.ok(proposeCalls[1]!.baseTree["step1.md"]);
    assert.ok(proposeCalls[1]!.candidates[0]!.trajectory.includes("step1"));

    // Step 2 scored lower: current tree stays step 1's merge.
    assert.deepEqual(res.finalTree, { ...BASE, "step1.md": "edit 1\n" });
    assert.ok(res.finalTree && !("step2.md" in res.finalTree));
    assert.deepEqual(res.best, { label: "step-1", score: 0.8 });
    assert.ok(res.deliverable.includes("step1"));

    // Stages per step-part, plus the reflect stage.
    const names = res.stages.map((s) => s.name);
    for (const n of [
      "step-1-propose",
      "step-1-probe",
      "step-1-judge",
      "step-2-propose",
      "step-2-probe",
      "step-2-judge",
      "reflect",
    ]) {
      assert.ok(names.includes(n), `missing stage ${n}`);
    }
    const step2 = res.stages.find((s) => s.name === "step-2-judge")!;
    assert.ok(step2.detail!.includes("0.3") && step2.detail!.includes("kept current"));

    // Reflection ran on the adopted (step 1) trajectory and tree only.
    assert.equal(reflectCalls.length, 1);
    assert.ok(reflectCalls[0]!.trajectory.includes("step1"));
    assert.ok(!("step2.md" in reflectCalls[0]!.tree));
    assert.equal(new Library(root).entries().length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a throwing reflector never fails the run; it records ok false", async () => {
  const root = tmpRoot();
  try {
    const deps: Partial<RecursionDeps> = {
      propose: async () => ({ edits: { "only.md": "x\n" }, notes: "", attempts: 1, costUsd: 0 }),
      compose: async () => {
        throw new Error("unused in sequential mode");
      },
      runProbe: probeWriter(),
      judge: async () => ({ verdict: "pass", score: 0.9, evidence: [], notes: "", costUsd: 0 }),
      reflect: async () => {
        throw new Error("reflector down");
      },
    };
    const res = await runSequential(INPUT(root, deps));
    assert.equal(res.ok, true); // the run itself succeeded
    const refl = res.stages.find((s) => s.name === "reflect")!;
    assert.ok(refl);
    assert.equal(refl.ok, false);
    assert.ok(refl.detail!.includes("reflector down"));
    assert.ok(!existsSync(join(root, "library"))); // nothing half-stored
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a sub-0.8 or failing best still stores frontmatter, but verifies nothing", async () => {
  for (const judgement of [
    { verdict: "pass", score: 0.5 },
    { verdict: "fail", score: 0.9 },
  ] as const) {
    const root = tmpRoot();
    try {
      const deps: Partial<RecursionDeps> = {
        propose: async () => ({ edits: { "only.md": "x\n" }, notes: "", attempts: 1, costUsd: 0 }),
        compose: async () => {
          throw new Error("unused in sequential mode");
        },
        runProbe: probeWriter(),
        judge: async () => ({ ...judgement, evidence: [], notes: "", costUsd: 0 }),
        reflect: async () => "# lesson",
      };
      const res = await runSequential(INPUT(root, deps));
      assert.equal(res.ok, true);
      const stored = new Library(root).lessonsOf("summarize-invoices")!;
      assert.ok(stored.startsWith("---\ntype: doc\n"), "frontmatter wraps the body");
      assert.ok(stored.includes("resource: harness2-lessons-summarize-invoices"));
      assert.ok(
        !stored.includes("verified:"),
        `${judgement.verdict} ${judgement.score} must not verify`,
      );
      assert.ok(stored.endsWith("---\n# lesson\n"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("runParallel with every proposal rejected: ok false, fellBack lists slots", async () => {
  const root = tmpRoot();
  try {
    const deps: Partial<RecursionDeps> = {
      propose: async () => {
        throw new Error("channel down");
      },
      compose: async () => {
        throw new Error("unreachable: no candidates");
      },
      runProbe: probeWriter(),
      judge: async () => ({ verdict: "fail", score: 0.1, evidence: [], notes: "", costUsd: 0 }),
      reflect: async () => "# x",
    };
    const res = await runParallel(INPUT(root, deps));
    assert.equal(res.ok, false);
    assert.deepEqual(res.fellBack, ["general-1", "domain-1"]);
    assert.equal(res.best, null);
    assert.equal(res.finalTree, null);
    assert.equal(res.deliverable, "");
    // Nothing was composed, so there is nothing to reflect on or store.
    assert.ok(!res.stages.some((s) => s.name === "reflect"));
    assert.ok(!existsSync(join(root, "library")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unavailable judgement is excluded from compose, not treated as a zero", async () => {
  const root = tmpRoot();
  try {
    const composeCalls: ComposeInput[] = [];
    const deps: Partial<RecursionDeps> = {
      propose: async (input: ProposeInput) => ({
        edits: { [`scripts/${input.lens}_edit.py`]: `c ${input.lens}\n` },
        notes: "",
        attempts: 1,
        costUsd: 0,
      }),
      compose: async (input: ComposeInput) => {
        composeCalls.push(input);
        return { tree: BASE, notes: "", attempts: 1, costUsd: 0 };
      },
      runProbe: probeWriter(),
      judge: async (input: JudgeInput) => {
        if (!input.trajectory.includes("domain")) {
          return { verdict: "pass", score: 0.5, evidence: [], notes: "", costUsd: 0.01 };
        }
        // The domain judgement FAILED: unavailable, never a zero, never a fail.
        return {
          verdict: "unavailable",
          score: 0,
          evidence: [],
          notes: "no parseable reply",
          costUsd: 0.01,
        };
      },
      reflect: async () => "",
    };
    const res = await runParallel(INPUT(root, deps));
    // The domain candidate's judge failed; only the graded general candidate composes.
    assert.deepEqual(
      composeCalls[0]!.candidates.map((c) => c.label),
      ["candidate-1"],
    );
    assert.ok(composeCalls[0]!.candidates[0]!.edits["scripts/general_edit.py"]);
    assert.deepEqual(res.best, { label: "general-1", score: 0.5 });
    assert.equal(res.ok, true);
    const judgeRow = res.stages.find((s) => s.name === "judge-domain-1")!;
    assert.equal(judgeRow.ok, false); // recorded as a failed judge stage, honestly
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runMode dispatches both modes and rejects unknown ones", async () => {
  const root = tmpRoot();
  try {
    const deps: Partial<RecursionDeps> = {
      propose: async () => {
        throw new Error("no channel");
      },
      compose: async () => {
        throw new Error("unreachable");
      },
      runProbe: probeWriter(),
      judge: async () => ({ verdict: "fail", score: 0, evidence: [], notes: "", costUsd: 0 }),
      reflect: async () => "",
    };
    const seq = await runMode("sequential", INPUT(root, deps));
    assert.equal(seq.mode, "sequential");
    const par = await runMode("parallel", { ...INPUT(root, deps), stateDir: root });
    assert.equal(par.mode, "parallel");
    assert.throws(() => runMode("bogus" as "parallel", INPUT(root, deps)), /exactly two/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit input.taskSlug overrides slugify(task) for archives and ledger", async () => {
  const root = tmpRoot();
  try {
    const deps: Partial<RecursionDeps> = {
      propose: async () => ({ edits: { "only.md": "x\n" }, notes: "", attempts: 1, costUsd: 0 }),
      compose: async () => {
        throw new Error("unused in sequential mode");
      },
      runProbe: probeWriter(),
      judge: async () => ({ verdict: "pass", score: 0.9, evidence: [], notes: "", costUsd: 0 }),
      reflect: async () => "",
    };
    const res = await runSequential({ ...INPUT(root, deps), taskSlug: "custom-slug" });
    assert.equal(res.taskSlug, "custom-slug");

    // The probe archive groups under runs/custom-slug/, never slugify(task).
    const slugDir = join(root, "runs", "custom-slug");
    const runDirs = readdirSync(slugDir);
    assert.equal(runDirs.length, 1);
    assert.ok(existsSync(join(slugDir, runDirs[0]!, "stream.jsonl")));
    assert.ok(existsSync(join(slugDir, runDirs[0]!, "trajectory.md")));
    assert.ok(!existsSync(join(root, "runs", "summarize-invoices")));

    // Ledger rows carry the override too.
    const rows = readFileSync(join(root, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r["taskSlug"] === "custom-slug"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runParallel fans out slots with a bounded width and keeps deterministic stage order", async () => {
  const root = tmpRoot();
  try {
    let active = 0;
    let maxActive = 0;
    const deps: Partial<RecursionDeps> = {
      propose: async (input: ProposeInput) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return {
          edits: { [`scripts/${input.lens}_helper.py`]: "x\n" },
          notes: "n",
          attempts: 1,
          costUsd: 0.01,
        };
      },
      compose: async (input: ComposeInput) => ({
        tree: input.baseTree,
        notes: "k",
        attempts: 1,
        costUsd: 0.02,
      }),
      runProbe: probeWriter(),
      judge: async () => ({
        verdict: "pass",
        score: 0.9,
        evidence: ["e"],
        notes: "",
        costUsd: 0.005,
      }),
      reflect: async () => "",
    };
    const res = await runParallel({ ...INPUT(root, deps), k: 2 });
    assert.equal(maxActive, 2, "at most PROPOSER_CONCURRENCY slots run at once");
    assert.deepEqual(
      res.stages
        .filter((s) => s.name.startsWith("propose-"))
        .map((s) => s.name),
      ["propose-general-1", "propose-general-2", "propose-domain-1", "propose-domain-2"],
    );
    assert.equal(res.stages.length, 14);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runParallel records the candidate-tree diversity census on the result", async () => {
  const root = tmpRoot();
  try {
    const deps: Partial<RecursionDeps> = {
      propose: async (input: ProposeInput) => ({
        edits: { [`scripts/${input.lens}_helper.py`]: `print("${input.lens}")\n` },
        notes: "n",
        attempts: 1,
        costUsd: 0.01,
      }),
      compose: async (input: ComposeInput) => ({
        tree: input.baseTree,
        notes: "k",
        attempts: 1,
        costUsd: 0.02,
      }),
      runProbe: probeWriter(),
      judge: async () => ({
        verdict: "pass",
        score: 0.9,
        evidence: ["e"],
        notes: "",
        costUsd: 0,
      }),
      reflect: async () => "",
    };
    const res = await runParallel(INPUT(root, deps));
    assert.ok(res.diversity);
    assert.equal(res.diversity.n, 2);
    assert.equal(res.diversity.nDistinct, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("maxCostUsd stops a run before further paid stages", async () => {
  const root = tmpRoot();
  try {
    let probes = 0;
    const deps: Partial<RecursionDeps> = {
      propose: async () => ({
        edits: {},
        notes: "n",
        attempts: 1,
        costUsd: 0.01,
      }),
      compose: async () => {
        throw new Error("compose must not be called over budget");
      },
      runProbe: async (opts) => {
        probes++;
        return probeWriter()(opts);
      },
      judge: async () => {
        throw new Error("judge must not be called over budget");
      },
      reflect: async () => "",
    };
    const res = await runParallel({ ...INPUT(root, deps), maxCostUsd: 0.005 });
    assert.equal(res.ok, false);
    assert.equal(res.finalTree, null);
    assert.equal(probes, 0);
    assert.ok(res.stages.some((s) => s.name.endsWith("-budget") && !s.ok));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sequential mode stops when maxCostUsd is exhausted", async () => {
  const root = tmpRoot();
  try {
    let probes = 0;
    const deps: Partial<RecursionDeps> = {
      propose: async () => ({ edits: {}, notes: "n", attempts: 1, costUsd: 0.01 }),
      compose: async () => {
        throw new Error("unused");
      },
      runProbe: async (opts) => {
        probes++;
        return probeWriter()(opts);
      },
      judge: async () => {
        throw new Error("judge must not run over budget");
      },
      reflect: async () => "",
    };
    const res = await runSequential({ ...INPUT(root, deps), k: 2, maxCostUsd: 0.005 });
    assert.equal(res.ok, false);
    assert.equal(probes, 0);
    assert.ok(res.stages.some((s) => s.name.includes("budget")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("probe cost estimate reserves headroom before a probe runs", async () => {
  const root = tmpRoot();
  try {
    let probes = 0;
    const deps: Partial<RecursionDeps> = {
      propose: async () => ({ edits: {}, notes: "n", attempts: 1, costUsd: 0.1 }),
      compose: async (input: ComposeInput) => ({
        tree: input.baseTree,
        notes: "k",
        attempts: 1,
        costUsd: 0,
      }),
      runProbe: async (opts) => {
        probes++;
        return probeWriter()(opts);
      },
      judge: async () => ({
        verdict: "pass",
        score: 0.9,
        evidence: ["e"],
        notes: "",
        costUsd: 0,
      }),
      reflect: async () => "",
    };
    // Remaining budget ($0.4) is below the default $1 probe reserve: no probe starts.
    const blocked = await runParallel({ ...INPUT(root, deps), maxCostUsd: 0.5 });
    assert.equal(probes, 0);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.stages.some((s) => s.name.includes("probe-") && s.name.endsWith("-budget")));

    // Lowering the estimate lets the same run probe.
    const allowed = await runParallel({
      ...INPUT(root, deps),
      maxCostUsd: 0.5,
      probeCostEstimateUsd: 0.2,
    });
    assert.ok(probes > 0);
    assert.equal(allowed.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
