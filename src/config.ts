/** Configuration for the harness² surface: fixed defaults, optionally overlaid by
 * <stateDir>/config.json, then by H2_* environment variables (env wins). Invalid values
 * always throw with the offending source named, so a bad key can never silently become a
 * zero or fall back to a default the user did not choose. */

import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Method constants. */
export const TRANSPORT_ATTEMPTS = 2;
export const PROPOSER_CONCURRENCY = 2;

/** Built-in Linux sandbox profile used by `H2_PROBE_SANDBOX=auto`: bubblewrap with a
 * read-only host root, a writable bind of the staged workspace, and no network. */
export const BWRAP_SANDBOX: readonly string[] = [
  "bwrap",
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--bind",
  "{workspace}",
  "{workspace}",
  "--chdir",
  "{workspace}",
  "--unshare-net",
  "--die-with-parent",
  "--",
];

/** Upper bound on the recursion budget k: a run makes O(k) real model calls, so an
 * unbounded k is a cost/DoS lever (especially from the model-callable h2_run tool). */
export const MAX_K = 16;

/** Environment variables safe to pass to a child pi session by default. Everything else
 * is dropped (allowlist, never a denylist): provider credentials are re-added per model
 * via providerKeys. This prevents arbitrary host secrets (CI tokens, cloud keys, SSH
 * agent sockets, custom tokens) from leaking into a process that executes model output. */
export const CHILD_ENV_ALLOW: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "PI_CODING_AGENT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
]);

/** Provider credentials kept for a model prefix when spawning a child session. */
const PROVIDER_KEYS: Record<string, readonly string[]> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"],
  google: ["GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
  "amazon-bedrock": [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
  ],
};

/** Build a child-process environment from an ALLOWLIST of safe names plus the explicit
 * per-call `keep` list (provider keys for the chosen model). Never pass arbitrary host
 * environment variables to a process that runs model-generated content. */
export function scrubEnv(
  baseEnv: Record<string, string | undefined> | undefined = undefined,
  opts: { keep?: readonly string[] } = {},
): Record<string, string> {
  const src = baseEnv ?? process.env;
  const allow = new Set<string>([...CHILD_ENV_ALLOW, ...(opts.keep ?? [])]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined && allow.has(k)) out[k] = v;
  }
  return out;
}

/** The scrubbed credentials a provider-prefixed model needs (config.py provider_keys). */
export function providerKeys(model: string): readonly string[] {
  return PROVIDER_KEYS[model.split("/", 1)[0] ?? ""] ?? [];
}

/** Security knobs that are env-only: a repo-local config.json must never be able to
 * disable the probe sandbox, enable model-initiated runs, or lift the cost ceiling. */
export const SECURITY_DEFAULTS = {
  probeSandbox: [] as string[],
  allowUnsandboxedProbes: false,
  allowModelRuns: false,
  maxCostUsd: null as number | null,
  probeCostEstimateUsd: 1 as number,
};

export type EnvOnlyKey = keyof typeof SECURITY_DEFAULTS;

/** The tunable subset of HarnessConfig, written verbatim as the h2:init seed config.json.
 * stateDir is positional (where the config lives) and never appears in the file. */
export const CONFIG_DEFAULTS: Omit<HarnessConfig, "stateDir" | EnvOnlyKey> = {
  channelModel: "",
  solverModel: "",
  k: 1,
  mode: "parallel",
  wallSeconds: 900,
  piBin: "pi",
  domain: "general",
  seed: null,
  tag: "",
};

/** Default state root: <cwd>/.harness2. */
export const DEFAULT_STATE_DIR = join(process.cwd(), ".harness2");

/** Default publish target directory (relative to the working directory). */
export const DEFAULT_DOCS_DIR = "docs";

/** Effective docsDir for h2:publish: an explicit publish.docsDir (file or H2_DOCS_DIR),
 * else DEFAULT_DOCS_DIR. The only consumer of the publish block. */
export function resolveDocsDir(config: HarnessConfig): string {
  return config.publish?.docsDir ?? DEFAULT_DOCS_DIR;
}

