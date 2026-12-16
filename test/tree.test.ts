import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PI_SURFACE,
  autotrigger,
  checkHooks,
  diffSummary,
  diffTrees,
  diversity,
  fingerprint,
  isAllowed,
  isTree,
  readTree,
  treeProblems,
  validateTree,
  writeTree,
} from "../src/tree.ts";
import type { SurfaceSpec, Tree } from "../src/types.ts";

test("treeProblems reports every violation class", () => {
  const tree: Tree = {
    "systemprompt.md": "be brief",
    "guardrails.md": "x".repeat(PI_SURFACE.alwaysOnMax + 1),
    "skills/alpha/SKILL.md": "---\nname: beta\n---\nbody",
    "../escape.md": "nope",
    "/abs.md": "nope",
    ".pi/extensions/tool.js": "// wrong extension",
  };
  const errs = treeProblems(PI_SURFACE, tree);
  assert.ok(
    errs.some((e) => e.includes("over the 24000 cap") && e.includes(PI_SURFACE.alwaysOnCapReason)),
  );
  assert.ok(errs.some((e) => e.includes("skills/alpha/SKILL.md") && e.includes("`name: alpha`")));
  assert.ok(
    errs.some((e) => e.includes("alpha") && e.includes("`description:`")),
    "missing description is a violation",
  );
  assert.ok(
    errs.some((e) => e.includes("untriggered skill is dead weight") && e.includes("alpha")),
    "an unnamed skill is a violation",
  );
  assert.ok(errs.some((e) => e.includes("path escapes the harness") && e.includes("../escape.md")));
  assert.ok(errs.some((e) => e.includes("path escapes the harness") && e.includes("/abs.md")));
  assert.ok(errs.some((e) => e.includes(".pi/extensions/tool.js") && e.includes(".ts")));
});

test("treeProblems accepts a clean, triggered tree with shipped scripts", () => {
  const tree: Tree = {
    "systemprompt.md": "be brief",
    "guardrails.md": "- When the user asks for tests, load the `tests` skill.\n",
    "skills/tests/SKILL.md": "---\nname: tests\ndescription: write tests\n---\nuse scripts/check.py",
    "skills/tests/scripts/check.py": "print('hi')\n",
    "scripts/helper.py": "print('hi')\n",
    ".pi/extensions/log.ts": "export const x = 1;\n",
  };
  assert.deepEqual(treeProblems(PI_SURFACE, tree), []);
});

test("an invoked-but-unshipped script is a violation; a reserved one is not", () => {
  const tree: Tree = {
    "systemprompt.md": "Run python3 scripts/missing.py and python3 scripts/pack.py.",
    "guardrails.md": "",
    "LongTermMEMORY.md": "",
    "tool_descriptions/tool_guidance.md": "",
  };
  const errs = treeProblems(PI_SURFACE, tree);
  assert.ok(
    errs.some((e) => e.includes("scripts/missing.py") && e.includes("is not in the harness")),
  );
  assert.ok(!errs.some((e) => e.includes("pack.py")), "reserved scripts are exempt");
});

test("subagent validation: description required; off-deployment subs rejected", () => {
  const bad: Tree = {
    "systemprompt.md": "x",
    "guardrails.md": "",
    "LongTermMEMORY.md": "",
    "tool_descriptions/tool_guidance.md": "",
    "sub_agents/scan/AGENT.md": "---\nmode: subagent\n---\nbody",
  };
  const errs = treeProblems(PI_SURFACE, bad, { allowSubagents: false });
  assert.ok(errs.some((e) => e.includes("not available on this deployment")));
  assert.ok(errs.some((e) => e.includes("sub_agents/scan/AGENT.md needs a `description:`")));
  // Available with a description: no subagent errors.
  const good: Tree = {
    ...bad,
    "sub_agents/scan/AGENT.md": "---\nmode: subagent\ndescription: scan things\n---\nbody",
  };
  assert.deepEqual(
    treeProblems(PI_SURFACE, good, { allowSubagents: true }).filter((e) => e.includes("sub_agents")),
    [],
  );
});

