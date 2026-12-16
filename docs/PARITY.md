# Feature parity: pi-harness2 vs harness2

Comparison of this package (TypeScript pi port, ~5K src lines, 124 offline tests) against
the upstream research framework `../harness2` (Python, ~13K lines, Apache-2.0), as of
2026-07. Scope notes: the port's declared narrowing lives in
`odd/tasks/pi-harness2-core-method.md` (non-goals: no benchmark adapters, no Python
transliteration). Verdicts: ✅ at parity · ⚠️ diverged (delta described) · ❌ absent · ➖
not applicable (declared non-goal).

## 1. Core method (recursion)

| Capability | harness2 | pi-harness2 | Parity |
|---|---|---|---|
| Propose–Probe–Compose loop, two modes (parallel/agg, sequential/seq) | `core/recursion.py` | `recursion.ts` | ✅ |
| Edit contract: omitted-is-inherited, `""` = deletion | tree.py | tree.ts | ✅ |
| c1–c8 surface spec, parametrised per framework | OpenCode + Codex surfaces | `PI_SURFACE` (pi) | ✅ (different framework by design) |
| INV/DOM lens proposal | `prompts.propose` | `buildProposeMission` (general/domain) | ✅ |
| Retry an invalid proposal once with feedback | stage loop re-runs in workspace, harvests `context/harness` | `runEdits`: 2nd call appends violations to system prompt | ✅ (mechanism differs: file harvest vs JSON edits) |
| Trajectory grammar `[ACTION]/[OBSERVATION]/[ERROR]/[ASSISTANT]` + clip suffix | adapters | `runner.ts renderTrajectory` | ✅ |
| Honesty invariant: judge failure is never a zero | judge.py `None` | `unavailableJudgement`, excluded from compose/adoption | ✅ |
| Reflection failure never fails the run | reflect returns `{}` | `reflect` returns `""`, stage `ok:false` | ✅ |
| Anonymized candidates before compose | A, B, C… (`assign_ids`, seeded shuffle) | `candidate-01..n` (`anonIds`), assigned in slot-name order independent of score | ✅ (no seeded shuffle) |
| **Base (reference) executions for behavioral contrast** | k shared base rollouts feed every context | **none** — only candidate trees are probed; proposals see at most an `experience` string | ❌ method-level gap |
| **Parallel composition width** | k independent `agg` compositions, each executed | **one** composition per run | ⚠️ declared narrowing ("one composition per run", recursion.ts header) |
| **Finals are executed and graded (closed loop)** | every final is rolled out, selected, judged | composed tree is never probed; adoption is a human `h2:adopt` call | ⚠️ loop left open by design |
| **Selection phase** (blind LLM selector over anonymized deliverables, fallback, trivial k=1) | `core/selection.py` | absent — best-scored candidate feeds compose; selector folded into composer | ⚠️ deliberate |
| Sequential shape | per round t: INV + DOM proposals + `compose_round` → c_t, full history pool | per step: one alternating-lens proposal, adopt only if graded AND beats prior best | ⚠️ same spirit, thinner |
| Reflection payload | structured `{cue, lesson, evidence, confidence}` + edits.md | free-form lessons.md + OKF frontmatter (`emitLesson`) | ⚠️ different shape; frontmatter is a TS extra |
| Diversity census (pairwise line-Jaccard over candidates) | `tree.diversity`, recorded on result | `diversity()` computed on parallel runs and recorded on `ModeResult`/`stages.json`/report | ✅ |
| Budget identity ledger (R=4k rollouts, P=3k stages, duplicate-label assert) | `core/ledger.py assert_identity` | `ledger.ts` keeps the R/P/`assertIdentity` parity helper (tested); runs use the pi-method stage ledger (`ledger.jsonl` with runId) because its accounting differs | ⚠️ kept as parity helper |
| Concurrency | ThreadPoolExecutor everywhere (propose/rollout/judge widths, domain parallel) | parallel slots fan out with a bounded width (`PROPOSER_CONCURRENCY`=2); sequential mode stays serial | ⚠️ partial |

