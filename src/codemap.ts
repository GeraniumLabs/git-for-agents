// The code map: what's in main without reading it. Each file's language,
// size, the functions, classes and types it declares (and which it exports),
// and what it imports, plus who imports it. Agents ask for it over MCP instead
// of reading files one by one to find their way, which is most of the tokens
// a new agent spends on a codebase. Built with regular expressions, not a
// parser: good enough to navigate by, and it works for any language.

export interface MapSymbol { name: string; kind: "function" | "class" | "type" | "const" | "method"; line: number; end: number; exported: boolean }
/**
 * A call site: the name called and its line. A name that starts with "." was called as a method
 * (`x.name(`). Which declaration it reaches, and which declaration it sits in, are worked out when asked
 * (see findSymbol), so an outline depends only on its own file's text.
 */
export type CallSite = [name: string, line: number];
export interface MapFile { path: string; lang: string; lines: number; bytes: number; symbols: MapSymbol[]; imports: string[]; importedBy: string[]; words: string[]; calls?: CallSite[] }
/**
 * What a file's text says, with nothing that depends on where it sits: a function of the blob (and the
 * language its extension picks), so it can be cached by blob oid and reused at any head, in any
 * workspace. Imports are as written; they're resolved against the paths of a map when one is assembled.
 */
export type Outline = Omit<MapFile, "path" | "importedBy">;

/**
 * The outline format. Bump it whenever outline() would give a different answer for the same text (a new
 * rule, a new field): cached outlines carry it in their key, so old ones are simply never read again.
 */
export const OUTLINE_VERSION = 3;
export interface CodeMap { head: string; builtAt: number; files: MapFile[]; skipped: number }

const LANGS: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", go: "go", rs: "rust", rb: "ruby", java: "java", kt: "kotlin", swift: "swift", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp",
  php: "php", sh: "shell", sql: "sql", md: "markdown", json: "json", toml: "toml", yaml: "yaml", yml: "yaml", css: "css", html: "html", vue: "vue", svelte: "svelte",
};
/** Paths a map leaves out: dependencies, builds and lockfiles. */
export const SKIP = /(^|\/)(node_modules|vendor|dist|build|out|target|\.git|\.next|coverage|__pycache__)\/|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock)$|\.min\.(js|css)$/;
export const MAX_FILE_BYTES = 256 * 1024;

export const langOf = (path: string) => LANGS[path.split(".").pop()?.toLowerCase() ?? ""] ?? "other";

type Rule = { re: RegExp; kind: MapSymbol["kind"]; exported?: (line: string, name: string) => boolean };
const jsExported = (l: string) => /^\s*export\b/.test(l);
const RULES: Record<string, Rule[]> = {
  js: [
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, kind: "function", exported: jsExported },
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class", exported: jsExported },
    { re: /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/, kind: "type", exported: jsExported },
    { re: /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/, kind: "function", exported: jsExported },
    { re: /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: "const", exported: () => true },
    { re: /^\s{2,}(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^;]*\)\s*(?::\s*[^{;=]+)?\{\s*$/, kind: "method", exported: () => false },
  ],
  python: [
    { re: /^(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: "function", exported: (_l, n) => !n.startsWith("_") },
    { re: /^class\s+([A-Za-z_]\w*)/, kind: "class", exported: (_l, n) => !n.startsWith("_") },
    { re: /^\s+(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: "method", exported: () => false },
  ],
  go: [
    { re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: "function", exported: (_l, n) => /^[A-Z]/.test(n) },
    { re: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, kind: "type", exported: (_l, n) => /^[A-Z]/.test(n) },
  ],
  rust: [
    { re: /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function" },
    { re: /^\s*(pub(?:\([^)]*\))?\s+)?(?:struct|trait|enum)\s+([A-Za-z_]\w*)/, kind: "type" },
  ],
  other: [
    { re: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+)?(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(?:class|interface|struct|enum|object|module)\s+([A-Za-z_]\w*)/, kind: "class", exported: (l) => !/\bprivate\b/.test(l) },
    { re: /^\s*def\s+([A-Za-z_]\w*[?!]?)/, kind: "function", exported: () => true },
  ],
};
const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "function", "constructor", "else", "do", "try", "with"]);
/** Words followed by "(" that aren't calls of anything a map could declare. */
const NOT_CALLS = new Set([...KEYWORDS, "typeof", "instanceof", "await", "yield", "delete", "void", "in", "of", "case", "throw", "super", "import", "require", "elif", "and", "or", "not", "assert", "lambda", "def", "fn", "func", "match", "sizeof", "foreach", "until", "unless", "when", "loop"]);
const CALL = /(\.\s*)?\b([A-Za-z_$][\w$]*)\s*(?:<[\w$.,\s[\]|&]*>)?\(/g;
/** Languages whose call sites are worth recording. */
const CALL_LANGS = new Set(["typescript", "javascript", "vue", "svelte", "python", "go", "rust", "ruby", "java", "kotlin", "swift", "c", "cpp", "csharp", "php"]);
export const MAX_CALLS = 1500;

const IMPORTS: RegExp[] = [
  /^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/, /\brequire\(\s*['"]([^'"]+)['"]\s*\)/, /^\s*export\s+[^'"]*\s+from\s+['"]([^'"]+)['"]/, /\bimport\(\s*['"]([^'"]+)['"]\s*\)/,
  /^\s*from\s+([\w.]+)\s+import\b/, /^\s*import\s+([\w.]+)\s*$/, /^\s*use\s+([\w:]+)/, /^\s*"([\w./-]+)"\s*$/,
];

