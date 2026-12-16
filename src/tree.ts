/** The c1..c8 component tree: read, validate, write, diff — parametrised by SurfaceSpec.
 *
 * Everything that differs between agent frameworks is data on the spec; the shared logic
 * exists once (port of core/tree.py, extended with the pi surface). The edit contract is
 * omitted-is-inherited: a proposal emits only what it changes, and a key emitted as "" is
 * a deletion. PI_SURFACE mirrors the verified pi headless contract — filenames, caps, and
 * rules are a compatibility contract of the harness² method, not a style choice.
 *
 * Membership rule (isAllowed): only always-on files, the hooks file, skills and their
 * scripts, sub_agents/<name>/AGENT.md, scripts/<name>.py and plugin files are editable.
 * README stubs are seeds for the proposer, never part of a read-back tree. */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { SurfaceSpec, Tree } from "./types.ts";

export const RESERVED_SCRIPTS = new Set(["read_doc.py", "pack.py", "unpack.py"]);

const _NAME = "[a-z0-9][a-z0-9_\\-]*";

/** Cached per-surface regexes (core/tree.py _res/_rx). */
const rxCache = new Map<string, Record<string, RegExp>>();
function rx(surface: SurfaceSpec): Record<string, RegExp> {
  const key = `${surface.name}\u0000${surface.skillDir}\u0000${surface.pluginDir ?? ""}`;
  const hit = rxCache.get(key);
  if (hit) return hit;
  const sd = surface.skillDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const out: Record<string, RegExp> = {
    skill: new RegExp(`^${sd}/(${_NAME})/SKILL\\.md$`),
    skillScript: new RegExp(`^${sd}/${_NAME}/scripts/[A-Za-z0-9_.\\-]+$`),
    subagent: new RegExp(`^sub_agents/(${_NAME})/AGENT\\.md$`),
    script: new RegExp(`^scripts/[a-z0-9_][a-z0-9_]*\\.py$`),
    scriptRef: new RegExp(`(?:python3?\\s+)((?:${sd}/[\\w\\-]+/)?scripts/[\\w.\\-]+\\.py)`, "g"),
  };
  if (surface.pluginDir !== null) {
    const pd = surface.pluginDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out.plugin = new RegExp(`^${pd}/(${_NAME})\\.ts$`);
  }
  rxCache.set(key, out);
  return out;
}

export const PI_SURFACE: SurfaceSpec = {
  name: "pi",
  alwaysOn: [
    "systemprompt.md",
    "guardrails.md",
    "LongTermMEMORY.md",
    "tool_descriptions/tool_guidance.md",
  ],
  alwaysOnMax: 24000,
  alwaysOnCapReason:
    "every token here competes with the agent's own output budget: each staged file " +
    "rides in the system prompt via a --append-system-prompt flag",
  skillDir: "skills",
  skillNameRule: "must_match",
  triggerHint:
    "Fix it by adding a trigger line naming `{name}` to systemprompt.md or guardrails.md, " +
    'e.g. "When <the situation this skill handles>, load the `{name}` skill."',
  autotriggerFile: "guardrails.md",
  triggerLine: "- When {desc}, load the `{name}` skill.\n",
  subagentRequiresMode: false,
  pluginDir: ".pi/extensions",
  hooksFile: null,
  hookEvents: [],
  compileSkillScripts: false,
  rejectEmptyAlwaysOn: false,
  stubs: [
    [
      "scripts/README.md",
      "<!-- c7: deterministic helpers, run as `python3 scripts/<name>.py`. " +
        "Add one by emitting scripts/<name>.py. -->\n",
    ],
    [
      "sub_agents/README.md",
      "<!-- c5: delegated subagents defined as pi agent definitions, each running in " +
        "its OWN context. Add one as sub_agents/<name>/AGENT.md with frontmatter " +
        "`description:`. -->\n",
    ],
    [
      ".pi/extensions/README.md",
      "<!-- c8: pi extensions, loaded from .pi/extensions or with `pi -e <path>`. Acts " +
        "INSIDE the tool loop -- the only lever that can enforce something the model " +
        "cannot skip. Add one as .pi/extensions/<name>.ts. -->\n",
    ],
    [
      "skills/README.md",
      "<!-- c6: reusable workflows pi loads on demand. Add one as " +
        "skills/<name>/SKILL.md with frontmatter `name:` matching the directory and a " +
        "`description:`; the staged workspace discovers them at " +
        ".agents/skills/<name>/SKILL.md. -->\n",
    ],
  ],
};