export interface HarnessConfig {
  /** State root: harness/, runs/, library/, ledger.jsonl and config.json live here. */
  stateDir: string;
  /** Model pattern for channel calls; "" means pi's configured default. */
  channelModel: string;
  /** Reserved for a future solver lane; "" means pi's configured default. */
  solverModel: string;
  /** Slots per lens (parallel) or steps (sequential). */
  k: number;
  /** Candidate strategy: width (parallel) or depth (sequential). */
  mode: "parallel" | "sequential";
  /** Wall budget per channel call, in seconds. */
  wallSeconds: number;
  /** pi binary invoked for channel calls and probes. */
  piBin: string;
  /** The grouping unit tasks are organized under (library scoping, namespaces). */
  domain: string;
  /** Seeded stream shuffle for multi-task runs; null is the reference order. */
  seed: number | null;
  /** Run tag; becomes a namespace path segment. */
  tag: string;
  /** Prefix argv wrapping every probe child (e.g. bwrap / firejail). User env only:
   * never read from a repo-local config.json. `{workspace}` tokens are replaced with the
   * staged probe workspace path. */
  probeSandbox: string[];
  /** Explicit opt-out for the sandbox requirement (H2_ALLOW_UNSANDBOXED_PROBES=1). */
  allowUnsandboxedProbes: boolean;
  /** Whether the model-callable h2_run tool may start runs (H2_ALLOW_MODEL_RUNS=1). */
  allowModelRuns: boolean;
  /** Hard ceiling on a single run's accumulated channel cost in USD (H2_MAX_COST_USD);
   * null means no ceiling. */
  maxCostUsd: number | null;
  /** Reserved headroom (USD) checked before starting a probe so concurrent probes cannot
   * blow past maxCostUsd unnoticed (H2_PROBE_COST_ESTIMATE_USD, default 1). */
  probeCostEstimateUsd: number;
  /** Optional publish settings. h2:publish is the ONLY feature allowed to write outside
   * the state directory, and only when that command runs; docsDir defaults to
   * DEFAULT_DOCS_DIR when absent. Kept out of CONFIG_DEFAULTS, so the seeded config.json
   * carries no docs-write path until the user opts in. */
  publish?: { docsDir?: string };
}

function fail(source: string, key: string, value: unknown, want: string): Error {
  return new Error(`${source}: ${key} is ${JSON.stringify(value)}; want ${want}`);
}

function asString(source: string, key: string, value: unknown): string {
  if (typeof value !== "string") throw fail(source, key, value, "a string");
  return value;
}

function asPositiveInt(source: string, key: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw fail(source, key, value, "an integer > 0");
  }
  return value;
}

function asK(source: string, key: string, value: unknown): number {
  const n = asPositiveInt(source, key, value);
  if (n > MAX_K) throw fail(source, key, value, `an integer in 1..${MAX_K}`);
  return n;
}

function asKEnv(source: string, key: string, raw: unknown): number {
  const n = Number(raw);
  if (typeof raw !== "string" || raw.trim() === "" || !Number.isInteger(n) || n <= 0) {
    throw fail(source, key, raw, "an integer > 0");
  }
  if (n > MAX_K) throw fail(source, key, raw, `an integer in 1..${MAX_K}`);
  return n;
}

/** A repo-local config.json is untrusted input: piBin must name an executable on PATH,
 * never a path controlled by the repository (which would be arbitrary code execution). */
function asPiBinFile(source: string, key: string, value: unknown): string {
  const s = asString(source, key, value);
  if (s === "" || s.trim() !== s || s.includes("\0") || /[\\/]/.test(s) || s === "." || s === "..") {
    throw fail(source, key, value, "a bare executable name on PATH (no path separators)");
  }
  return s;
}

function asPiBinEnv(source: string, key: string, raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "" || raw.includes("\0")) {
    throw fail(source, key, raw, "a non-empty executable name or path");
  }
  return raw;
}

function asPositiveNumber(source: string, key: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw fail(source, key, value, "a finite number > 0");
  }
  return value;
}

function asMode(source: string, key: string, value: unknown): "parallel" | "sequential" {
  if (value !== "parallel" && value !== "sequential") {
    throw fail(source, key, value, '"parallel" or "sequential"');
  }
  return value;
}

function asDocsDir(source: string, key: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw fail(source, key, value, "a non-empty string");
  }
  if (value.includes("\0") || value.split(/[\\/]/).includes("..")) {
    throw fail(source, key, value, "a path without '..' segments");
  }
  return value;
}

/** Repo-local publish.docsDir: must be a relative path under the working directory, so a
 * committed config cannot direct writes to an absolute host path. */
function asDocsDirFile(source: string, key: string, value: unknown): string {
  const s = asDocsDir(source, key, value);
  if (isAbsolute(s) || /^[A-Za-z]:/.test(s) || s.startsWith("\\")) {
    throw fail(source, key, value, "a relative path (set H2_DOCS_DIR for absolute paths)");
  }
  return s;
}

function asPublish(source: string, key: string, value: unknown): { docsDir?: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw fail(source, key, value, "an object with an optional docsDir");
  }
  const docsDir = (value as Record<string, unknown>)["docsDir"];
  if (docsDir === undefined) return {};
  return { docsDir: asDocsDirFile(source, `${key}.docsDir`, docsDir) };
}

type Validator<T> = (source: string, key: string, value: unknown) => T;

type KnownValue =
  | string
  | number
  | boolean
  | "parallel"
  | "sequential"
  | { docsDir?: string }
  | string[]
  | null;

const FILE_KEYS: Record<string, Validator<KnownValue>> = {
  channelModel: asString,
  solverModel: asString,
  k: asK,
  mode: asMode,
  wallSeconds: asPositiveNumber,
  piBin: asPiBinFile,
  domain: asString,
  seed: asSeed,
  tag: asTag,
  publish: asPublish,
};