/** One file's outline: its declarations and imports. */
export function outline(path: string, text: string): Omit<MapFile, "importedBy"> {
  return { path, ...outlineText(langOf(path), text) };
}

/** The outline of a text in a language (see Outline). */
export function outlineText(lang: string, text: string): Outline {
  const rules = lang === "typescript" || lang === "javascript" || lang === "vue" || lang === "svelte" ? RULES.js : RULES[lang] ?? RULES.other;
  const lines = text.split("\n");
  const symbols: MapSymbol[] = [];
  const imports = new Set<string>();
  let inGoImport = false;
  for (let i = 0; i < lines.length && symbols.length < 300; i++) {
    const l = lines[i];
    if (l.length > 400) continue;
    for (const r of rules) {
      const m = r.re.exec(l);
      if (!m) continue;
      const name = lang === "rust" ? m[2] : m[1];
      if (!name || KEYWORDS.has(name)) continue;
      symbols.push({ name, kind: r.kind, line: i + 1, end: i + 1, exported: lang === "rust" ? !!m[1] : r.exported ? r.exported(l, name) : false });
      break;
    }
    if (lang === "go") { if (/^import\s*\($/.test(l)) inGoImport = true; else if (inGoImport && /^\)/.test(l)) inGoImport = false; }
    if (lang === "markdown" || lang === "json") continue;
    for (const re of IMPORTS) {
      if (re === IMPORTS[7] && !inGoImport) continue;
      const m = re.exec(l);
      if (m) imports.add(m[1]);
    }
  }
  endLines(lines, symbols, lang);
  const calls = CALL_LANGS.has(lang) ? callSites(lines, symbols, lang) : [];
  // The identifiers it uses, for search: distinct words of three characters or more.
  const words = new Set<string>();
  for (const w of text.match(/[A-Za-z_][A-Za-z0-9_]{2,40}/g) ?? []) { words.add(w); if (words.size >= 600) break; }
  return { lang, lines: lines.length, bytes: text.length, symbols, imports: [...imports].slice(0, 100), words: [...words], calls };
}

/**
 * Every `name(` and `.name(` in the text, strings and line comments left out, one entry per name per
 * line, not counting a declaration's own line (`function name(` isn't a call of it).
 */