/** Normalise a relative path, rejecting escapes before it is ever joined to a directory.
 * Backslashes count as separators; absolute paths and any ".." segment raise. */
export function normalizeRel(rel: string): string {
  let r = rel.replace(/\\/g, "/").trim();
  if (r.startsWith("/") || r.split("/").includes("..")) {
    throw new Error(`path escapes the harness: ${rel}`);
  }
  while (r.startsWith("./")) r = r.slice(2);
  return r.replace(/^\/+/, "").replace(/\/+$/, "");
}

/** Whether this path is on the editable surface. A predicate: it never raises. */
export function isAllowed(surface: SurfaceSpec, rel: string): boolean {
  let norm: string;
  try {
    norm = normalizeRel(rel);
  } catch {
    return false;
  }
  if (surface.alwaysOn.includes(norm)) return true;
  if (surface.hooksFile !== null && norm === surface.hooksFile) return true;
  const r = rx(surface);
  return (
    r.skill.test(norm) ||
    r.skillScript.test(norm) ||
    r.subagent.test(norm) ||
    r.script.test(norm) ||
    ("plugin" in r && r.plugin!.test(norm))
  );
}

export function skillNames(surface: SurfaceSpec, tree: Tree): string[] {
  const re = rx(surface).skill;
  return sortedUnique(
    Object.keys(tree)
      .map((rel) => re.exec(rel)?.[1])
      .filter((n): n is string => n !== undefined && n !== null),
  );
}

export function subagentNames(surface: SurfaceSpec, tree: Tree): string[] {
  const re = rx(surface).subagent;
  return sortedUnique(
    Object.keys(tree)
      .map((rel) => re.exec(rel)?.[1])
      .filter((n): n is string => n !== undefined && n !== null),
  );
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function stubPaths(surface: SurfaceSpec): Set<string> {
  return new Set(surface.stubs.map(([rel]) => rel));
}

/** rel -> content for every file ON THE EDITABLE SURFACE under dir, README stubs excluded.
 * Pass `rejected` to collect paths that exist on disk but are off the surface. */
export function readTree(surface: SurfaceSpec, dir: string, rejected?: string[]): Tree {
  const out: Tree = {};
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return out;
  const stubs = stubPaths(surface);
  const walk = (abs: string): void => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const child = join(abs, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__") continue;
        walk(child);
      } else if (entry.isFile()) {
        const rel = relative(dir, child).split(sep).join("/");
        if (stubs.has(rel)) continue;
        if (!isAllowed(surface, rel)) {
          rejected?.push(rel);
          continue;
        }
        out[rel] = readFileSync(child, "utf8");
      }
    }
  };
  walk(dir);
  return out;
}

/** rel -> content for every regular file under dir, read as UTF-8 — no surface filter.
 * For backups and verbatim captures; the editable tree goes through readTree. */
export function readDirAll(dir: string): Tree {
  const out: Tree = {};
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return out;
  const walk = (abs: string): void => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const child = join(abs, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile())
        out[relative(dir, child).split(sep).join("/")] = readFileSync(child, "utf8");
    }
  };
  walk(dir);
  return out;
}

/** Whether dir holds a tree at all: a directory with any always-on file present. */
export function isTree(surface: SurfaceSpec, dir: string): boolean {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
  return surface.alwaysOn.some((a) => statSync(join(dir, a), { throwIfNoEntry: false })?.isFile());
}

/** Materialise an exact editable tree at dest (core/tree.py write_tree): editable files
 * already there are removed first, always-on files always exist afterwards (empty when
 * absent from the tree), stubs are re-seeded, and files outside the editable surface are
 * preserved. Full trees carry "" for genuinely empty files (readTree round-trips them);
 * the ""-as-deletion marker of the edit contract is resolved by applyEdits BEFORE a tree
 * reaches here, so deleted files are simply absent from the entries. */