const ENV_KEYS: Record<string, (source: string, key: string, raw: string) => KnownValue> = {
  H2_CHANNEL_MODEL: asString,
  H2_SOLVER_MODEL: asString,
  H2_PI_BIN: asPiBinEnv,
  H2_DOMAIN: asString,
  H2_TAG: asTag,
  // Numeric env validators parse the raw string themselves so failures name the exact
  // bytes the user wrote, never a derived NaN or 0.
  H2_K: asKEnv,
  H2_MODE: asMode,
  H2_SEED: (source, key, raw) => {
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isInteger(n) || n < 0) {
      throw fail(source, key, raw, "a non-negative integer");
    }
    return n;
  },
  H2_WALL_SECONDS: (source, key, raw) => {
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || n <= 0) {
      throw fail(source, key, raw, "a finite number > 0");
    }
    return n;
  },
  H2_DOCS_DIR: (source, key, raw) => ({ docsDir: asDocsDir(source, key, raw as string) }),
  H2_PROBE_SANDBOX: (source, key, raw) => {
    if (raw === "auto") return [...BWRAP_SANDBOX];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw fail(
        source,
        key,
        raw,
        'a JSON array of argv tokens or "auto", e.g. ["bwrap","--","{workspace}"]',
      );
    }
    if (!Array.isArray(parsed) || parsed.some((t) => typeof t !== "string" || t === "" || t.includes("\0"))) {
      throw fail(source, key, raw, "a JSON array of non-empty strings without NUL");
    }
    return parsed as string[];
  },
  H2_ALLOW_UNSANDBOXED_PROBES: asBoolEnv,
  H2_ALLOW_MODEL_RUNS: asBoolEnv,
  H2_MAX_COST_USD: (source, key, raw) => {
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || n <= 0) {
      throw fail(source, key, raw, "a finite number > 0");
    }
    return n;
  },
  H2_PROBE_COST_ESTIMATE_USD: (source, key, raw) => {
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || n < 0) {
      throw fail(source, key, raw, "a finite number >= 0");
    }
    return n;
  },
};

function asBoolEnv(source: string, key: string, raw: string): boolean {
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw fail(source, key, raw, '"1"/"true" or "0"/"false"');
}

function asSeed(source: string, key: string, value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw fail(source, key, value, "null or a non-negative integer");
  }
  return value;
}

/** A tag becomes a path segment: shape-checked like validate_tag, minus the seed-spell
 * collision rule which the namespace builder enforces. */
function asTag(source: string, key: string, value: unknown): string {
  if (typeof value !== "string") throw fail(source, key, value, "a string");
  if (value === "") return value;
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(value)) {
    throw fail(source, key, value, "[A-Za-z0-9_.-] with no leading '-' and no '/'");
  }
  if (/^s\d+(-|$)/.test(value)) {
    throw fail(
      source,
      key,
      value,
      "a tag that does not spell a seed segment (pass seed instead)",
    );
  }
  return value;
}

/** Load the effective configuration for one state directory: defaults, then config.json,
 * then env. Unknown config.json keys are ignored (forward compatibility); known keys with
 * invalid values throw, naming the file or variable at fault. */
export function loadConfig(stateDir: string = DEFAULT_STATE_DIR): HarnessConfig {
  const values: Omit<HarnessConfig, "stateDir"> = { ...CONFIG_DEFAULTS, ...SECURITY_DEFAULTS };
  const path = join(stateDir, "config.json");
  let rawFile: string;
  try {
    rawFile = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    rawFile = "";
  }
  if (rawFile !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawFile);
    } catch (e) {
      throw new Error(`${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${path} must contain one JSON object of config keys`);
    }
    const obj = parsed as Record<string, unknown>;
    for (const [key, validate] of Object.entries(FILE_KEYS)) {
      if (key in obj) {
        (values as Record<string, unknown>)[key] = validate(path, key, obj[key]);
      }
    }
  }
  for (const [key, validate] of Object.entries(ENV_KEYS)) {
    const raw = process.env[key];
    if (raw !== undefined) {
      (values as Record<string, unknown>)[ENV_TO_CONFIG[key]!] = validate(`env ${key}`, key, raw);
    }
  }
  return { stateDir, ...values };
}

const ENV_TO_CONFIG: Record<string, keyof Omit<HarnessConfig, "stateDir">> = {
  H2_CHANNEL_MODEL: "channelModel",
  H2_SOLVER_MODEL: "solverModel",
  H2_PI_BIN: "piBin",
  H2_K: "k",
  H2_MODE: "mode",
  H2_SEED: "seed",
  H2_DOMAIN: "domain",
  H2_TAG: "tag",
  H2_WALL_SECONDS: "wallSeconds",
  H2_DOCS_DIR: "publish",
  H2_PROBE_SANDBOX: "probeSandbox",
  H2_ALLOW_UNSANDBOXED_PROBES: "allowUnsandboxedProbes",
  H2_ALLOW_MODEL_RUNS: "allowModelRuns",
  H2_MAX_COST_USD: "maxCostUsd",
  H2_PROBE_COST_ESTIMATE_USD: "probeCostEstimateUsd",
};