function callSites(lines: string[], symbols: MapSymbol[], lang: string): CallSite[] {
  const declared = new Set(symbols.map((s) => `${s.name}:${s.line}`));
  const out: CallSite[] = [];
  for (let i = 0; i < lines.length && out.length < MAX_CALLS; i++) {
    if (lines[i].length > 400) continue;
    let l = stripLine(lines[i], lang);
    if (lang === "python") l = l.replace(/#.*$/, "");
    if (/^\s*(\*|\/\*)/.test(l)) continue;
    const seen = new Set<string>();
    for (const m of l.matchAll(CALL)) {
      const name = m[2];
      if (NOT_CALLS.has(name) || declared.has(`${name}:${i + 1}`)) continue;
      const key = (m[1] ? "." : "") + name;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([key, i + 1]);
      if (out.length >= MAX_CALLS) break;
    }
  }
  return out;
}

/** A line with its string literals emptied and its line comment cut, so brackets in them don't count. */
function stripLine(l: string, lang: string): string {
  let out = l.replace(/\\./g, "").replace(lang === "rust" ? /"[^"]*"/g : /"[^"]*"|'[^']*'|`[^`]*`/g, '""').replace(/\/\/.*$/, "");
  if (lang === "shell" || lang === "ruby" || lang === "yaml" || lang === "toml") out = out.replace(/#.*$/, "");
  return out;
}

const indentOf = (l: string) => l.length - l.trimStart().length;
const blank = (l: string | undefined) => l === undefined || !l.trim();

/**
 * Where each declaration ends, so a reader can take just its lines. Brace languages: from the
 * declaration, count brackets (strings and line comments stripped) until the body's brace closes, or a
 * `;` ends it first. Python, and anything whose brackets never balance: up to the next declaration at the
 * same or a shallower indent (Python: the last line indented deeper than the def). Never past that
 * next sibling either way, so a miscount can't swallow the file.
 */
function endLines(lines: string[], symbols: MapSymbol[], lang: string) {
  for (const [n, s] of symbols.entries()) {
    const start = s.line - 1;
    const ind = indentOf(lines[start]);
    let limit = lines.length - 1;
    for (const t of symbols.slice(n + 1)) if (indentOf(lines[t.line - 1]) <= ind) { limit = t.line - 2; break; }
    let end = -1;
    if (lang === "python") {
      for (let i = start + 1; i <= limit; i++) {
        if (blank(lines[i]) || /^\s*#/.test(lines[i])) continue;
        if (indentOf(lines[i]) <= ind) break;
        end = i;
      }
      if (end < 0) end = start;
    } else if (lang !== "markdown" && lang !== "json") {
      let depth = 0, opened = false;
      scan: for (let i = start; i <= limit && i < start + 5000; i++) {
        const l = lines[i].length > 400 ? "" : stripLine(lines[i], lang);
        for (const c of l) {
          if (c === "{" && depth === 0) opened = true;
          if (c === "{" || c === "(" || c === "[") depth++;
          else if (c === "}" || c === ")" || c === "]") {
            depth--;
            if (depth <= 0 && opened && c === "}") { end = i; break scan; }
            if (depth < 0) { end = i; break scan; }
          } else if (c === ";" && depth === 0 && !opened) { end = i; break scan; }
        }
      }
    }
    if (end < 0 || end > limit) {
      end = limit;
      while (end > start && blank(lines[end])) end--;
    }
    s.end = end + 1;
  }
}

/** A relative import as a repository path, when it names a file in the map. */
export function resolveImport(from: string, spec: string, paths: Set<string>): string | null {
  if (!spec.startsWith(".")) {
    // Python-style dotted modules: pkg.mod → pkg/mod.py
    if (/^[\w.]+$/.test(spec) && spec.includes(".")) { const p = `${spec.replace(/\./g, "/")}.py`; if (paths.has(p)) return p; }
    return null;
  }
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")).split("/") : [];
  for (const part of spec.split("/")) { if (part === "..") dir.pop(); else if (part !== ".") dir.push(part); }
  const base = dir.join("/");
  for (const cand of [base, ...["ts", "tsx", "js", "jsx", "mjs", "cjs", "py"].map((e) => `${base}.${e}`), ...["ts", "tsx", "js", "mjs"].map((e) => `${base}/index.${e}`), base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx")]) {
    if (paths.has(cand)) return cand;
  }
  return null;
}

export function buildMap(head: string, files: { path: string; text: string }[], skipped = 0): CodeMap {
  return assembleMap(head, files.map((f) => ({ path: f.path, outline: outlineText(langOf(f.path), f.text) })), skipped);
}

/** A map from outlines already made (cached by blob): imports resolved against these paths, and who imports each file. Milliseconds. */
export function assembleMap(head: string, entries: { path: string; outline: Outline }[], skipped = 0): CodeMap {
  const paths = new Set(entries.map((e) => e.path));
  const outs = entries.map((e) => ({ path: e.path, ...e.outline, imports: e.outline.imports.map((spec) => resolveImport(e.path, spec, paths) ?? spec) }));
  const importedBy = new Map<string, Set<string>>();
  for (const o of outs) for (const i of o.imports) if (paths.has(i)) { const s = importedBy.get(i) ?? new Set(); s.add(o.path); importedBy.set(i, s); }
  return { head, builtAt: Date.now(), skipped, files: outs.map((o) => ({ ...o, importedBy: [...(importedBy.get(o.path) ?? [])].sort() })) };
}

/** Split camelCase, snake_case and paths into lowercase terms. */
export const terms = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2);

/** Files ranked for a query: symbol names count most, then paths, then the identifiers a file uses. Each hit says why. */
export function searchMap(map: CodeMap, query: string, limit = 15) {
  const q = terms(query);
  if (!q.length) return [];
  const exact = query.trim();
  const hits = map.files.map((f) => {
    let score = 0;
    const why: string[] = [];
    for (const s of f.symbols) {
      if (s.name === exact) { score += 20; why.push(`${s.kind} ${s.name} (line ${s.line})`); continue; }
      const st = terms(s.name);
      const n = q.filter((t) => st.some((x) => x === t || (t.length >= 4 && x.startsWith(t)))).length;
      if (n) { score += (4 * n) / q.length * (s.exported ? 1.5 : 1); if (why.length < 4) why.push(`${s.kind} ${s.name} (line ${s.line})`); }
    }
    const pt = terms(f.path);
    const inPath = q.filter((t) => pt.some((x) => x === t || (t.length >= 4 && x.startsWith(t)))).length;
    if (inPath) { score += (3 * inPath) / q.length; why.push("path"); }
    const words = new Set(f.words.flatMap(terms));
    const used = q.filter((t) => words.has(t)).length;
    if (used) score += used / q.length;
    return { path: f.path, score: Math.round(score * 100) / 100, why, lines: f.lines, importedBy: f.importedBy.length };
  }).filter((h) => h.score > 0);
  // Files many others import break ties: they're where things are defined.
  return hits.sort((a, b) => b.score - a.score || b.importedBy - a.importedBy).slice(0, limit);
}

type Def = { path: string; line: number; end: number; kind: MapSymbol["kind"]; exported: boolean };
/**
 * How a call was tied to a declaration. "import": the calling file imports the file declaring it;
 * "same-file": declared in the calling file. Both are resolved. "unique": the only declaration of that
 * name in the map, a guess. "ambiguous": several declarations and nothing to choose between them.
 */
export type EdgeHow = "import" | "same-file" | "unique" | "ambiguous";
type Site = { file: MapFile; line: number; dotted: boolean };
type Index = { defs: Map<string, Def[]>; calls: Map<string, Site[]>; byPath: Map<string, MapFile> };

// Built once per map, in memory, from its outlines: nothing stored, nothing to recompute when a file changes.
const indexes = new WeakMap<CodeMap, Index>();
function indexOf(map: CodeMap): Index {
  let ix = indexes.get(map);
  if (ix) return ix;
  ix = { defs: new Map(), calls: new Map(), byPath: new Map() };
  for (const f of map.files) {
    ix.byPath.set(f.path, f);
    for (const s of f.symbols) {
      const d = ix.defs.get(s.name) ?? [];
      d.push({ path: f.path, line: s.line, end: s.end, kind: s.kind, exported: s.exported });
      ix.defs.set(s.name, d);
    }
    for (const [key, line] of f.calls ?? []) {
      const dotted = key.startsWith(".");
      const name = dotted ? key.slice(1) : key;
      const c = ix.calls.get(name) ?? [];
      c.push({ file: f, line, dotted });
      ix.calls.set(name, c);
    }
  }
  indexes.set(map, ix);
  return ix;
}

/**
 * Which declaration a call from a file reaches: the one the file imports, then one in the same file,
 * then the only one of that name; otherwise ambiguous. A method call (`x.name(`) only reaches a method,
 * or a function the file imports (`ns.name(` on `import * as ns`); a plain call never reaches a method.
 * Null when no declaration could be the callee (`/re/.test(` when the map's only `test` is a function).
 */
export function resolveCall(from: MapFile, dotted: boolean, defs: Def[]): { how: EdgeHow; def?: Def } | null {
  const imported = defs.filter((d) => d.path !== from.path && from.imports.includes(d.path) && (dotted ? d.exported || d.kind === "method" : d.exported && d.kind !== "method"));
  if (imported.length === 1) return { how: "import", def: imported[0] };
  const fit = defs.filter((d) => (d.kind === "method") === dotted || (!dotted && d.kind === "class"));
  const same = fit.filter((d) => d.path === from.path);
  if (same.length) return { how: "same-file", def: same[0] };
  if (imported.length > 1) return { how: "ambiguous" };
  if (fit.length === 1) return { how: "unique", def: fit[0] };
  return fit.length ? { how: "ambiguous" } : null;
}

/** The innermost declaration a line sits in. */
function enclosing(f: MapFile, line: number): MapSymbol | undefined {
  let best: MapSymbol | undefined;
  for (const s of f.symbols) if (s.line <= line && line <= s.end && s.kind !== "type" && (!best || s.line >= best.line)) best = s;
  return best;
}

const RESOLVED = (h: EdgeHow) => h === "import" || h === "same-file";
const at = (d: Def) => `${d.path}:${d.line}`;
export const CALLER_SITES = 60, CALLER_FILES = 25, SITES_PER_FILE = 10, CALLEES = 40, AFFECTED = 30;

/** Calls of a name, each with the declaration it reaches and the declaration it's made from. */
function callsOf(ix: Index, name: string) {
  const defs = ix.defs.get(name) ?? [];
  if (!defs.length) return [];
  return (ix.calls.get(name) ?? []).flatMap((c) => {
    const r = resolveCall(c.file, c.dotted, defs);
    return r ? [{ ...c, ...r, from: enclosing(c.file, c.line) }] : [];
  });
}

/**
 * Where a symbol is declared; who calls it (by file, with the calling declaration and line, each edge
 * tagged with how it was resolved); what it calls; the files that mention it without calling it; and,
 * with affected, the callers of its callers. Capped, with counts, to stay small for hub symbols.
 */
export function findSymbol(map: CodeMap, name: string, opts: { affected?: boolean } = {}) {
  const ix = indexOf(map);
  const defs = ix.defs.get(name) ?? [];
  const defPaths = new Set(defs.map((d) => d.path));
  const many = defs.length > 1;

  // Callers, grouped by file.
  const calls = callsOf(ix, name);
  const groups = new Map<string, { path: string; how: EdgeHow; sites: string[]; n: number }>();
  for (const c of calls) {
    const key = `${c.file.path}\0${c.how}\0${many && c.def ? at(c.def) : ""}`;
    const g = groups.get(key) ?? { path: c.file.path, how: c.how, ...(many && c.def ? { to: at(c.def) } : {}), sites: [], n: 0 };
    g.n++;
    g.sites.push(`${c.from?.name ?? "(top level)"}:${c.line}`);
    groups.set(key, g);
  }
  const ordered = [...groups.values()].sort((a, b) => Number(RESOLVED(b.how)) - Number(RESOLVED(a.how)) || Number(b.how === "unique") - Number(a.how === "unique") || b.n - a.n || a.path.localeCompare(b.path));
  let budget = CALLER_SITES;
  const callers = ordered.slice(0, CALLER_FILES).map(({ n, sites, ...g }) => {
    const shown = sites.slice(0, Math.max(1, Math.min(SITES_PER_FILE, budget)));
    budget -= shown.length;
    return { ...g, sites: shown, ...(n > shown.length ? { more: n - shown.length } : {}) };
  });
  const listed = callers.reduce((n, g) => n + g.sites.length, 0);

  // Callees: what each declaration (up to three) calls, when the map declares it.
  const callees: { name: string; how: EdgeHow; at?: string; from?: string }[] = [];
  const seen = new Set<string>();
  let external = 0;
  for (const d of defs.slice(0, 3)) {
    const f = ix.byPath.get(d.path)!;
    for (const [key, line] of f.calls ?? []) {
      if (line < d.line || line > d.end) continue;
      const dotted = key.startsWith(".");
      const callee = dotted ? key.slice(1) : key;
      const cd = ix.defs.get(callee);
      if (!cd?.length) { external++; continue; }
      const r = resolveCall(f, dotted, cd);
      if (!r || (dotted && r.how === "ambiguous")) { external++; continue; }
      const id = `${callee}\0${r.def ? at(r.def) : ""}`;
      if (seen.has(id)) continue;
      seen.add(id);
      callees.push({ name: callee, how: r.how, ...(r.def ? { at: at(r.def) } : {}), ...(many ? { from: at(d) } : {}) });
    }
  }
  callees.sort((a, b) => Number(RESOLVED(b.how)) - Number(RESOLVED(a.how)));

  // Files that mention it without calling it: types, references, re-exports.
  const callerPaths = new Set(calls.map((c) => c.file.path));
  const usedIn = map.files.filter((f) => !defPaths.has(f.path) && !callerPaths.has(f.path) && f.words.includes(name)).map((f) => ({ path: f.path, imports: f.imports.filter((i) => defPaths.has(i)) }));
  usedIn.sort((a, b) => b.imports.length - a.imports.length || a.path.localeCompare(b.path));

  // Affected: callers of the calling declarations, one level up, skipping ambiguous edges.
  let affected: string[] | undefined, moreAffected = 0;
  if (opts.affected) {
    const level1 = new Map<string, MapSymbol & { path: string }>();
    for (const c of calls) if (c.how !== "ambiguous" && c.from) level1.set(`${c.file.path}:${c.from.name}`, { ...c.from, path: c.file.path });
    const up = new Set<string>();
    for (const fn of level1.values()) {
      for (const c of callsOf(ix, fn.name)) {
        if (c.how === "ambiguous" || !c.def || c.def.path !== fn.path || c.def.line !== fn.line || !c.from) continue;
        const id = `${c.file.path}:${c.from.name}`;
        if (!level1.has(id)) up.add(id);
      }
    }
    affected = [...up].sort().slice(0, AFFECTED);
    moreAffected = Math.max(0, up.size - AFFECTED);
  }

  return {
    name, defs,
    callers, callSites: calls.length, callerFiles: groups.size, ...(calls.length > listed ? { moreCallSites: calls.length - listed } : {}),
    callees: callees.slice(0, CALLEES), ...(callees.length > CALLEES ? { moreCallees: callees.length - CALLEES } : {}), ...(external ? { externalCalls: external } : {}),
    usedIn: usedIn.slice(0, 20), moreUses: Math.max(0, usedIn.length - 20),
    ...(affected ? { affected, ...(moreAffected ? { moreAffected } : {}) } : {}),
  };
}

/** The map under a folder, compact: folders with their size, and files with what they export. */
export function mapView(map: CodeMap, prefix = "", detail = false) {
  const pre = prefix.replace(/^\/+|\/+$/g, "");
  const under = map.files.filter((f) => !pre || f.path === pre || f.path.startsWith(`${pre}/`));
  const folders = new Map<string, { files: number; lines: number }>();
  const files: any[] = [];
  for (const f of under) {
    const rest = pre && f.path !== pre ? f.path.slice(pre.length + 1) : f.path === pre ? f.path.split("/").pop()! : f.path;
    if (rest.includes("/") && !detail) {
      const dir = `${pre ? `${pre}/` : ""}${rest.split("/")[0]}`;
      const d = folders.get(dir) ?? { files: 0, lines: 0 };
      d.files++; d.lines += f.lines; folders.set(dir, d);
      continue;
    }
    files.push({
      path: f.path, lang: f.lang, lines: f.lines,
      exports: f.symbols.filter((s) => s.exported).map((s) => `${s.kind === "function" ? `${s.name}()` : s.name}:${s.line}`).slice(0, 40),
      ...(detail || under.length <= 8 ? { symbols: f.symbols.filter((s) => !s.exported).map((s) => `${s.name}:${s.line}`).slice(0, 60) } : {}),
      imports: f.imports.slice(0, 20), importedBy: f.importedBy.slice(0, 20),
    });
  }
  return { head: map.head, path: pre || "/", folders: [...folders].map(([path, d]) => ({ path, ...d })).sort((a, b) => b.lines - a.lines), files };
}
