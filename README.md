# pi-harness2

The harness² method as a native pi package: instead of hand-tuning your agent's harness
(system prompt, guardrails, skills, memory), the package runs a propose → probe → compose
loop that adapts the harness for a task, remembers what worked, and lets you adopt the
result with one command.

**Full guide with a worked use case: [docs/GUIDE.md](docs/GUIDE.md).**
**Using it together with Gentle AI: [docs/GENTLE-AI.md](docs/GENTLE-AI.md).**
**Publishing lessons for okf_god (OKF): [docs/INTEGRATION-OKF.md](docs/INTEGRATION-OKF.md).**

- **Propose** — candidate edits to the harness tree, from two lenses (general and
  task-domain).
- **Probe** — each candidate runs headlessly on your task in a throwaway workspace.
- **Compose** — the judged candidates are anonymized and merged into one final tree.
- **Remember** — distilled lessons are stored in a per-task library for future runs.

## Install

```bash
# from npm (latest published version)
pi install npm:pi-harness2
# or pinned to an exact version
pi install npm:pi-harness2@0.1.0

# from GitHub (default branch)
pi install https://github.com/nsanta/pi-harness2
# or pinned to a tag/commit via the git scheme
pi install git:github.com/nsanta/pi-harness2@<ref>

# for development: from a local checkout (loaded in place, not copied)
pi install ./pi-harness2
```

