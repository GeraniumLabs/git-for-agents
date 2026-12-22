// Repo skills: the guides (AGENTS.md, CLAUDE.md) and skills (.agents/skills,
// .claude/skills, .github/skills, .cursor/skills: <name>/SKILL.md) a repository
// keeps for the agents that work on it. Harnesses only load these from a
// checkout's root, and Mergery's agents often have no checkout (MCP-only) or
// clone into a subfolder, so Mergery indexes them on main and hands the right
// ones out at whoami, claim, intent and review. Pure functions here; the
// coordinator reads main and stores the index.

import { globToRegExp, matches, normalizePattern } from "./paths";

export type RuleKind = "guide" | "skill";

export interface RuleEntry {
  kind: RuleKind;
  path: string;
  /** A skill's name (front matter, else its folder); a guide's file name with its folder ("src/AGENTS.md"). */
  name: string;
  description: string;
  /** Globs the entry applies to: a guide's folder, or a skill's `paths:` (else the folder its skills folder sits in). */
  scope: string[];
  bytes: number;
  lines: number;
  /** The blob id on main: changes whenever the text does. */
  version: string;
  /** Words from front matter `tasks:` that pick this skill for a task. */
  tasks: string[];
  /** Front matter `review: true`: hand it to reviewers too. */
  review: boolean;
  /** Other files in a skill's folder (references, scripts), relative to the folder. */
  files: string[];
}

export interface SkillIndex {
  head: string;
  builtAt: number;
  /** `.agents/skills/<project>/SKILL.md`, else the root AGENTS.md, else the root CLAUDE.md. */
  projectSkill: string | null;
  entries: RuleEntry[];
}

const GUIDE = /(^|\/)(AGENTS|CLAUDE)\.md$/;
const SKILL_DIR = /(^|\/)\.(agents|claude|github|cursor)\/skills\/([^/]+)\/(.+)$/;
/** Paths a person approves by default (task 36): every guide and skills folder. */
export const RULE_PATTERNS = ["**/AGENTS.md", "**/CLAUDE.md", "**/.agents/skills/**", "**/.claude/skills/**", "**/.github/skills/**", "**/.cursor/skills/**"];

/** Skip dependency and build folders: a vendored package's AGENTS.md is not this repo's rule. */
const SKIP = /(^|\/)(node_modules|vendor|dist|build|out|target|\.git|\.next|coverage)\//;

/** Is this path a guide or a file in a skill's folder? */
export function isRuleFile(path: string): boolean {
  path = normalizePattern(path);
  if (SKIP.test(path)) return false;
  return GUIDE.test(path) || SKILL_DIR.test(path);
}

/** Is this path a skill's SKILL.md (the file that defines the skill)? */
export function skillOf(path: string): { root: string; name: string; rest: string } | null {
  const m = SKILL_DIR.exec(normalizePattern(path));
  if (!m) return null;
  const root = path.slice(0, m.index + (m[1] ? 1 : 0));
  return { root, name: m[3], rest: m[4] };
}

export interface FrontMatter { fields: Record<string, string | string[]>; body: string; present: boolean }

/** Minimal YAML front matter: `key: value`, `key: [a, b]`, and `key:` followed by `- item` lines. */
export function parseFrontMatter(text: string): FrontMatter {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { fields: {}, body: text, present: false };
  const fields: Record<string, string | string[]> = {};
  let list: string | null = null;
  let folded: string | null = null;
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const item = /^\s+-\s*(.*)$/.exec(raw) ?? (list ? /^-\s*(.*)$/.exec(raw) : null);
    if (item && list) { (fields[list] as string[]).push(unquote(item[1])); continue; }
    if (folded && /^\s+\S/.test(raw)) { fields[folded] = `${fields[folded]} ${raw.trim()}`.trim(); continue; }
    list = folded = null;
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(raw);
    if (!kv) continue;
    const key = kv[1].toLowerCase(), v = kv[2].trim();
    if (v === "") { fields[key] = []; list = key; folded = key; continue; }
    if (v === ">" || v === "|" || v === ">-" || v === "|-") { fields[key] = ""; folded = key; continue; }
    if (v.startsWith("[") && v.endsWith("]")) { fields[key] = v.slice(1, -1).split(",").map((s) => unquote(s.trim())).filter(Boolean); continue; }
    fields[key] = unquote(v);
  }
  // A `key:` that turned out to hold folded text rather than a list.
  for (const [k, v] of Object.entries(fields)) if (Array.isArray(v) && v.length === 0) fields[k] = "";
  return { fields, body: text.slice(m[0].length), present: true };
}