test("script syntax is compile-checked when python3 exists", () => {
  const py3 = spawnSync("python3", ["-c", "print(1)"]).status === 0;
  if (!py3) return; // documented degradation: the check skips without python3
  const tree: Tree = {
    "systemprompt.md": "x",
    "guardrails.md": "",
    "LongTermMEMORY.md": "",
    "tool_descriptions/tool_guidance.md": "",
    "scripts/broken.py": "def f(:\n  return\n",
  };
  const errs = treeProblems(PI_SURFACE, tree);
  assert.ok(errs.some((e) => e.includes("scripts/broken.py does not compile")));
});

test("autotrigger repairs untriggered skills under the cap", () => {
  const tree: Tree = {
    "systemprompt.md": "x",
    "guardrails.md": "",
    "LongTermMEMORY.md": "",
    "tool_descriptions/tool_guidance.md": "",
    "skills/trim/SKILL.md": "---\nname: trim\ndescription: Trim noisy output.\n---\nbody",
  };
  const fixed = autotrigger(PI_SURFACE, tree);
  assert.deepEqual(fixed, ["trim"]);
  assert.match(tree["guardrails.md"]!, /- When Trim noisy output, load the `trim` skill\./);
  // Now triggered: no further repair, and no untriggered violation.
  assert.deepEqual(autotrigger(PI_SURFACE, tree), []);
  assert.ok(!treeProblems(PI_SURFACE, tree).some((e) => e.includes("dead weight")));
});

test("hooks validation on a surface that has hooks (synthetic spec)", () => {
  const surface: SurfaceSpec = {
    ...PI_SURFACE,
    hooksFile: "hooks.json",
    hookEvents: ["PreToolUse"],
  };
  const errs: string[] = [];
  checkHooks(surface, "not json", errs);
  assert.ok(errs[0]!.includes("is not valid JSON"));
  errs.length = 0;
  checkHooks(surface, JSON.stringify({ hooks: { Bogus: [{ hooks: [] }] } }), errs);
  assert.ok(errs[0]!.includes("unknown event"));
  errs.length = 0;
  checkHooks(
    surface,
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "true" }] }] } }),
    errs,
  );
  assert.deepEqual(errs, []);
});

test("validateTree throws with a census on clean trees", () => {
  const tree: Tree = {
    "systemprompt.md": "be brief",
    "guardrails.md": "- When tests are asked for, load the `tests` skill.\n",
    "skills/tests/SKILL.md": "---\nname: tests\ndescription: write tests\n---\ngo",
    "scripts/helper.py": "print('hi')\n",
    ".pi/extensions/log.ts": "export const x = 1;\n",
  };
  const census = validateTree(PI_SURFACE, tree);
  assert.equal(census.nFiles, 5);
  assert.equal(census.skills, 1);
  assert.equal(census.scripts, 1);
  assert.equal(census.plugins, 1);
  const bad = { ...tree, "skills/tests/SKILL.md": "---\nname: other\n---\ngo" };
  assert.throws(() => validateTree(PI_SURFACE, bad), /name: tests/);
});

test("diffSummary carries the always-on char delta; diversity scores collapse", () => {
  const before: Tree = { "systemprompt.md": "a", "guardrails.md": "bb" };
  const after: Tree = { "systemprompt.md": "aaa", "guardrails.md": "bb" };
  assert.deepEqual(diffSummary(PI_SURFACE, before, after), {
    added: [],
    removed: [],
    modified: ["systemprompt.md"],
    alwaysOnCharDelta: 2,
  });
  const solo = diversity({ a: before });
  assert.equal(solo.meanLineJaccard, 1.0);
  const same = diversity({ a: before, b: { ...before } });
  assert.equal(same.nDistinct, 1);
  assert.equal(same.meanLineJaccard, 1.0);
  const apart = diversity({ a: before, b: { "systemprompt.md": "totally different" } });
  assert.ok(apart.meanLineJaccard < 0.5);
});