## 2. Tree validation (the silent-failure guardrails)

| Check | harness2 | pi-harness2 |
|---|---|---|
| Always-on cap + reason | ✅ | ✅ |
| Skill `name:` must match directory | ✅ | ✅ |
| Skill needs `description:` | ✅ | ✅ |
| Untriggered skill (never named in always-on) + `triggerHint` | ✅ validated | ✅ |
| `autotrigger` repair (auto-insert trigger lines under the cap) | ✅ in `_accept_tree` | ✅ helper implemented + tested; proposals still get retry feedback instead of silent repair | ⚠️ by design |
| Sub-agent frontmatter (`mode: subagent`, `description:`) | ✅ | ✅ validation (c5 still not materialized into probes) |
| Scripts compile (`_py_compiles`) | ✅ | ✅ (best-effort: skipped when python3 is absent) |
| Invoked script refs must ship | ✅ | ✅ |
| Hooks schema validation | ✅ | ➖ N/A (`hooksFile: null` for pi) |
| Plugin extension rule (`.ts` only) | ✅ | ✅ |
| Grader-verdict tripwires on trees/context | ✅ `context.assert_*` | ➖ N/A without graders (lessons are the only artifact served forward) |

Net: the silent-failure guardrails now match harness2's checks (skill frontmatter, trigger
lines, script refs/compilation, subagent frontmatter). `autotrigger` exists as a helper but
is not wired into proposal acceptance.

## 3. Evidence plumbing

| Capability | harness2 | pi-harness2 |
|---|---|---|
| Agentic proposer/selector with file access | sessions browse a built `context/` tree on disk — "nothing is truncated to fit a prompt" | one-shot `pi --print` chat calls; evidence inline and clipped (30K judge / 100K compose) | ⚠️ fundamental capability delta |
| Evidence tree (task.md, rollouts/, deliverables/, harness/, library/INDEX.md, pool/, decisions/, source/) | `core/context.py` | absent — evidence is prose sections in the mission | ❌ |
| Harvest edited files back from session workspace | `Proposer.call(harvest=...)` | JSON edits reply instead | ✅ equivalent contract |
| Reply cache (content-addressed, reuse across reruns) | `Proposer._cached` | `callSession` content-addressed reply cache (fingerprint includes model) | ✅ |
| Per-call audit files (mission/system/response/meta.json) | audit_dir | `callSession` writes mission/system/response/meta + harvested workspace | ✅ |
| Env secret scrubbing for child sessions | `config.scrub_env` (20+ secret names) | allowlist `CHILD_ENV_ALLOW` + model provider keys for channels, probes and callSession; optional `H2_PROBE_SANDBOX` argv wrapper for probes | ✅ |
| Retry backoff between attempts | `sleep(10*(attempt-1))` | `callSession` backs off 10s; one-shot `callChannel` retries immediately | ⚠️ minor |
| Leak guard on prompt vocabulary (benchmark/evaluation/grader/rubric/score) | `BenchPrompts` validation | `FORBIDDEN_WORDS` + `leakGuard` | ✅ |

## 4. Judging

| Capability | harness2 | pi-harness2 |
|---|---|---|
| Judge | per-benchmark deterministic graders via `adapter.score` (`None` = failed judge) | generic LLM judge (verdict/score/evidence, rubric option) | ⚠️ declared divergence |
| Deliverable extraction | per-benchmark extractors (files, text, images, raw assets) | last assistant message of the stream | ⚠️ thinner |
| Evidence quotes backing verdicts | grader findings | verbatim-quote requirement in judge system prompt | ✅ spirit |
| Ungraded excluded from denominator | judge/report | `unavailable` filtered before compose and adoption | ✅ |

## 5. Library / memory