const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2");
const str = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(", ") : v ?? "").trim();
const list = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? v.split(",") : []).map((s) => s.trim()).filter(Boolean);

/** A guide's or skill's folder as a scope glob: "" (the root) is "**". */
const folderScope = (dir: string) => (dir ? `${dir.replace(/\/+$/, "")}/**` : "**");
const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** First paragraph of a guide's text, as its description. */
function firstParagraph(body: string): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  for (const l of lines) {
    const t = l.trim();
    if (!t) { if (out.length) break; continue; }
    if (/^#/.test(t)) { if (out.length) break; continue; }
    if (/^[-*|>`]/.test(t) && !out.length) continue;
    out.push(t);
  }
  const s = out.join(" ").replace(/\s+/g, " ");
  return s.length > 200 ? `${s.slice(0, 197)}…` : s;
}

/** One rule file's entry. `siblings` lists every path on main, to find a skill's other files. */
export function entryFor(path: string, text: string, version: string, siblings: string[] = []): RuleEntry | null {
  path = normalizePattern(path);
  const bytes = new TextEncoder().encode(text).byteLength;
  const lines = text ? text.split("\n").length : 0;
  if (GUIDE.test(path) && !SKILL_DIR.test(path)) {
    const fm = parseFrontMatter(text);
    const scope = list(fm.fields.paths);
    return {
      kind: "guide", path, name: path, description: str(fm.fields.description) || firstParagraph(fm.body),
      scope: scope.length ? scope.map(normalizePattern) : [folderScope(dirOf(path))], bytes, lines, version, tasks: list(fm.fields.tasks), review: fm.fields.review !== "false", files: [],
    };
  }
  const s = skillOf(path);
  if (!s || s.rest !== "SKILL.md") return null;
  const fm = parseFrontMatter(text);
  const scope = list(fm.fields.paths);
  const folder = `${s.root}${path.slice(s.root.length, path.length - "SKILL.md".length)}`;
  return {
    kind: "skill", path, name: str(fm.fields.name) || s.name, description: str(fm.fields.description) || firstParagraph(fm.body),
    scope: scope.length ? scope.map(normalizePattern) : [folderScope(s.root.replace(/\/$/, ""))], bytes, lines, version,
    tasks: list(fm.fields.tasks), review: str(fm.fields.review).toLowerCase() === "true",
    files: siblings.filter((p) => p.startsWith(folder) && p !== path && !SKIP.test(p)).map((p) => p.slice(folder.length)).sort().slice(0, 100),
  };
}

/** The path a project's own skill lives at. */
export const projectSkillPath = (project: string) => `.agents/skills/${project}/SKILL.md`;

/** Build the index from main's rule files. */
export function buildSkillIndex(head: string, project: string, files: { path: string; text: string; version: string }[], allPaths: string[] = []): SkillIndex {
  const entries = files.map((f) => entryFor(f.path, f.text, f.version, allPaths)).filter((e): e is RuleEntry => !!e);
  entries.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "guide" ? -1 : 1) || depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
  const own = projectSkillPath(project);
  const projectSkill = entries.find((e) => e.path === own)?.path ?? entries.find((e) => e.path === "AGENTS.md")?.path ?? entries.find((e) => e.path === "CLAUDE.md")?.path ?? null;
  return { head, builtAt: Date.now(), projectSkill, entries };
}

const depth = (p: string) => p.split("/").length;

/** Does an entry's scope cover a path? */
export const inScope = (e: RuleEntry, path: string) => e.scope.some((g) => matches(g, normalizePattern(path)));

/** Guides that apply to these paths: every guide whose folder holds one of them, deepest first. */
export function guidesFor(index: SkillIndex, paths: string[]): RuleEntry[] {
  const ps = paths.map(normalizePattern).filter(Boolean).map((p) => p.replace(/\*.*$/, "x"));
  return index.entries.filter((e) => e.kind === "guide" && ps.some((p) => inScope(e, p))).sort((a, b) => depth(b.path) - depth(a.path));
}

const WORD = /[a-z0-9][a-z0-9-]{2,}/g;
const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "when", "use", "skill", "file", "files", "code", "repo", "task", "make", "add", "how", "any", "all", "its", "not", "are", "you", "your"]);
const words = (s: string) => new Set((s.toLowerCase().match(WORD) ?? []).filter((w) => !STOP.has(w)));

/**
 * Skills for a piece of work: those whose scope is narrower than the whole
 * repo and covers one of its paths, and those whose name or `tasks:` words
 * appear in the work's text. A root-scoped skill (scope `**`) only comes by
 * its words, or every task would get every skill.
 */
export function skillsFor(index: SkillIndex, work: { paths?: string[]; text?: string; review?: boolean }): RuleEntry[] {
  const text = words(work.text ?? "");
  const ps = (work.paths ?? []).map(normalizePattern).filter(Boolean).map((p) => p.replace(/\*.*$/, "x"));
  const out: { e: RuleEntry; score: number }[] = [];
  for (const e of index.entries) {
    if (e.kind !== "skill") continue;
    let score = 0;
    if (e.scope.some((g) => g !== "**") && ps.some((p) => inScope(e, p))) score += 2;
    const nameWords = [...words(e.name.replace(/[-_]/g, " "))];
    if (nameWords.length && nameWords.every((w) => text.has(w))) score += 3;
    if (e.tasks.some((t) => [...words(t)].every((w) => text.has(w)) && words(t).size)) score += 3;
    if (work.review && e.review) score += 1;
    if (score) out.push({ e, score });
  }
  return out.sort((a, b) => b.score - a.score || a.e.path.localeCompare(b.e.path)).map((x) => x.e);
}

/** Paths a task's text mentions, like `src/auth.ts` or `docs/`. */
export function pathsIn(text: string): string[] {
  return [...new Set((text.match(/(?:^|[\s(`'"])((?:[\w.-]+\/)+[\w.-]*)/g) ?? []).map((m) => m.replace(/^[\s(`'"]+/, "")).filter((p) => !/^https?:/.test(p) && !p.startsWith("//")))].slice(0, 30);
}

/** A one-line view of an entry, for indexes in whoami and list_skills. */
export const summary = (e: RuleEntry) => ({ kind: e.kind, name: e.name, path: e.path, description: e.description, scope: e.scope, version: e.version.slice(0, 12), bytes: e.bytes });

/** Find an entry by skill name, path, or a guide's folder. */
export function findEntry(index: SkillIndex, ref: string): RuleEntry | undefined {
  const r = normalizePattern(ref);
  return index.entries.find((e) => e.path === r)
    ?? index.entries.find((e) => e.kind === "skill" && e.name === r)
    ?? index.entries.find((e) => e.kind === "skill" && e.path.endsWith(`/${r}/SKILL.md`))
    ?? index.entries.find((e) => e.kind === "guide" && (e.path === `${r.replace(/\/$/, "")}/AGENTS.md` || e.path === `${r.replace(/\/$/, "")}/CLAUDE.md`));
}

// ── lint (task 38): checks on rule files a change touches ──

export interface LintFinding { path: string; level: "error" | "warn"; message: string }

/** Lint the rule files among `changed`, given main-after-change contents of every rule file. */
export function lintRuleFiles(changed: string[], files: { path: string; text: string }[], allPaths: string[]): LintFinding[] {
  const out: LintFinding[] = [];
  const have = new Set(allPaths.map(normalizePattern));
  const touched = new Set(changed.map(normalizePattern).filter(isRuleFile));
  // A change to any file in a skill's folder lints that skill's SKILL.md.
  for (const p of [...touched]) { const s = skillOf(p); if (s && s.rest !== "SKILL.md") touched.add(`${p.slice(0, p.length - s.rest.length)}SKILL.md`); }
  const skills = files.filter((f) => skillOf(f.path)?.rest === "SKILL.md");
  for (const f of files) {
    if (!touched.has(normalizePattern(f.path))) continue;
    const bytes = new TextEncoder().encode(f.text).byteLength;
    const lines = f.text.split("\n").length;
    const s = skillOf(f.path);
    if (s && s.rest === "SKILL.md") {
      const fm = parseFrontMatter(f.text);
      if (!fm.present) out.push({ path: f.path, level: "error", message: "no front matter: start SKILL.md with ---, name: and description:, then ---" });
      else {
        const name = str(fm.fields.name), desc = str(fm.fields.description);
        if (!name) out.push({ path: f.path, level: "error", message: "front matter has no name" });
        else if (name !== s.name) out.push({ path: f.path, level: "error", message: `name "${name}" doesn't match its folder "${s.name}"` });
        if (!desc) out.push({ path: f.path, level: "error", message: "front matter has no description: harnesses pick skills by it" });
        else if (desc.length > 1024) out.push({ path: f.path, level: "warn", message: `description is ${desc.length} characters; keep it under 1024` });
      }
      if (lines > 500) out.push({ path: f.path, level: "warn", message: `SKILL.md is ${lines} lines; move detail into reference files (aim for under 500)` });
      const dir = f.path.slice(0, f.path.length - "SKILL.md".length);
      for (const link of localLinks(f.text)) {
        const target = normalizePath(dir + link);
        if (target && !have.has(target) && ![...have].some((p) => p.startsWith(`${target}/`))) out.push({ path: f.path, level: "warn", message: `links to ${link}, which isn't in the repository` });
      }
      const mine = words(str(parseFrontMatter(f.text).fields.description));
      for (const o of skills) {
        if (o.path === f.path) continue;
        const theirs = words(str(parseFrontMatter(o.text).fields.description));
        if (mine.size >= 4 && theirs.size >= 4 && jaccard(mine, theirs) >= 0.7) out.push({ path: f.path, level: "warn", message: `description is nearly the same as ${o.path}'s: harnesses can't tell them apart` });
      }
    } else if (GUIDE.test(f.path)) {
      if (bytes > 8 * 1024) out.push({ path: f.path, level: "warn", message: `guide is ${Math.round(bytes / 1024)} KB; agents read it on every task, so keep it under 8 KB and move detail into skills` });
      const dir = dirOf(f.path);
      for (const link of localLinks(f.text)) {
        const target = normalizePath((dir ? `${dir}/` : "") + link);
        if (target && !have.has(target) && ![...have].some((p) => p.startsWith(`${target}/`))) out.push({ path: f.path, level: "warn", message: `links to ${link}, which isn't in the repository` });
      }
    }
  }
  return out;
}

/** Rule-file paths whose text the lint reads: guides and SKILL.md files (a skill's other files only need to exist). */
export const lintReads = (path: string) => isRuleFile(path) && /(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/.test(path);

/** What a change shows of its lint: the findings, errors first, and how many of each. */
export function lintView(lint: { findings: LintFinding[] } | null | undefined) {
  if (!lint) return null;
  const findings = [...lint.findings].sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1));
  const errors = findings.filter((f) => f.level === "error").length;
  return { findings, errors, warnings: findings.length - errors };
}

/** Relative markdown links: [x](references/a.md), not URLs or anchors. */
function localLinks(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
    const l = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(l) || l.startsWith("/") || l.startsWith("<")) continue;
    out.add(l);
  }
  return [...out];
}