test("isAllowed restricts membership; readTree excludes stubs and off-surface files", () => {
  assert.ok(isAllowed(PI_SURFACE, "systemprompt.md"));
  assert.ok(isAllowed(PI_SURFACE, "skills/a/SKILL.md"));
  assert.ok(isAllowed(PI_SURFACE, "skills/a/scripts/x.py"));
  assert.ok(isAllowed(PI_SURFACE, "sub_agents/a/AGENT.md"));
  assert.ok(isAllowed(PI_SURFACE, "scripts/tool.py"));
  assert.ok(isAllowed(PI_SURFACE, ".pi/extensions/x.ts"));
  assert.ok(!isAllowed(PI_SURFACE, "scripts/README.md"), "stubs are not tree members");
  assert.ok(!isAllowed(PI_SURFACE, "notes.txt"));
  assert.ok(!isAllowed(PI_SURFACE, "../out.md"));

  const dir = mkdtempSync(join(tmpdir(), "h2-tree-"));
  try {
    mkdirSync(join(dir, "skills", "alpha"), { recursive: true });
    writeFileSync(join(dir, "systemprompt.md"), "sys");
    writeFileSync(join(dir, "skills", "alpha", "SKILL.md"), "---\nname: alpha\n---\n");
    writeFileSync(join(dir, "skills", "README.md"), "<!-- stub -->");
    writeFileSync(join(dir, "notes.txt"), "off surface");
    const rejected: string[] = [];
    const tree = readTree(PI_SURFACE, dir, rejected);
    assert.deepEqual(tree, {
      "systemprompt.md": "sys",
      "skills/alpha/SKILL.md": "---\nname: alpha\n---\n",
    });
    // Stubs are skipped silently (write_tree's stubs are seeds, never tree members).
    assert.deepEqual(rejected.sort(), ["notes.txt"]);
    assert.equal(isTree(PI_SURFACE, dir), true);
    assert.equal(isTree(PI_SURFACE, join(dir, "skills")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTree materialises an exact editable tree: stale files go, off-surface stay", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2-tree-"));
  try {
    mkdirSync(join(dir, "skills", "old"), { recursive: true });
    writeFileSync(join(dir, "skills", "old", "SKILL.md"), "stale");
    writeFileSync(join(dir, "notes.txt"), "user file");
    writeTree(PI_SURFACE, { "systemprompt.md": "v2", "scripts/tool.py": "print(1)" }, dir);
    const tree = readTree(PI_SURFACE, dir);
    // write_tree leaves every always-on file present (empty when absent from the tree).
    assert.deepEqual(Object.keys(tree).sort(), [
      "LongTermMEMORY.md",
      "guardrails.md",
      "scripts/tool.py",
      "systemprompt.md",
      "tool_descriptions/tool_guidance.md",
    ]);
    assert.ok(
      !tree["skills/old/SKILL.md"],
      "stale editable files are removed by the exact-tree write",
    );
    assert.equal(readFileSync(join(dir, "notes.txt"), "utf8"), "user file");
    assert.ok(existsSync(join(dir, "scripts", "README.md")), "stubs are re-seeded");
    // stubs: false leaves them out
    const dir2 = mkdtempSync(join(tmpdir(), "h2-tree-"));
    try {
      writeTree(PI_SURFACE, { "systemprompt.md": "x" }, dir2, { stubs: false });
      assert.ok(!existsSync(join(dir2, "scripts", "README.md")));
      assert.ok(existsSync(join(dir2, "guardrails.md")), "always-on files always exist");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fingerprint is stable per content and moves on any edit", () => {
  const t1: Tree = { "a.md": "one", "b/c.md": "two" };
  const t1again: Tree = { "b/c.md": "two", "a.md": "one" };
  assert.equal(fingerprint(t1), fingerprint(t1again));
  assert.match(fingerprint(t1), /^[0-9a-f]{16}$/);
  assert.notEqual(fingerprint(t1), fingerprint({ ...t1, "b/c.md": "two!" }));
});

test("diffTrees emits omit-is-inherited edits, deletions as empty strings", () => {
  const base: Tree = { "a.md": "one", "b.md": "two", "c.md": "three" };
  const cand: Tree = { "a.md": "one", "b.md": "two!", "d.md": "four" };
  assert.deepEqual(diffTrees(base, cand), { "b.md": "two!", "c.md": "", "d.md": "four" });
  assert.deepEqual(diffTrees(base, { ...base }), {});
});