export function writeTree(
  surface: SurfaceSpec,
  tree: Tree,
  dest: string,
  opts: { stubs?: boolean } = {},
): string {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  const stubs = stubPaths(surface);
  const withStubs = opts.stubs ?? true;
  // Unlink every editable or stub file already present, at any depth, so the result is an
  // EXACT tree: stale skills from a previous tree must not survive (write_tree contract).
  const unlinkWalk = (abs: string): void => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      b.name.localeCompare(a.name),
    );
    for (const entry of entries) {
      const child = join(abs, entry.name);
      if (entry.isDirectory()) unlinkWalk(child);
      else if (entry.isFile()) {
        const rel = relative(dest, child).split(sep).join("/");
        if (isAllowed(surface, rel) || stubs.has(rel)) rmSync(child);
      }
    }
  };
  unlinkWalk(dest);
  for (const a of surface.alwaysOn) {
    const p = join(dest, a);
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    if (!(a in tree) && !existsSync(p)) writeFileSync(p, "", { encoding: "utf8", mode: 0o600 });
  }
  for (const [rel, content] of Object.entries(tree)) {
    const p = join(dest, ...normalizeRel(rel).split("/"));
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    writeFileSync(p, content ?? "", { encoding: "utf8", mode: 0o600 });
  }
  if (withStubs) {
    for (const [rel, body] of surface.stubs) {
      const p = join(dest, ...rel.split("/"));
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      if (!existsSync(p)) writeFileSync(p, body, { encoding: "utf8", mode: 0o600 });
    }
  }
  return dest;
}

/** Write every tree entry as a real file, INCLUDING empty ones — unlike writeTree, whose
 * ""-is-deletion contract must not apply to backups and seeds. No surface filter. */
export function writeFilesTree(tree: Tree, dest: string): void {
  for (const [rel, content] of Object.entries(tree)) {
    const target = join(dest, ...normalizeRel(rel).split("/"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
  }
}

export function alwaysOnText(surface: SurfaceSpec, tree: Tree): string {
  return surface.alwaysOn.map((a) => tree[a] ?? "").join("\n\n");
}

/** Give every skill a trigger line in always-on text; return the names repaired
 * (core/tree.py autotrigger). A line that would push the body over the cap is skipped. */
export function autotrigger(
  surface: SurfaceSpec,
  tree: Tree,
  opts: { alwaysOnMax?: number } = {},
): string[] {
  const cap = opts.alwaysOnMax ?? surface.alwaysOnMax;
  const fixed: string[] = [];
  for (const name of skillNames(surface, tree)) {
    if (alwaysOnText(surface, tree).includes(name)) continue;
    const fm = (tree[`${surface.skillDir}/${name}/SKILL.md`] ?? "").slice(0, 600);
    const m = fm.match(/^description:\s*(.+)$/m);
    const desc = (m ? m[1]!.trim().replace(/\.$/, "") : "") || `the ${name} workflow applies`;
    const line = surface.triggerLine.replace("{name}", name).replace("{desc}", desc);
    if (alwaysOnText(surface, tree).length + line.length + 2 > cap) continue;
    const cur = tree[surface.autotriggerFile] ?? "";
    tree[surface.autotriggerFile] = cur.trim() ? `${cur.replace(/\s+$/, "")}\n${line}` : line;
    fixed.push(name);
  }
  return fixed;
}

/** Validate the hooks file against the schema the framework dispatches (core/tree.py
 * checkHooks); a malformed one never fires rather than erroring, so the shape is enforced
 * where the proposer sees it. Inactive on the pi surface (hooksFile null). */
export function checkHooks(surface: SurfaceSpec, src: string, errs: string[]): void {
  const hf = surface.hooksFile;
  if (hf === null) return;
  let doc: unknown;
  try {
    doc = JSON.parse(src);
  } catch (e) {
    errs.push(`${hf} is not valid JSON: ${(e as Error).message}`);
    return;
  }
  const hooks =
    typeof doc === "object" && doc !== null && !Array.isArray(doc)
      ? (doc as Record<string, unknown>)["hooks"]
      : undefined;
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks) || !Object.keys(hooks).length) {
    errs.push(`${hf} needs a top-level {"hooks": {"<Event>": [...]}} object`);
    return;
  }
  const events = surface.hookEvents ?? [];
  for (const [event, entries] of Object.entries(hooks as Record<string, unknown>)) {
    if (!events.includes(event)) {
      errs.push(
        `${hf}: unknown event ${JSON.stringify(event)}; the framework dispatches ` +
          `${[...events].sort().join(", ")} (PascalCase)`,
      );
      continue;
    }
    if (!Array.isArray(entries)) {
      errs.push(`${hf}: ${event} must map to a LIST of matcher entries`);
      continue;
    }
    entries.forEach((entry, i) => {
      const e = entry as Record<string, unknown> | null;
      const hooksList = e !== null && typeof e === "object" ? e["hooks"] : undefined;
      if (!Array.isArray(hooksList)) {
        errs.push(`${hf}: ${event}[${i}] needs a \`hooks\` list`);
        return;
      }
      for (const h of hooksList) {
        const hook = h as Record<string, unknown> | null;
        if (hook === null || typeof hook !== "object" || hook["type"] !== "command") {
          errs.push(
            `${hf}: ${event}[${i}] hook type must be "command" — async/prompt/agent hooks ` +
              `are skipped as 'not supported yet'`,
          );
        } else if (!String(hook["command"] ?? "").trim()) {
          errs.push(`${hf}: ${event}[${i}] has an empty \`command\``);
        }
      }
    });
  }
}