Requires pi (the `pi` binary on PATH) and Node >= 22. Zero runtime dependencies. The
package is published as [`pi-harness2`](https://www.npmjs.com/package/pi-harness2); add
`--local`/`-l` to `pi install` to record the package in the project's `.pi/settings.json`
instead of your personal settings.

## Quickstart

```bash
/h2:init                       # seed .harness2/ with the starter harness + config
/h2:run "fix the flaky login test" --k 1    # one parallel round (model calls cost money)
/h2:adopt r-20251020-cafe      # make the run's final tree the live harness (backup kept)
/h2:status                     # ledger tail + library size
```

`h2:report [runid]` (re)writes `runs/<runid>/report.md`. The model can call the `h2_run`
tool directly with `{task, k?, mode?}` only when `H2_ALLOW_MODEL_RUNS=1` is set; by
default runs are user-initiated via `/h2:run`.

## State layout

Everything lives under `.harness2/` (default; see Configuration):

```
.harness2/
  config.json        # optional settings file
  harness/           # the live harness tree (systemprompt.md, guardrails.md, skills/, …)
  harness.bak-<id>/  # one-time pre-adopt backup of the previous tree
  ledger.jsonl       # one JSON line per run stage (audit trail, with runId)
  runs/<slug>/<runid>/ # stream.jsonl, trajectory.md, final/, report.md, stages.json
  library/<slug>/    # adopted tree snapshot + lessons.md + entry.json per task
```

## Configuration

`<stateDir>/config.json` (partial merges over defaults), then `H2_*` env vars win.
Invalid values fail loudly with the offending key or variable named.

| Key | Env | Default | Meaning |
| --- | --- | --- | --- |
| `channelModel` | `H2_CHANNEL_MODEL` | `""` (pi default) | Model pattern for propose/compose |
| `solverModel` | `H2_SOLVER_MODEL` | `""` (pi default) | Reserved for a future solver lane |
| `k` | `H2_K` | `1` | Slots per lens (parallel) or steps (sequential), integer > 0 |
| `mode` | `H2_MODE` | `parallel` | `parallel` (width) or `sequential` (depth) |
| `wallSeconds` | `H2_WALL_SECONDS` | `900` | Wall budget per channel call, seconds |
| `piBin` | `H2_PI_BIN` | `pi` | pi binary used for probes and channel calls |
| *(env only)* | `H2_PROBE_SANDBOX` | `[]` | JSON argv prefix wrapping every probe (see Security notes) |
| *(env only)* | `H2_ALLOW_UNSANDBOXED_PROBES` | `false` | `1`/`true` waives the probe sandbox requirement |
| *(env only)* | `H2_ALLOW_MODEL_RUNS` | `false` | `1`/`true` lets the model call `h2_run` |
| *(env only)* | `H2_MAX_COST_USD` | none | Per-run channel-cost ceiling in USD; stops further paid stages |
| *(env only)* | `H2_PROBE_COST_ESTIMATE_USD` | `1` | Reserved headroom checked before starting a probe (prevents concurrent probes overshooting the cap) |

## Design invariants

- **Probe isolation** — candidates run in throwaway temp workspaces; the live harness is
  never touched until you adopt.
- **Anonymization** — the composer sees `candidate-1..n`, never lens labels; judgement
  cannot leak into composition.
- **Unavailable ≠ zero** — a failed or unjudgeable candidate is excluded from composition
  and best-so-far, never scored as 0. A failed reflection never fails a run.
- **Leak guard** — task-facing prompts never name the method's machinery; evidence flows
  one way (trajectory → judge/composer).
- **Deterministic reports** — `renderRunReport` is a pure function of stages + result; no
  timestamps are injected.
- **Adopt is explicit and reversible** — the previous tree is backed up once at
  `harness.bak-<runid>` before replacement.

## Security notes

- **Child environment is allowlisted** — channel calls and probes receive only safe shell
  variables plus the provider credentials for the chosen model (`CHILD_ENV_ALLOW`); other
  host secrets are dropped.
- **Run references and publish targets are contained** — `h2:adopt`, `h2:report` and
  `h2:publish` reject path-separator/traversal references; the publish target is proven
  under the resolved `docsDir`, and `docsDir` rejects `..` segments.
- **Repo config cannot select a path executable** — `<stateDir>/config.json` accepts only a
  bare `piBin` name on `PATH`; absolute paths are honored only via the user-controlled
  `H2_PI_BIN` environment variable.
- **Probe sandbox wrapper** — set `H2_PROBE_SANDBOX` to a JSON argv prefix (user env only,
  never repo `config.json`); every probe child is spawned behind it and `{workspace}` tokens
  are replaced with the staged workspace path. Example (bubblewrap):
  `H2_PROBE_SANDBOX='["bwrap","--ro-bind","/","/","--bind","{workspace}","{workspace}","--chdir","{workspace}","--unshare-net","--die-with-parent","--"]'`.
  `H2_PROBE_SANDBOX=auto` selects the built-in bubblewrap profile (read-only host root,
  writable workspace bind, no network).
- **Probes are refused without a sandbox** — `runProbe` fails unless `H2_PROBE_SANDBOX` is
  configured or `H2_ALLOW_UNSANDBOXED_PROBES=1` explicitly waives the requirement. A probe
  runs model-authored scripts with `--approve`, so use a real sandbox/container for
  untrusted tasks or repositories.
- **Security knobs are env-only** — `H2_PROBE_SANDBOX`, `H2_ALLOW_UNSANDBOXED_PROBES`,
  `H2_ALLOW_MODEL_RUNS` and `H2_MAX_COST_USD` are never read from a repo-local
  `config.json`.
- **State is owner-only and symlink-safe** — state directories are created `0700`, state
  files `0600` and reports/stages are written atomically; state paths refuse symlink
  components; stale `.staging-*` / `.harness-retired-*` directories are swept on init/run.
- **Budget ceiling** — `H2_MAX_COST_USD` bounds channel spend per run and skips further
  paid stages (probe/judge/compose/reflect) once reached.

## Honest limitations

- **c5 subagents are stubbed** — the tree carries `sub_agents/README.md` prose only.
- **c8 candidate extensions are staged but not loaded during probes** — probes run with
  `--no-extensions`, so extension levers are proposed, never measured.
- **No benchmark adapters** — judgement is an LLM rubric judge, not a grader; scores are
  opinions with evidence, not measurements.
- **Model cost** — every `h2:run` makes real channel calls (propose, judge, compose,
  reflect per candidate); `--k` multiplies it. Set `H2_MAX_COST_USD` to cap a run.
- Fingerprints are sha256 and not comparable with the Python core's sha1 digests.

## Attribution

The harness\xc2\xb2 method implemented here originates from
[google-research/harness2](https://github.com/google-research/harness2) (Apache-2.0).
This package is an independent TypeScript implementation for the pi coding agent; the
OKF bridge publishes to the format consumed by [okf-god](https://github.com/nsanta/okf-god).
