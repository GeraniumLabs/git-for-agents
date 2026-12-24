// Read part of a file instead of all of it: a line range, or one declaration
// (read_symbol). Whole files are the biggest token cost for agents reading
// over MCP (src/coordinator.ts alone is ~100K tokens), so read_file caps what
// it returns and agents go search_code -> find_symbol -> read_symbol first.

import { langOf, outline, type MapSymbol } from "./codemap";

/** Lines read_file returns when no range is given, before it says "truncated". */
export const DEFAULT_MAX_LINES = 2000;
/** A ranged read never returns more than this many lines at once. */
export const HARD_MAX_LINES = 5000;

export interface Slice {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated?: string;
}

const numbered = (lines: string[], from: number) => {
  const w = String(from + lines.length - 1).length;
  return lines.map((l, i) => `${String(from + i).padStart(w)}\t${l}`).join("\n");
};

const toInt = (v: unknown) => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`line numbers must be numbers (got ${JSON.stringify(v)})`);
  return Math.trunc(n);
};

/**
 * Lines start..end (1-based, inclusive) of text, numbered like `cat -n`.
 * With no range, a short file comes back whole and unnumbered, as before; a
 * long one is cut at max lines with a note on how to read on.
 */
export function sliceLines(text: string, opts: { start?: unknown; end?: unknown; max?: unknown; numbers?: boolean } = {}): Slice {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  let start = toInt(opts.start);
  let end = toInt(opts.end);
  const max = Math.min(Math.max(toInt(opts.max) ?? DEFAULT_MAX_LINES, 1), HARD_MAX_LINES);
  if (start === undefined && end === undefined && total <= max) return { content: text, startLine: 1, endLine: total, totalLines: total };
  start = Math.max(start ?? 1, 1);
  if (start > total) throw new Error(`startLine ${start} is past the end: the file has ${total} lines`);
  const wanted = end === undefined ? max : Math.max(end, start) - start + 1;
  const cap = end === undefined ? max : Math.min(wanted, HARD_MAX_LINES);
  end = Math.min(start + cap - 1, total);
  const part = lines.slice(start - 1, end);
  const out: Slice = { content: opts.numbers === false ? part.join("\n") : numbered(part, start), startLine: start, endLine: end, totalLines: total };
  if (end < total && (opts.end === undefined || opts.end === null || opts.end === "" || wanted > cap)) {
    out.truncated = `truncated: lines ${start}-${end} of ${total}. Pass startLine ${end + 1} to read on, or use read_symbol for one function.`;
  }
  return out;
}

const COMMENT_OR_DECORATOR = /^\s*(\/\/|\/\*|\*|#(?!!)|@[\w.]+|\/\/\/|"""|--)/;

/** Where a declaration starting at line (1-based) ends, by braces or by indentation. */
export function declarationEnd(lines: string[], line: number, lang: string, symbols: MapSymbol[] = []): number {
  const i0 = line - 1;
  const indent = (l: string) => l.length - l.trimStart().length;
  const base = indent(lines[i0] ?? "");
  if (lang === "python") {
    let last = i0;
    for (let i = i0 + 1; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim()) continue;
      if (indent(l) <= base) break;
      last = i;
    }
    return last + 1;
  }
  // Brace languages: count { } outside strings and comments, from the declaration line.
  const starts = new Set(symbols.map((s) => s.line));
  let depth = 0;
  let parens = 0;
  let opened = false;
  let inBlock = false;
  let quote: string | null = null;
  const tpl: number[] = []; // brace depths where a template literal's ${ ... } began
  for (let i = i0; i < lines.length && i < i0 + 20000; i++) {
    const l = lines[i];
    let prev = ""; // the last code character before this one, to tell a regex from a division
    for (let j = 0; j < l.length; j++) {
      const c = l[j];
      if (inBlock) { if (c === "*" && l[j + 1] === "/") { inBlock = false; j++; } continue; }
      if (quote) {
        if (c === "\\") { j++; continue; }
        if (quote === "`" && c === "$" && l[j + 1] === "{") { tpl.push(depth); depth++; quote = null; j++; prev = "{"; continue; }
        if (c === quote) { quote = null; prev = c; }
        continue;
      }
      if (c === " " || c === "\t") continue;
      if (c === "/" && l[j + 1] === "/") break;
      if (c === "/" && l[j + 1] === "*") { inBlock = true; j++; continue; }
      if (c === "/" && lang !== "python" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /\b(return|typeof|case)$/.test(l.slice(0, j).trimEnd()))) {
        // A regex literal: skip to its closing slash, past classes and escapes.
        let cls = false;
        for (j++; j < l.length; j++) {
          if (l[j] === "\\") { j++; continue; }
          if (l[j] === "[") cls = true; else if (l[j] === "]") cls = false; else if (l[j] === "/" && !cls) break;
        }
        prev = "/";
        continue;
      }
      prev = c;
      if (c === '"' || c === "`" || (c === "'" && lang !== "rust")) { quote = c; continue; }
      if (c === "{") { depth++; opened = true; }
      else if (c === "}") { depth--; if (tpl.length && depth === tpl[tpl.length - 1]) { tpl.pop(); quote = "`"; } }
      else if (c === "(") parens++;
      else if (c === ")") parens--;
      else if (c === ";" && !opened && depth === 0 && parens <= 0) return i + 1; // type X = ...; or a one-line const
    }
    // Judged at the end of a line, so an object type in a signature ({ a: string }) doesn't end it.
    if (opened && depth <= 0 && parens <= 0 && !quote) return i + 1;
    // Strings other than template literals end at the line.
    if (quote && quote !== "`") quote = null;
    // A declaration with no body (overload, abstract method) ends before the next one.
    if (!opened && starts.has(i + 2)) return i + 1;
  }
  // No braces found: up to the next declaration at the same or a lower indent.
  const next = symbols.find((s) => s.line > line && indent(lines[s.line - 1] ?? "") <= base);
  return next ? Math.max(line, next.line - 1) : lines.length;
}

/** Comment and decorator lines directly above a declaration, so its docs come with it. */
function leadingStart(lines: string[], line: number) {
  let i = line - 1;
  while (i > 0 && COMMENT_OR_DECORATOR.test(lines[i - 1]) && lines[i - 1].trim()) i--;
  return i + 1;
}

export interface SymbolRead extends Slice {
  symbol: string;
  kind: MapSymbol["kind"];
  line: number;
  others?: { line: number; kind: MapSymbol["kind"] }[];
}

/**
 * One declaration's text, with the comments above it, numbered. When the name
 * is declared more than once in the file, line picks which (else the first) and
 * the rest are listed so the caller can ask again.
 */
export function readSymbol(path: string, text: string, name: string, opts: { line?: unknown; numbers?: boolean } = {}): SymbolRead | null {
  const { symbols } = outline(path, text);
  const all = symbols.filter((s) => s.name === name);
  if (!all.length) return null;
  const want = toInt(opts.line);
  const pick = want === undefined ? all[0] : all.reduce((a, b) => Math.abs(b.line - want) < Math.abs(a.line - want) ? b : a);
  const lines = text.split("\n");
  const end = declarationEnd(lines, pick.line, langOf(path), symbols);
  const start = leadingStart(lines, pick.line);
  const s = sliceLines(text, { start, end, numbers: opts.numbers });
  const others = all.filter((x) => x !== pick).map((x) => ({ line: x.line, kind: x.kind }));
  return { ...s, symbol: name, kind: pick.kind, line: pick.line, ...(others.length ? { others } : {}) };
}