/** Scripts must at least parse: run python3's compile() over the source. Skips silently
 * when python3 is not on PATH (documented degradation — the check is best-effort off the
 * benchmark deployment). */
function pyCompiles(rel: string, src: string, errs: string[]): void {
  const probe = spawnSync("python3", ["-c", "import sys; compile(sys.stdin.read(), sys.argv[1], 'exec')", rel], {
    input: src,
    encoding: "utf8",
  });
  if (probe.error || probe.status === null) return; // python3 unavailable: skip
  if (probe.status !== 0) {
    const detail = (probe.stderr ?? "").trim().split("\n").at(-1) ?? "syntax error";
    errs.push(`${rel} does not compile: ${detail.slice(0, 160)}`);
  }
}

function checkSkills(surface: SurfaceSpec, tree: Tree, body: string, errs: string[]): string[] {
  const skills = skillNames(surface, tree);
  for (const name of skills) {
    const fm = tree[`${surface.skillDir}/${name}/SKILL.md`].slice(0, 600);
    if (!/^description:\s*\S/m.test(fm)) {
      errs.push(
        `${surface.skillDir}/${name}/SKILL.md needs a \`description:\` in its ` +
          `frontmatter, or the skill is dropped SILENTLY at load`,
      );
    }
    const mName = fm.match(/^name:\s*(\S+)\s*$/m);
    if (surface.skillNameRule === "must_match") {
      if (!(mName && mName[1] === name)) {
        errs.push(
          `${surface.skillDir}/${name}/SKILL.md needs frontmatter \`name: ${name}\` matching ` +
            `its directory (a mismatch is dropped SILENTLY at load)`,
        );
      }
    } else if (mName && mName[1] !== name) {
      errs.push(
        `${surface.skillDir}/${name}/SKILL.md frontmatter \`name: ${mName[1]}\` OVERRIDES the ` +
          `directory name at load, so every trigger line naming \`${name}\` stops matching; ` +
          `drop the \`name:\` line or make it \`name: ${name}\``,
      );
    }
    if (!body.includes(name)) {
      errs.push(
        `skill '${name}' is never named in the always-on text, so the agent will not know ` +
          `to invoke it — an untriggered skill is dead weight. ` +
          surface.triggerHint.replace("{name}", name),
      );
    }
  }
  return skills;
}

function checkSubagents(
  surface: SurfaceSpec,
  tree: Tree,
  allowSubagents: boolean,
  errs: string[],
): string[] {
  const subs = subagentNames(surface, tree);
  if (subs.length > 0 && !allowSubagents) {
    errs.push(`sub_agents are not available on this deployment: ${subs.join(", ")}`);
  }
  for (const name of subs) {
    const fm = tree[`sub_agents/${name}/AGENT.md`].slice(0, 600);
    if (surface.subagentRequiresMode && !/^mode:\s*subagent\s*$/m.test(fm)) {
      errs.push(`sub_agents/${name}/AGENT.md needs frontmatter \`mode: subagent\``);
    }
    if (!/^description:\s*\S/m.test(fm)) {
      errs.push(`sub_agents/${name}/AGENT.md needs a \`description:\``);
    }
  }
  return subs;
}

