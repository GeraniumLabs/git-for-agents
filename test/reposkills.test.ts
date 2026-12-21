import { test } from "node:test";
import assert from "node:assert/strict";
import { RULE_PATTERNS, buildSkillIndex, findEntry, guidesFor, isRuleFile, lintReads, lintRuleFiles, lintView, parseFrontMatter, pathsIn, skillsFor, starterProjectSkill } from "../src/reposkills";
import { matches } from "../src/paths";

const RELEASE = `---
name: release
description: Cut a release - bump the version, write the changelog, tag it.
tasks: [release, changelog]
---

# Releasing

See [the checklist](references/checklist.md) and [missing](references/nope.md).
`;

const repo = [
  { path: "AGENTS.md", text: "# Acme\n\nAcme is a billing service. Run `npm test` before you submit.\n", version: "a1" },
  { path: "src/AGENTS.md", text: "# src\n\nEverything here is TypeScript; no default exports.\n", version: "b2" },
  { path: ".agents/skills/release/SKILL.md", text: RELEASE, version: "c3" },
  { path: "web/.claude/skills/ui/SKILL.md", text: "---\nname: ui\ndescription: >\n  Build UI screens\n  with the design kit.\n---\nbody\n", version: "d4" },
  { path: ".agents/skills/acme/SKILL.md", text: "---\nname: acme\ndescription: How to work on Acme.\n---\n", version: "e5" },
];
const all = [...repo.map((f) => f.path), ".agents/skills/release/references/checklist.md", "src/a.ts", "web/app.tsx"];

test("rule files: guides anywhere and files in skills folders, not vendored ones", () => {
  for (const p of ["AGENTS.md", "src/AGENTS.md", "CLAUDE.md", "pkg/CLAUDE.md", ".agents/skills/x/SKILL.md", ".claude/skills/x/ref.md", "a/.github/skills/y/SKILL.md", ".cursor/skills/z/SKILL.md"]) assert.ok(isRuleFile(p), p);
  for (const p of ["README.md", "src/agents.md", "node_modules/x/AGENTS.md", ".agents/notes.md", "skills/x/SKILL.md"]) assert.ok(!isRuleFile(p), p);
  // The protected-path patterns cover the same files.
  for (const p of ["AGENTS.md", "src/AGENTS.md", ".agents/skills/x/SKILL.md", "web/.claude/skills/ui/SKILL.md"]) assert.ok(RULE_PATTERNS.some((g) => matches(g, p)), p);
  assert.ok(!RULE_PATTERNS.some((g) => matches(g, "src/a.ts")));
});

test("front matter: scalars, inline lists, dash lists and folded text", () => {
  const fm = parseFrontMatter("---\nname: x\ndescription: \"quoted\"\npaths:\n  - src/**\n  - lib/\ntasks: [a, b]\nlong: >\n  one\n  two\n---\nbody");
  assert.equal(fm.present, true);
  assert.deepEqual(fm.fields, { name: "x", description: "quoted", paths: ["src/**", "lib/"], tasks: ["a", "b"], long: "one two" });
  assert.equal(fm.body, "body");
  assert.equal(parseFrontMatter("# no front matter").present, false);
});

test("index: root and nested guides, nested skills, scopes, versions and the project skill", () => {
  const index = buildSkillIndex("head1", "acme", repo, all);
  assert.deepEqual(index.entries.map((e) => [e.kind, e.path]), [
    ["guide", "AGENTS.md"], ["guide", "src/AGENTS.md"],
    ["skill", ".agents/skills/acme/SKILL.md"], ["skill", ".agents/skills/release/SKILL.md"], ["skill", "web/.claude/skills/ui/SKILL.md"],
  ]);
  const by = (p: string) => index.entries.find((e) => e.path === p)!;
  assert.deepEqual(by("AGENTS.md").scope, ["**"]);
  assert.deepEqual(by("src/AGENTS.md").scope, ["src/**"]);
  assert.equal(by("AGENTS.md").description, "Acme is a billing service. Run `npm test` before you submit.");
  assert.deepEqual(by(".agents/skills/release/SKILL.md").scope, ["**"]);
  assert.deepEqual(by(".agents/skills/release/SKILL.md").tasks, ["release", "changelog"]);
  assert.deepEqual(by(".agents/skills/release/SKILL.md").files, ["references/checklist.md"]);
  assert.equal(by(".agents/skills/release/SKILL.md").version, "c3");
  assert.deepEqual(by("web/.claude/skills/ui/SKILL.md").scope, ["web/**"]);
  assert.equal(by("web/.claude/skills/ui/SKILL.md").description, "Build UI screens with the design kit.");
  assert.equal(index.projectSkill, ".agents/skills/acme/SKILL.md");
  // Without its own skill, the root AGENTS.md stands in; without that, CLAUDE.md.
  assert.equal(buildSkillIndex("h", "other", repo, all).projectSkill, "AGENTS.md");
  assert.equal(buildSkillIndex("h", "other", [{ path: "CLAUDE.md", text: "x", version: "1" }]).projectSkill, "CLAUDE.md");
  assert.equal(buildSkillIndex("h", "other", []).projectSkill, null);
});