function normalizePath(p: string): string {
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!out.length) return ""; out.pop(); } else out.push(part);
  }
  return out.join("/");
}

function jaccard(a: Set<string>, b: Set<string>) {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}

// ── starter project skill (task 40) ──

/** A first draft of a project's skill from what Mergery knows: its README, package scripts and check command. */
export function starterProjectSkill(project: string, from: { readme?: string | null; packageJson?: string | null; check?: string | null; topFolders?: string[] }): string {
  let scripts: Record<string, string> = {};
  try { scripts = from.packageJson ? JSON.parse(from.packageJson).scripts ?? {} : {}; } catch {}
  const about = from.readme ? firstParagraph(parseFrontMatter(from.readme).body.replace(/!\[[^\]]*\]\([^)]*\)/g, "")) : "";
  const lines = [
    "---",
    `name: ${project}`,
    `description: How to work on the ${project} codebase: build and test commands, layout and conventions. Use whenever you change ${project}.`,
    "---",
    "",
    `# Working on ${project}`,
    "",
    about || `Describe what ${project} is in a sentence or two.`,
    "",
    "## Build and test",
    "",
    ...(from.check ? [`Mergery runs \`${from.check}\` on every change and in the merge queue. Run it before you submit.`, ""] : []),
    ...(Object.keys(scripts).length ? Object.entries(scripts).slice(0, 12).map(([k, v]) => `- \`npm run ${k}\`: ${v}`) : ["- How to build:", "- How to run the tests:"]),
    "",
    "## Layout",
    "",
    ...(from.topFolders?.length ? from.topFolders.slice(0, 15).map((d) => `- \`${d}/\`: `) : ["- Where things live:"]),
    "",
    "## Conventions",
    "",
    "- Code style, naming, and anything a reviewer always asks for.",
    "- Folders agents should not touch.",
    "",
  ];
  return lines.join("\n");
}

/** Exposed for tests. */
export const _internal = { globToRegExp, firstParagraph, localLinks, normalizePath };