function checkScriptRefs(
  surface: SurfaceSpec,
  tree: Tree,
  r: Record<string, RegExp>,
  reservedScripts: Set<string>,
  errs: string[],
): void {
  const have = new Set(
    Object.keys(tree).filter((rel) => r.script.test(rel) || r.skillScript.test(rel)),
  );
  for (const [rel, src] of Object.entries(tree)) {
    if (!(r.skill.test(rel) || surface.alwaysOn.includes(rel))) continue;
    const refs = src.matchAll(r.scriptRef);
    for (const [, ref] of refs) {
      const base = ref.split("/").at(-1)!;
      if (reservedScripts.has(base)) continue;
      if (!have.has(ref)) {
        errs.push(`${rel} invokes \`${ref}\` but that file is not in the harness`);
      }
    }
  }
}

/** Every problem with `tree` against `surface`, each a one-line fix in harness2 voice
 * (core/tree.py validate, in list form so the proposer can feed violations back). */
export function treeProblems(
  surface: SurfaceSpec,
  tree: Tree,
  opts: { allowSubagents?: boolean; alwaysOnMax?: number; reservedScripts?: Set<string> } = {},
): string[] {
  const errs: string[] = [];
  const r = rx(surface);
  const cap = opts.alwaysOnMax ?? surface.alwaysOnMax;
  const reserved = opts.reservedScripts ?? RESERVED_SCRIPTS;
  const allowSubagents = opts.allowSubagents ?? true;
  const body = alwaysOnText(surface, tree);

  if (body.length > cap) {
    errs.push(
      `always-on content is ${body.length} chars, over the ${cap} cap; ` +
        surface.alwaysOnCapReason,
    );
  }
  if (surface.rejectEmptyAlwaysOn && !body.trim()) {
    errs.push(
      `${surface.alwaysOn[0]} is empty — it is the only always-on file on this framework, ` +
        `so an empty one is a harness that does not exist`,
    );
  }

  checkSkills(surface, tree, body, errs);
  checkSubagents(surface, tree, allowSubagents, errs);

  for (const [rel, src] of Object.entries(tree)) {
    if (
      r.script.test(rel) ||
      (surface.compileSkillScripts === true && r.skillScript.test(rel) && rel.endsWith(".py"))
    ) {
      pyCompiles(rel, src, errs);
    }
  }

  if (surface.hooksFile !== null && surface.hooksFile in tree) {
    checkHooks(surface, tree[surface.hooksFile], errs);
  }

  checkScriptRefs(surface, tree, r, reserved, errs);

  // Path escapes (absolute or any ".." segment) — rejected before any bytes are staged.
  // Off-surface keys are the JSON-edits counterpart of the harvest-time "these files are
  // off the editable surface and were not applied" rejection (core/recursion.py).
  for (const rel of Object.keys(tree).sort()) {
    try {
      normalizeRel(rel);
    } catch {
      errs.push(`path escapes the harness: ${rel}`);
      continue;
    }
    if (!isAllowed(surface, rel)) {
      errs.push(
        `${rel}: off the editable surface. Editable paths are always-on files ` +
          `(${surface.alwaysOn.join(", ")}), ${surface.skillDir}/<name>/SKILL.md plus its ` +
          `scripts/, sub_agents/<name>/AGENT.md, scripts/<name>.py` +
          (surface.pluginDir !== null ? `, ${surface.pluginDir}/<name>.ts` : "") +
          ".",
      );
      continue;
    }
    if (
      surface.pluginDir !== null &&
      rel.startsWith(`${surface.pluginDir}/`) &&
      !r.plugin!.test(rel)
    ) {
      errs.push(`${rel}: extensions must be .ts files (${surface.pluginDir}/<name>.ts)`);
    }
  }
  return errs;
}

export interface TreeCensus {
  alwaysOnChars: number;
  nFiles: number;
  skills: number;
  subAgents: number;
  scripts: number;
  plugins?: number;
  hooks?: number;
}

/** Raise unless the tree is valid; return a census of the validated tree
 * (core/tree.py validate). */