test("hand-out: nearest guides for paths, skills by scope or by the work's words", () => {
  const index = buildSkillIndex("head1", "acme", repo, all);
  assert.deepEqual(guidesFor(index, ["src/billing/invoice.ts"]).map((e) => e.path), ["src/AGENTS.md", "AGENTS.md"]);
  assert.deepEqual(guidesFor(index, ["docs/**"]).map((e) => e.path), ["AGENTS.md"]);
  assert.deepEqual(skillsFor(index, { paths: ["web/app.tsx"] }).map((e) => e.name), ["ui"]);
  assert.deepEqual(skillsFor(index, { paths: ["src/a.ts"] }).map((e) => e.name), [], "a root-scoped skill only comes by its words");
  assert.deepEqual(skillsFor(index, { text: "Cut the 2.1 release" }).map((e) => e.name), ["release"]);
  assert.deepEqual(skillsFor(index, { text: "Update the changelog for March" }).map((e) => e.name), ["release"]);
  assert.equal(findEntry(index, "release")?.path, ".agents/skills/release/SKILL.md");
  assert.equal(findEntry(index, "src")?.path, "src/AGENTS.md");
  assert.equal(findEntry(index, "AGENTS.md")?.path, "AGENTS.md");
  assert.deepEqual(pathsIn("Fix `src/auth/login.ts` and docs/guide.md, see https://x.dev/a/b"), ["src/auth/login.ts", "docs/guide.md"]);
});

test("lint: front matter, name vs folder, size, links and near-duplicate descriptions", () => {
  const files = [
    { path: ".agents/skills/release/SKILL.md", text: RELEASE },
    { path: ".agents/skills/ship/SKILL.md", text: "---\nname: shipping\ndescription: Cut a release - bump the version, write the changelog, tag it now.\n---\n" },
    { path: ".agents/skills/bare/SKILL.md", text: "no front matter\n" },
    { path: "AGENTS.md", text: "x".repeat(9000) },
  ];
  const found = lintRuleFiles(files.map((f) => f.path), files, all.concat(files.map((f) => f.path)));
  const msgs = found.map((f) => `${f.level} ${f.path}: ${f.message}`);
  assert.ok(msgs.some((m) => m.startsWith("warn .agents/skills/release/SKILL.md: links to references/nope.md")), msgs.join("\n"));
  assert.ok(!msgs.some((m) => m.includes("checklist.md")), "an existing reference file is fine");
  assert.ok(msgs.some((m) => m.startsWith("error .agents/skills/ship/SKILL.md: name \"shipping\" doesn't match")));
  assert.ok(msgs.some((m) => m.includes("nearly the same as .agents/skills/ship/SKILL.md")));
  assert.ok(msgs.some((m) => m.startsWith("error .agents/skills/bare/SKILL.md: no front matter")));
  assert.ok(msgs.some((m) => m.startsWith("warn AGENTS.md: guide is 9 KB")));
  // Only touched files are linted; a change to a reference file lints its skill.
  assert.deepEqual(lintRuleFiles(["src/a.ts"], files, all), []);
  assert.ok(lintRuleFiles([".agents/skills/release/references/checklist.md"], files, all).some((f) => f.path === ".agents/skills/release/SKILL.md"));
});

test("lint view: errors first, counted; lint reads only guides and SKILL.md", () => {
  assert.equal(lintView(null), null);
  const v = lintView({ findings: [{ path: "AGENTS.md", level: "warn", message: "big" }, { path: ".agents/skills/a/SKILL.md", level: "error", message: "no name" }] })!;
  assert.deepEqual([v.errors, v.warnings], [1, 1]);
  assert.equal(v.findings[0].level, "error");
  assert.ok(lintReads("src/CLAUDE.md") && lintReads(".claude/skills/x/SKILL.md"));
  assert.ok(!lintReads(".claude/skills/x/references/a.md") && !lintReads("src/SKILL.md"));
});

test("starter project skill: front matter named for the project, scripts and check", () => {
  const text = starterProjectSkill("acme", { readme: "# Acme\n\nAcme bills people.\n", packageJson: JSON.stringify({ scripts: { test: "node --test" } }), check: "npm test", topFolders: ["src"] });
  const fm = parseFrontMatter(text);
  assert.equal(fm.fields.name, "acme");
  assert.ok(String(fm.fields.description).length > 10);
  assert.match(text, /Acme bills people\./);
  assert.match(text, /`npm run test`: node --test/);
  assert.match(text, /Mergery runs `npm test`/);
  assert.match(text, /- `src\/`/);
});