| Capability | harness2 | pi-harness2 |
|---|---|---|
| Library layout | per-run, per-domain, per-mode: `<run-tag>/<mode>/<domain>/harnesses/<task>/` | `<stateDir>/library/<taskSlug>/` persistent across runs | ⚠️ different scoping (TS keeps history forever; PY starts each sweep empty) |
| Continual-learning discipline (`retain` prior tasks only) | ✅ `run_domain` retains `task_ids[:i-1]` | N/A (single-task runs) | ➖ |
| Entry record + index | EXPERIENCE.md + INDEX.md rebuilt from disk | entry.json + index.md (`rebuildIndex` explicit) | ✅ |
| Grader-verdict checks before storing | ✅ | ➖ N/A | ➖ |

## 6. Scheduling, identity, resume (harness2-only subsystems)

| Capability | harness2 | pi-harness2 |
|---|---|---|
| Driver layer: `run_task` / `run_domain` / `run_sweep` over seeded task streams | `core/schedule.py` (918 lines) | single `runHarness` invocation | ❌ (➖ mostly out of scope for one-task-at-a-time pi use) |
| Run namespaces `<bench>-<substrate>-<mode><k>[-s<seed>][-<tag>]` | ✅ | `runs/<taskSlug>/<runId>` grouping | ⚠️ simpler |
| Trial identity markers (`.adapt_complete`, harness + inputs fingerprints, reuse checks, `why_not`) | `core/runmark.py` | `runmark.ts` parity helper port is kept + tested; runs archive under `runs/<slug>/<runId>` instead of reusing rollouts | ⚠️ by design |
| Summary resume with task-input-change invalidation | `schedule._resume` | `h2:report` degrades to ledger tail | ❌ |
| Pre-flight readiness checks | `preflight.py` + `harness2-check` | none (fails at first channel call) | ❌ |
| Demo / sweep / judge / setup / bridge CLIs | 7 console scripts | none (pi commands instead) | ➖ by design |

## 7. Benchmarks & executors (declared non-goals)

- ❌ Benchmark adapters: JobBench (1184), LAB (1025), WorkBuddy-Bench (1029 + 577 wb_render).
- ❌ Solver substrates: OpenCode (397), Codex (480), install modes, dependency pinning (`install.py`).
- ➖ All explicitly out of scope in the ODD; the generic LLM judge replaces grader verdicts.

## 8. pi-harness2-only (beyond harness2)

| Feature | Notes |
|---|---|
| The pi substrate itself | `PI_SURFACE`, staging to `.agents/skills/`, verified `pi --print` argv contract (pi 1.3.0) — harness2 ships no pi substrate |
| `h2:adopt` with one-time backup (`harness.bak-<runid>`) | harness2 adopts automatically via selection; pi puts a human gate here |
| `h2:status`, `h2:publish` (OKF-frontmatter lesson publishing with trust tiers) | publishing + `emitLesson` frontmatter has no harness2 counterpart |
| `h2_run` model-callable tool | harness2 is CLI-only |
| Persistent cross-run library keyed by task slug | harness2 libraries are deliberately per-sweep |

## 9. Known doc drift

- `tree.ts` says `PI_SURFACE` "mirrors the verified pi surface in substrate/pi.py" — no
  such file exists in `../harness2` (its substrates are opencode/codex). The reference is
  to the harness2-pi fork upstream (`~/projects/harness2-pi/upstream`, branch
  `feat/pi-substrate`, per the ODD). Worth rewording before someone goes looking.

## 10. Recommendations (highest value first, if closing gaps matters)

1. **Probe the composed final tree** (1 extra probe) — closes the open loop; today the
   tree a user adopts has never been executed.
2. **Add a base-rollout contrast**: run the unmodified harness once and feed that
   trajectory to every proposal (harness2's core behavioral-contrast ingredient).
3. Optional: runmark-style completion markers if runs ever get long enough to need resume.
4. Optional: adapter-level budget identity check (`Ledger.assertIdentity` is a parity
   helper; the pi method's stage ledger is written directly).
5. **Enforce a probe sandbox by default** (OS/container confinement): `H2_PROBE_SANDBOX`
   wraps probe spawns when configured, but without it probes still run model-authored
   content with `--approve` under the user account.

Keep as documented divergences (do not "fix"): single composition, no selection phase,
LLM judge, persistent library, no benchmarks.