export function validateTree(
  surface: SurfaceSpec,
  tree: Tree,
  opts: { allowSubagents?: boolean; alwaysOnMax?: number; reservedScripts?: Set<string> } = {},
): TreeCensus {
  const errs = treeProblems(surface, tree, opts);
  if (errs.length > 0) {
    const err = new Error(errs.join(" | ")) as Error & { problems: string[] };
    err.name = "TreeValidationError";
    err.problems = errs;
    throw err;
  }
  const r = rx(surface);
  const census: TreeCensus = {
    alwaysOnChars: alwaysOnText(surface, tree).length,
    nFiles: Object.keys(tree).length,
    skills: skillNames(surface, tree).length,
    subAgents: subagentNames(surface, tree).length,
    scripts: Object.keys(tree).filter((rel) => r.script.test(rel)).length,
  };
  if (surface.pluginDir !== null) {
    census.plugins = Object.keys(tree).filter((rel) => r.plugin!.test(rel)).length;
  }
  if (surface.hooksFile !== null) {
    census.hooks = surface.hooksFile in tree ? 1 : 0;
  }
  return census;
}

/** Added / removed / modified between two trees, plus the always-on char delta
 * (core/tree.py diff_summary). */
export function diffSummary(
  surface: SurfaceSpec,
  before: Tree,
  after: Tree,
): { added: string[]; removed: string[]; modified: string[]; alwaysOnCharDelta: number } {
  const beforeKeys = new Set(Object.keys(before));
  const afterKeys = new Set(Object.keys(after));
  const added = [...afterKeys].filter((k) => !beforeKeys.has(k)).sort();
  const removed = [...beforeKeys].filter((k) => !afterKeys.has(k)).sort();
  const modified = [...beforeKeys]
    .filter((k) => afterKeys.has(k) && before[k] !== after[k])
    .sort();
  return {
    added,
    removed,
    modified,
    alwaysOnCharDelta: alwaysOnText(surface, after).length - alwaysOnText(surface, before).length,
  };
}

/** Pairwise line-Jaccard over candidate trees, so collapse to one body is visible
 * (core/tree.py diversity). */
export function diversity(trees: Record<string, Tree>): {
  n: number;
  nDistinct: number;
  meanLineJaccard: number;
} {
  const names = Object.keys(trees).sort();
  if (names.length < 2) {
    return { n: names.length, nDistinct: names.length, meanLineJaccard: 1.0 };
  }
  const lines = (t: Tree): Set<string> => {
    const out = new Set<string>();
    for (const [rel, c] of Object.entries(t)) {
      for (const ln of c.split("\n")) if (ln.trim()) out.add(`${rel}:${ln}`);
    }
    return out;
  };
  const sets = new Map(names.map((n) => [n, lines(trees[n])]));
  const sims: number[] = [];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = sets.get(names[i]!)!;
      const b = sets.get(names[j]!)!;
      const union = new Set([...a, ...b]);
      sims.push(union.size === 0 ? 1.0 : [...a].filter((x) => b.has(x)).length / union.size);
    }
  }
  const distinct = new Set(names.map((n) => JSON.stringify(Object.entries(trees[n]).sort()))).size;
  return {
    n: names.length,
    nDistinct: distinct,
    meanLineJaccard: Math.round((sims.reduce((s, x) => s + x, 0) / sims.length) * 10000) / 10000,
  };
}

/** 16-hex sha256 prefix over the sorted relPath+content pairs; equal trees fingerprint
 * equal, so a probe's evidence can be tied to the exact bytes that produced it. */
export function fingerprint(tree: Tree): string {
  const h = createHash("sha256");
  for (const rel of Object.keys(tree).sort()) {
    h.update(rel);
    h.update("\0");
    h.update(tree[rel]!);
    h.update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

/** The omitted-is-inherited edit from base to candidate: only changed/new keys appear,
 * carrying the candidate content; base keys absent from the candidate appear as "".
 * Applying diffTrees(base, candidate) on top of base reproduces candidate exactly. */
export function diffTrees(base: Tree, candidate: Tree): Tree {
  const out: Tree = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(candidate)]);
  for (const rel of [...keys].sort()) {
    const after = candidate[rel];
    if (after !== base[rel]) out[rel] = after ?? "";
  }
  return out;
}
