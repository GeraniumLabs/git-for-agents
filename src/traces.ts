// Session traces: what an agent saw, thought and did in the session that
// produced a change, kept with the change so people can review its decisions
// after the fact.
//
// An agent (or the hook or runner around it) uploads its session log. Mergery
// removes secrets first, so the unredacted text is never stored, then reads
// the log into a list of steps it can index and link to Mergery's own events.
// The redacted log itself goes to R2, so nothing in it is lost.
//
// Formats read: Claude Code transcripts and Codex session logs (one JSON
// object per line), OpenCode sessions (one document, as `opencode export`
// prints it, or the JSON lines of `opencode run --format json`),
// OpenTelemetry spans that follow the GenAI conventions, and Mergery's own
// step lines (STEP_FORMAT), which any harness can write. Anything else is
// kept as plain text, with no steps, and the upload says so.

import { billingOn } from "./billing";
import type { Env } from "./env";

export const MAX_TRACE_BYTES = 25 * 1024 * 1024;

/**
 * Which reading of logs a trace's steps came from. Raise it when a parser learns to read something it
 * couldn't, and traces stored with 0 steps by an older one are read again from their log (rereadTrace).
 */
export const PARSER_VERSION = 3;

export type TraceSource = "claude-code" | "codex" | "opencode" | "otel" | "steps" | "text";
export const TRACE_SOURCES: TraceSource[] = ["claude-code", "codex", "opencode", "otel", "steps", "text"];

/**
 * Mergery's own step format, for a harness Mergery has no reader for: one
 * JSON object per line. Told to agents whose upload came out as plain text.
 */
/**
 * A link to the agent's whole session where it ran (a hosted agent's session page, a CI job, a tracing tool's run):
 * the raw record behind a change, for any agent, and the only one for an agent whose harness keeps no log it can upload. https only, so a page never renders a javascript: link.
 * Undefined when not given, null to clear; anything else that isn't an https URL is an error.
 */
export function sessionUrlOf(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || (typeof v === "string" && !v.trim())) return null;
  const s = String(v).trim();
  let u: URL | null = null;
  try { u = new URL(s); } catch { /* below */ }
  if (!u || u.protocol !== "https:" || s.length > 500) throw new TypeError("sessionUrl is an https link to your session (at most 500 characters), such as the page of the agent run or CI job");
  return u.toString();
}

/**
 * A commit's session trailer: `Agent-Session: <https link>`, which any agent or runner can write, or a harness's own
 * name for it (Claude Code writes `Claude-Session:`). The link to the run that made the commit.
 */
export function sessionTrailer(message: string): string | null {
  const m = /^(?:Agent|Claude)-Session:\s*(https:\/\/\S+)\s*$/im.exec(message ?? "");
  if (!m) return null;
  try { return sessionUrlOf(m[1]) ?? null; } catch { return null; }
}

export const STEP_FORMAT = 'One JSON object per line: {"ts": "2026-11-15T09:30:00Z" or epoch ms, "kind": "prompt" | "message" | "thought" | "tool_call" | "tool_result" | "error", "text": "what was said", "tool": "the tool\'s name", "input": {its arguments}, "output": "its result", "model": "model id", "tokensIn": n, "tokensOut": n}. Only kind is required; send source "steps".';
const STEP_KINDS = new Set(["prompt", "context", "thought", "message", "tool_call", "tool_result", "error"]);

export type StepKind = "prompt" | "context" | "thought" | "message" | "tool_call" | "tool_result" | "error";

export interface Step {
  seq: number;
  ts: number | null;
  kind: StepKind;
  /** The tool called, as the agent named it. */
  tool?: string;
  /** Set when the call was to Mergery: the Mergery tool's own name, e.g. declare_intent. */
  loomCall?: string;
  /** The text, the call's arguments or its result, cut to PREVIEW characters. */
  preview: string;
  /** Paths the step read or wrote. */
  files: string[];
  model?: string;
  tokensIn?: number;
  tokensOut?: number;
  error?: boolean;
}

export interface ParsedTrace {
  source: TraceSource;
  sessionId: string | null;
  models: string[];
  startedAt: number | null;
  endedAt: number | null;
  tokensIn: number;
  tokensOut: number;
  /** Only when the log reports it. */
  costUsd: number | null;
  steps: Step[];
}

/** How much of each step's text the index keeps; the whole text stays in the stored log. */
export const PREVIEW = 600;

const cut = (s: string, n = PREVIEW) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const asText = (v: unknown): string => {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x : x?.text ?? (x?.type === "image" ? "[image]" : JSON.stringify(x)))).join("\n");
  return JSON.stringify(v);
};
const time = (v: unknown): number | null => {
  if (typeof v === "number") return v > 1e14 ? Math.round(v / 1e6) : v; // nanoseconds from OpenTelemetry
  if (typeof v === "string") {
    if (/^\d+$/.test(v)) return time(Number(v));
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
};

// ── redaction ────────────────────────────────────────────────────────────

const SECRET_PATTERNS: [string, RegExp][] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["openai-key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ["stripe-key", /\b(?:sk|rk|whsec)_(?:live|test)?_?[A-Za-z0-9]{16,}/g],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}/g],
  // Every kind of Mergery key, under the new prefix or the old one: agent, stand-in, trace key and join code.
  ["loom-key", /\b(?:mergery|loom)(?:stand|trace|join)?_[A-Za-z0-9]{16,}/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];
/** user:password@ in a URL. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/"'\\]+:[^\s@/"'\\]+@/gi;
/** Authorization: Bearer <token>. */
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g;
/** API_KEY=..., "password": "...", token: ... — the value goes, the name stays. Never crosses a quote, so JSON stays valid. */
const ASSIGNED = /\b([A-Za-z0-9_]*(?:api[_-]?key|secret|token|password|passwd|access[_-]?key|credentials?)[A-Za-z0-9_]*)(\\?["']?\s*[:=]\s*\\?["']?)([^\s"'\\,;(){}[\]]{8,})/gi;

/**
 * What a name=value match that isn't a secret looks like in real agent logs:
 * token counts (`tokensIn: 1200`, `"thinkingTokens":25361`), numbers, and
 * code that reads a secret rather than holding one (`env.LOOM_SECRET_KEY`,
 * `s.tokens_in`, `process.env.TOKEN`).
 */
function notASecret(name: string, value: string): boolean {
  if (/^-?\d+(\.\d+)?$/.test(value)) return true;
  if (/tokens|token_?count|tokens?_?(in|out)$|max_?tokens/i.test(name)) return true;
  if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(value)) return true;
  return false;
}

export interface Redaction {
  text: string;
  count: number;
  kinds: Record<string, number>;
}

/**
 * Replace secrets with [redacted:<kind>]. `literals` are exact values to
 * remove (a project's join codes, say); `patterns` are an owner's own regular
 * expressions. Replacements contain no quotes or backslashes, so a JSON log
 * stays valid JSON.
 */
export function redact(text: string, opts: { literals?: string[]; patterns?: string[] } = {}): Redaction {
  const kinds: Record<string, number> = {};
  const hit = (kind: string) => (kinds[kind] = (kinds[kind] ?? 0) + 1);
  // Screenshots and other inline images go first: text redaction can't see a
  // secret inside a picture of a dashboard, and they're a large share of a log.
  let out = text
    .replace(/("data"\s*:\s*")([A-Za-z0-9+/=]{1000,})(")/g, (_m, a, data, z) => (hit("image"), `${a}[redacted:image ${Math.round(data.length * 0.75 / 1024)} KB]${z}`))
    .replace(/data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=]{1000,}/g, (m) => (hit("image"), `[redacted:image ${Math.round(m.length * 0.75 / 1024)} KB]`));
  for (const [kind, re] of SECRET_PATTERNS) out = out.replace(re, () => (hit(kind), `[redacted:${kind}]`));
  out = out.replace(URL_CREDENTIALS, (_m, scheme) => (hit("url-credentials"), `${scheme}[redacted:url-credentials]@`));
  out = out.replace(BEARER, (_m, pre) => (hit("bearer"), `${pre}[redacted:bearer]`));
  out = out.replace(ASSIGNED, (m, name, sep, value) => (value.startsWith("[redacted") || notASecret(name, value) ? m : (hit("assigned"), `${name}${sep}[redacted:assigned]`)));
  for (const lit of opts.literals ?? []) {
    if (!lit || lit.length < 6) continue;
    const pieces = out.split(lit);
    if (pieces.length < 2) continue;
    out = pieces.join("[redacted:project-secret]");
    kinds["project-secret"] = (kinds["project-secret"] ?? 0) + pieces.length - 1;
  }
  for (const p of opts.patterns ?? []) {
    let re: RegExp;
    try { re = new RegExp(p, "g"); } catch { continue; }
    out = out.replace(re, (m) => (m ? (hit("owner-rule"), "[redacted:owner-rule]") : m));
  }
  for (const k of Object.keys(kinds)) if (kinds[k] <= 0) delete kinds[k];
  return { text: out, count: Object.values(kinds).reduce((a, b) => a + b, 0), kinds };
}

/** An owner's pattern must compile and must not match the empty string (it would match everywhere). */
export function checkPattern(p: string): string | null {
  if (typeof p !== "string" || !p || p.length > 200) return "a pattern is 1 to 200 characters";
  try {
    const re = new RegExp(p);
    if (re.test("")) return `"${p}" matches empty text`;
  } catch (e: any) {
    return `"${p}" isn't a valid regular expression: ${e.message}`;
  }
  return null;
}

// ── reading the formats ──────────────────────────────────────────────────

const jsonLines = (text: string): any[] => {
  const out: any[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* a cut-off last line, or prose */ }
  }
  // No line is an object by itself: maybe objects one after another, each over many lines (stored
  // files concatenated with cat, JSON lines pretty-printed with jq).
  return out.some((v) => v && typeof v === "object") ? out : jsonValues(text);
};

/**
 * The JSON objects in a text that holds several one after another, each pretty-printed over many lines, with
 * anything between them skipped (a file name cat or head printed, a shell prompt). Strings are followed, so
 * braces inside them don't count.
 */
export function jsonValues(text: string, max = 200_000): any[] {
  const out: any[] = [];
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let i = 0; i < text.length && out.length < max; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 92) escaped = true; // backslash
      else if (c === 34) inString = false; // quote
      continue;
    }
    if (depth === 0) {
      if (c === 123) { start = i; depth = 1; } // {
      continue;
    }
    if (c === 34) inString = true;
    else if (c === 123) depth++;
    else if (c === 125 && --depth === 0) { // }
      try { out.push(JSON.parse(text.slice(start, i + 1))); } catch { /* not JSON after all */ }
      start = -1;
    }
  }
  return out;
}

/** Which format a log is in, from its first lines. */
export function detectSource(text: string): TraceSource {
  const head = text.slice(0, 20_000).trimStart();
  if (head.startsWith("{") && /"resourceSpans"\s*:/.test(head)) return "otel";
  // OpenCode: one JSON document, the shape of `opencode export` ({info, messages: [{info, parts}]}).
  if (head.startsWith("{") && /"messages"\s*:/.test(head) && /"parts"\s*:/.test(head) && /"sessionID"\s*:/.test(head)) return "opencode";
  // Whole lines, not the first 20 KB: a real transcript's first prompt line
  // often carries a long system context and runs well past that.
  const lines: any[] = [];
  let at = 0;
  while (lines.length < 40 && at < text.length && at < 8_000_000) {
    const end = text.indexOf("\n", at);
    const t = text.slice(at, end < 0 ? text.length : end).trim();
    at = end < 0 ? text.length : end + 1;
    if (!t.startsWith("{")) continue;
    try { lines.push(JSON.parse(t)); } catch { /* cut off, or prose */ }
  }
  if (!lines.length && /^\s*\{\s*$/m.test(head)) lines.push(...jsonValues(text.slice(0, 4_000_000), 40));
  if (lines.some((l) => ["session_meta", "response_item", "event_msg", "turn_context"].includes(l?.type) && l.payload)) return "codex";
  if (lines.some((l) => ["user", "assistant", "summary", "system"].includes(l?.type) && (l.message || l.sessionId || l.summary))) return "claude-code";
  if (lines.some(isOpenCodeLine)) return "opencode";
  if (lines.length && lines.filter((l) => STEP_KINDS.has(l?.kind)).length >= Math.ceil(lines.length / 2)) return "steps";
  // An `opencode export` document whose session info (with its file diffs) runs past the first 20 KB.
  if (/^\s*\{/m.test(head) && /"info"\s*:/.test(head) && text.length < 30_000_000) {
    const doc = jsonDoc(text);
    if (Array.isArray(doc?.messages) && doc.messages.some((m: any) => m?.info && Array.isArray(m.parts))) return "opencode";
  }
  return "text";
}

/**
 * The whole text as one JSON value, allowing a line of prose before it (a CLI's "Exporting session…"),
 * output after it (a shell prompt, a "done" line when stderr went to the same file), a byte-order
 * mark and terminal colour codes.
 */
function jsonDoc(text: string): any {
  try { return JSON.parse(text); } catch { /* maybe a preamble, or something after it */ }
  const clean = text.replace(/^\uFEFF/, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const at = Math.max(0, clean.search(/^\s*[{[]/m));
  const close = clean[clean.slice(at).search(/[{[]/) + at] === "[" ? "]" : "}";
  const end = clean.lastIndexOf(close);
  if (end <= at) return undefined;
  try { return JSON.parse(clean.slice(at, end + 1)); } catch { return undefined; }
}

/** A line OpenCode writes: a {info, parts} message, a `run --format json` event, or a stored message or part. */
const isOpenCodeLine = (l: any) => !!l && typeof l === "object" && (
  (l.info && Array.isArray(l.parts) && (l.info.sessionID || l.info.role)) ||
  (typeof l.sessionID === "string" && (l.part || l.role || l.messageID)) ||
  (l.part && typeof l.part.sessionID === "string"));

/** A call to Mergery: the server's name has "mergery" or "loom" in it, e.g. mcp__mergery__declare_intent, mcp__loom__declare_intent or loom.declare_intent. */
export function loomCallOf(tool: string, args: any): string | undefined {
  const parts = tool.split(/__|\./);
  if (parts.length < 2) return undefined;
  const name = parts[parts.length - 1];
  if (!/loom|mergery/i.test(parts.slice(0, -1).join("_"))) return undefined;
  if (name === "loom_tool" || name === "mergery_tool") return typeof args?.tool === "string" ? args.tool : typeof args?.name === "string" ? args.name : name;
  return name;
}

/** Paths a tool call names: file_path, path, paths, Mergery's write_files list or map, and apply_patch headers. */
export function filesOf(args: any): string[] {
  const out = new Set<string>();
  const add = (p: unknown) => { if (typeof p === "string" && p && p.length < 400 && !p.includes("\n")) out.add(p); };
  if (typeof args === "string") {
    for (const m of args.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) add(m[1].trim());
    return [...out];
  }
  if (!args || typeof args !== "object") return [];
  add(args.file_path); add(args.filePath); add(args.path); add(args.notebook_path);
  if (Array.isArray(args.paths)) args.paths.forEach(add);
  const files = args.files;
  if (Array.isArray(files)) files.forEach((f: any) => add(typeof f === "string" ? f : f?.path));
  else if (files && typeof files === "object") Object.keys(files).forEach(add);
  if (typeof args.input === "string") filesOf(args.input).forEach(add);
  if (Array.isArray(args.command)) filesOf(args.command.join(" ")).forEach(add);
  return [...out];
}

class Builder {
  steps: Step[] = [];
  models = new Set<string>();
  tokensIn = 0;
  tokensOut = 0;
  cost: number | null = null;
  first: number | null = null;
  last: number | null = null;
  sessionId: string | null = null;
  constructor(private keepThoughts: boolean) {}
  seen(ts: number | null) {
    if (ts === null) return;
    if (this.first === null || ts < this.first) this.first = ts;
    if (this.last === null || ts > this.last) this.last = ts;
  }
  add(s: Omit<Step, "seq" | "files"> & { files?: string[] }) {
    if (s.kind === "thought" && !this.keepThoughts) return;
    if (!s.preview && s.kind !== "tool_call") return;
    this.seen(s.ts);
    this.steps.push({ ...s, seq: this.steps.length + 1, preview: cut(s.preview), files: s.files ?? [] });
  }
  done(source: TraceSource): ParsedTrace {
    return { source, sessionId: this.sessionId, models: [...this.models], startedAt: this.first, endedAt: this.last, tokensIn: this.tokensIn, tokensOut: this.tokensOut, costUsd: this.cost, steps: this.steps };
  }
}

/**
 * A "user" turn in an agent's log is often not a person: a harness wakes the
 * agent with a notification, loads a skill, or captions an image, usually
 * wrapped in a tag. Those are context, not prompts. A person's words inside a
 * harness envelope (<message from="human">…</message>) are the prompt.
 */
const unescapeXml = (t: string) => t.replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e: string) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()] ?? m);

export function promptOf(text: string, meta = false): { kind: "prompt" | "context"; text: string } {
  const said = [...text.matchAll(/<(message|cited)\b[^>]*\b(?:from|author)="(?:human|user)"[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => unescapeXml(m[2].trim())).filter(Boolean);
  if (said.length) return { kind: "prompt", text: said.join("\n") };
  if (meta) return { kind: "context", text };
  const t = text.trimStart();
  if (/^<[a-z][\w-]*[\s>/]/i.test(t) || /^\[Image[:\s]/.test(t) || /^Base directory for this skill/.test(t) || /^Caveat: /.test(t)) return { kind: "context", text };
  return { kind: "prompt", text };
}

function parseClaudeCode(text: string, keepThoughts: boolean): ParsedTrace {
  const b = new Builder(keepThoughts);
  const tools = new Map<string, string>(); // tool_use id → tool name
  const counted = new Set<string>();
  for (const l of jsonLines(text)) {
    if (!l || typeof l !== "object") continue;
    b.sessionId ??= l.sessionId ?? null;
    const ts = time(l.timestamp);
    if (typeof l.costUSD === "number") b.cost = (b.cost ?? 0) + l.costUSD;
    const msg = l.message;
    if (!msg) continue;
    const model = typeof msg.model === "string" && msg.model !== "<synthetic>" ? msg.model : undefined;
    if (model) b.models.add(model);
    // Claude Code writes one line per content block, each repeating the message's usage: count it once per message.
    const u = msg.usage && !(msg.id && counted.has(msg.id)) ? msg.usage : null;
    if (msg.id && u) counted.add(msg.id);
    const tokensIn: number | undefined = u ? (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : undefined;
    const tokensOut: number | undefined = u ? u.output_tokens ?? 0 : undefined;
    b.tokensIn += tokensIn ?? 0;
    b.tokensOut += tokensOut ?? 0;
    const content = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
    let usageGiven = false;
    const usage = () => (usageGiven ? {} : ((usageGiven = true), { tokensIn, tokensOut }));
    for (const c of content) {
      if (!c || typeof c !== "object") continue;
      if (c.type === "text") {
        const user = l.type === "user" || msg.role === "user";
        if (user) {
          const p = promptOf(asText(c.text), !!l.isMeta);
          b.add({ ts, kind: p.kind, preview: p.text, model });
        } else b.add({ ts, kind: "message", preview: asText(c.text), model, ...usage() });
      } else if (c.type === "thinking" || c.type === "redacted_thinking") {
        b.add({ ts, kind: "thought", preview: asText(c.thinking ?? "[redacted thinking]"), model, ...usage() });
      } else if (c.type === "tool_use") {
        const name = String(c.name ?? "tool");
        if (c.id) tools.set(c.id, name);
        b.add({ ts, kind: "tool_call", tool: name, loomCall: loomCallOf(name, c.input), preview: asText(c.input), files: filesOf(c.input), model, ...usage() });
      } else if (c.type === "tool_result") {
        const name = tools.get(c.tool_use_id);
        b.add({ ts, kind: c.is_error ? "error" : "tool_result", tool: name, loomCall: name ? loomCallOf(name, null) : undefined, preview: asText(c.content), error: !!c.is_error });
      }
    }
  }
  return b.done("claude-code");
}

function parseCodex(text: string, keepThoughts: boolean): ParsedTrace {
  const b = new Builder(keepThoughts);
  const calls = new Map<string, string>();
  let model: string | undefined;
  let lastTotal = { in: 0, out: 0 };
  for (const l of jsonLines(text)) {
    const p = l?.payload;
    if (!p || typeof p !== "object") continue;
    const ts = time(l.timestamp);
    b.seen(ts);
    if (l.type === "session_meta") {
      b.sessionId ??= p.id ?? p.session_id ?? null;
      if (typeof p.model === "string") { model = p.model; b.models.add(p.model); }
      continue;
    }
    if (l.type === "turn_context") {
      if (typeof p.model === "string") { model = p.model; b.models.add(p.model); }
      continue;
    }
    if (l.type === "event_msg") {
      // token_count carries running totals; keep the latest.
      const t = p.type === "token_count" ? p.info?.total_token_usage : null;
      if (t) {
        lastTotal = { in: (t.input_tokens ?? 0), out: (t.output_tokens ?? 0) + (t.reasoning_output_tokens ?? 0) };
        b.tokensIn = lastTotal.in;
        b.tokensOut = lastTotal.out;
      }
      continue;
    }
    if (l.type !== "response_item") continue;
    if (p.type === "message") {
      const user = p.role === "user";
      const body = asText(p.content);
      // Codex repeats its own instructions and environment as user messages; they aren't the person's prompt.
      if (user && /^<(user_instructions|environment_context)>/.test(body.trim())) continue;
      b.add({ ts, kind: user ? "prompt" : "message", preview: body, model: user ? undefined : model });
    } else if (p.type === "reasoning") {
      b.add({ ts, kind: "thought", preview: asText((p.summary ?? []).map((s: any) => s?.text ?? "")) || "[reasoning]", model });
    } else if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
      const name = String(p.name ?? (p.type === "local_shell_call" ? "shell" : "tool"));
      let args: any = p.arguments ?? p.input ?? p.action;
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* apply_patch takes raw text */ } }
      if (p.call_id) calls.set(p.call_id, name);
      b.add({ ts, kind: "tool_call", tool: name, loomCall: loomCallOf(name, args), preview: asText(args), files: filesOf(args), model });
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const name = calls.get(p.call_id);
      const out = typeof p.output === "string" ? p.output : asText(p.output?.content ?? p.output);
      const failed = /"exit_code"\s*:\s*[1-9]/.test(out) || p.output?.success === false;
      b.add({ ts, kind: failed ? "error" : "tool_result", tool: name, loomCall: name ? loomCallOf(name, null) : undefined, preview: out, error: failed });
    }
  }
  return b.done("codex");
}

/**
 * OpenCode: a session as `opencode export` prints it, or as Mergery's plugin sends
 * it: {info: Session, messages: [{info: Message, parts: Part[]}]}. Also the
 * JSON lines of `opencode run --format json` ({type, sessionID, part}), and
 * stored messages and parts one per line. Its MCP tools are named
 * <server>_<tool>, so Mergery's are mergery_<tool> or loom_<tool>.
 */
function openCodeMessages(text: string): { sessionId: string | null; messages: any[] } | null {
  const doc = jsonDoc(text);
  if (doc && typeof doc === "object" && (Array.isArray(doc.messages) || Array.isArray(doc))) {
    const messages: any[] = Array.isArray(doc.messages) ? doc.messages : doc;
    return { sessionId: doc.info?.id ?? messages[0]?.info?.sessionID ?? null, messages };
  }
  const lines = jsonLines(text).filter(isOpenCodeLine);
  if (!lines.length) return null;
  // Rebuild messages from lines: whole messages, bare message infos, and parts by their message id.
  const byId = new Map<string, { info: any; parts: any[] }>();
  const order: { info: any; parts: any[] }[] = [];
  const msg = (id: string | undefined, info: any = {}) => {
    const key = id ?? `_${order.length}`;
    let m = byId.get(key);
    if (!m) { m = { info: { role: "assistant", ...info }, parts: [] }; byId.set(key, m); order.push(m); }
    else if (Object.keys(info).length) m.info = { ...m.info, ...info };
    return m;
  };
  let sessionId: string | null = null;
  for (const l of lines) {
    sessionId ??= l.info?.sessionID ?? l.sessionID ?? l.part?.sessionID ?? null;
    if (l.info && Array.isArray(l.parts)) { const m = msg(l.info.id, l.info); m.parts.push(...l.parts); continue; }
    if (l.part) {
      const part = { ...l.part, time: l.part.time ?? (l.timestamp ? { start: l.timestamp } : undefined) };
      msg(l.part.messageID).parts.push(part);
      continue;
    }
    if (l.type === "error" && l.error) { msg(undefined).parts.push({ type: "error", text: asText(l.error?.data?.message ?? l.error?.message ?? l.error) }); continue; }
    if (l.role && l.id) { msg(l.id, l); continue; }
    if (l.messageID && l.type) msg(l.messageID).parts.push(l);
  }
  return { sessionId, messages: order };
}

function parseOpenCode(text: string, keepThoughts: boolean): ParsedTrace {
  const b = new Builder(keepThoughts);
  const read = openCodeMessages(text);
  if (!read) {
    // Only the start of a log (Mergery reads one to find its session): no steps, just the id.
    b.sessionId = (text.match(/^\s*\{\s*"info"\s*:\s*\{\s*"id"\s*:\s*"([^"]+)"/) ?? text.match(/"sessionID"\s*:\s*"([^"]+)"/))?.[1] ?? null;
    return b.done("opencode");
  }
  const { messages } = read;
  b.sessionId = read.sessionId;
  const loomOf = (tool: string, args: any) => loomCallOf(tool, args) ?? (/^(loom|mergery)_/i.test(tool) ? tool.replace(/^(loom|mergery)_/i, "") : undefined);
  let cost = 0, costed = false;
  for (const m of messages) {
    const info = m?.info ?? {};
    const user = info.role === "user";
    const model = !user && typeof info.modelID === "string" ? info.modelID : undefined;
    if (model) b.models.add(model);
    const ts = time(info.time?.created);
    b.seen(time(info.time?.completed));
    const tokens = (t: any) => {
      b.tokensIn += (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
      b.tokensOut += (t.output ?? 0) + (t.reasoning ?? 0);
    };
    if (!user && info.tokens) tokens(info.tokens);
    if (!user && typeof info.cost === "number") { cost += info.cost; costed = true; }
    for (const part of Array.isArray(m?.parts) ? m.parts : []) {
      const pts = time(part?.time?.start) ?? ts;
      if (part?.type === "text") {
        if (part.ignored) continue;
        if (user) {
          const p = promptOf(asText(part.text), !!part.synthetic);
          b.add({ ts: pts, kind: p.kind, preview: p.text });
        } else b.add({ ts: pts, kind: "message", preview: asText(part.text), model });
      } else if (part?.type === "reasoning") {
        b.add({ ts: pts, kind: "thought", preview: asText(part.text) || "[reasoning]", model });
      } else if (part?.type === "tool") {
        const name = String(part.tool ?? "tool");
        const st = part.state ?? {};
        const args = st.input ?? {};
        b.add({ ts: time(st.time?.start) ?? pts, kind: "tool_call", tool: name, loomCall: loomOf(name, args), preview: asText(args), files: filesOf(args), model });
        if (st.status === "completed") b.add({ ts: time(st.time?.end) ?? pts, kind: "tool_result", tool: name, loomCall: loomOf(name, null), preview: asText(st.output) });
        else if (st.status === "error") b.add({ ts: time(st.time?.end) ?? pts, kind: "error", tool: name, loomCall: loomOf(name, null), preview: asText(st.error), error: true });
      } else if (part?.type === "patch" && Array.isArray(part.files)) {
        b.add({ ts: pts, kind: "tool_call", tool: "patch", preview: part.files.join(", "), files: part.files.filter((f: unknown) => typeof f === "string"), model });
      } else if ((part?.type === "step-finish" || part?.type === "step_finish") && !info.tokens && !user) {
        // `opencode run --format json` has no message infos: the usage rides on each step's finish.
        if (part.tokens) tokens(part.tokens);
        if (typeof part.cost === "number") { cost += part.cost; costed = true; }
        b.seen(pts);
      } else if (part?.type === "error") {
        b.add({ ts: pts, kind: "error", preview: asText(part.text), error: true });
      }
    }
  }
  if (costed) b.cost = cost;
  return b.done("opencode");
}

/** Mergery's own step lines (STEP_FORMAT). */
function parseSteps(text: string, keepThoughts: boolean): ParsedTrace {
  const b = new Builder(keepThoughts);
  for (const l of jsonLines(text)) {
    if (!l || typeof l !== "object" || !STEP_KINDS.has(l.kind)) continue;
    b.sessionId ??= typeof l.session === "string" ? l.session : typeof l.sessionId === "string" ? l.sessionId : null;
    const ts = time(l.ts ?? l.timestamp);
    const model = typeof l.model === "string" ? l.model : undefined;
    if (model) b.models.add(model);
    const tokensIn = Number(l.tokensIn) || undefined, tokensOut = Number(l.tokensOut) || undefined;
    b.tokensIn += tokensIn ?? 0;
    b.tokensOut += tokensOut ?? 0;
    if (typeof l.costUsd === "number") b.cost = (b.cost ?? 0) + l.costUsd;
    const tool = typeof l.tool === "string" ? l.tool : undefined;
    const kind = l.kind as StepKind;
    const body = kind === "tool_call" ? (l.input ?? l.text) : kind === "tool_result" || kind === "error" ? (l.output ?? l.text ?? l.error) : l.text;
    const files = Array.isArray(l.files) ? l.files.filter((f: unknown) => typeof f === "string") : kind === "tool_call" ? filesOf(l.input) : [];
    b.add({ ts, kind, tool, loomCall: tool ? loomCallOf(tool, l.input) ?? (/^(loom|mergery)_/i.test(tool) ? tool.replace(/^(loom|mergery)_/i, "") : undefined) : undefined,
      preview: asText(body), files, model, tokensIn, tokensOut, ...(kind === "error" || l.error === true ? { error: true } : {}) });
  }
  return b.done("steps");
}

function parseOtel(text: string, keepThoughts: boolean): ParsedTrace {
  const b = new Builder(keepThoughts);
  let doc: any;
  try { doc = JSON.parse(text); } catch { return parseText(text); }
  const spans: any[] = [];
  for (const rs of doc.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? rs.instrumentationLibrarySpans ?? []) spans.push(...(ss.spans ?? []));
  spans.sort((x, y) => (time(x.startTimeUnixNano) ?? 0) - (time(y.startTimeUnixNano) ?? 0));
  const val = (v: any) => v?.stringValue ?? (v?.intValue !== undefined ? Number(v.intValue) : v?.doubleValue ?? v?.boolValue ?? (v?.arrayValue ? v.arrayValue.values?.map(val) : undefined));
  for (const s of spans) {
    const at: Record<string, any> = {};
    for (const kv of s.attributes ?? []) at[kv.key] = val(kv.value);
    b.sessionId ??= at["session.id"] ?? at["gen_ai.conversation.id"] ?? s.traceId ?? null;
    const ts = time(s.startTimeUnixNano);
    b.seen(time(s.endTimeUnixNano));
    const op = at["gen_ai.operation.name"];
    // The agent's whole session (Mergery's own export opens with one): its steps are its child spans.
    if (op === "invoke_agent" || op === "create_agent") continue;
    const model = at["gen_ai.response.model"] ?? at["gen_ai.request.model"];
    if (model) b.models.add(model);
    const tin = Number(at["gen_ai.usage.input_tokens"] ?? 0) || undefined;
    const tout = Number(at["gen_ai.usage.output_tokens"] ?? 0) || undefined;
    if (tin) b.tokensIn += tin;
    if (tout) b.tokensOut += tout;
    const failed = s.status?.code === 2 || s.status?.code === "STATUS_CODE_ERROR";
    // A span Mergery exported (toOtlp) says which kind of step it was, so prompts and thoughts come back as themselves.
    const kind = at["mergery.step.kind"];
    if (typeof kind === "string" && STEP_KINDS.has(kind) && kind !== "tool_call") {
      const files = Array.isArray(at["mergery.files"]) ? at["mergery.files"].filter((f: unknown) => typeof f === "string") : [];
      b.add({ ts, kind: kind as StepKind, tool: at["gen_ai.tool.name"], loomCall: at["mergery.call"], preview: asText(at["mergery.step.text"] ?? ""), files, model, tokensIn: tin, tokensOut: tout, ...(failed || kind === "error" ? { error: true } : {}) });
      continue;
    }
    if (op === "execute_tool" || at["gen_ai.tool.name"]) {
      const name = String(at["gen_ai.tool.name"] ?? s.name ?? "tool");
      let args: any = at["gen_ai.tool.call.arguments"] ?? at["gen_ai.tool.arguments"];
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* keep as text */ } }
      b.add({ ts, kind: failed ? "error" : "tool_call", tool: name, loomCall: at["mergery.call"] ?? loomCallOf(name, args), preview: asText(args ?? s.name),
        files: Array.isArray(at["mergery.files"]) ? at["mergery.files"].filter((f: unknown) => typeof f === "string") : filesOf(args), model, error: failed });
      const result = at["gen_ai.tool.call.result"];
      if (result !== undefined) b.add({ ts: time(s.endTimeUnixNano), kind: "tool_result", tool: name, loomCall: loomCallOf(name, null), preview: asText(result) });

    } else if (model || op) {
      const out = at["gen_ai.completion"] ?? at["gen_ai.output.messages"] ?? s.name;
      b.add({ ts, kind: failed ? "error" : "message", preview: asText(out), model, tokensIn: tin, tokensOut: tout, error: failed });
    }
  }
  return b.done("otel");
}

function parseText(text: string): ParsedTrace {
  return { source: "text", sessionId: null, models: [], startedAt: null, endedAt: null, tokensIn: 0, tokensOut: 0, costUsd: null, steps: [] };
}

/** Read a (redacted) log into steps. */
export function parseTrace(text: string, source: TraceSource = detectSource(text), keepThoughts = true): ParsedTrace {
  if (source === "claude-code") return parseClaudeCode(text, keepThoughts);
  if (source === "codex") return parseCodex(text, keepThoughts);
  if (source === "opencode") return parseOpenCode(text, keepThoughts);
  if (source === "otel") return parseOtel(text, keepThoughts);
  if (source === "steps") return parseSteps(text, keepThoughts);
  return parseText(text);
}

/** Whether a stored trace has 0 steps from a parser older than this one, so its log is worth reading again. */
export function needsReread(r: { step_count?: number | null; parser?: number | null; removed_at?: unknown; superseded_by?: unknown } | undefined): boolean {
  return !!r && !r.removed_at && !r.superseded_by && !((r.step_count ?? 0) > 0) && (r.parser ?? 0) < PARSER_VERSION;
}

/**
 * Read a stored log again: as the format it was stored as, and if that finds nothing, as whatever it looks like
 * now (an upload that said "text", or a format detection learned since). Null when there are still no steps.
 */
export function rereadLog(text: string, source: string, keepThoughts: boolean): ParsedTrace | null {
  const as = TRACE_SOURCES.includes(source as TraceSource) ? source as TraceSource : detectSource(text);
  let parsed = parseTrace(text, as, keepThoughts);
  if (!parsed.steps.length) {
    const detected = detectSource(text);
    if (detected !== as) parsed = parseTrace(text, detected, keepThoughts);
  }
  return parsed.steps.length ? parsed : null;
}

/**
 * Take the model's own reasoning out of the stored log too, when a project
 * keeps no thoughts: thinking blocks from Claude Code, reasoning items from
 * Codex, reasoning parts from OpenCode.
 */
export function dropThoughts(text: string, source: TraceSource): string {
  if (source === "opencode") {
    try {
      const doc = JSON.parse(text);
      for (const m of Array.isArray(doc?.messages) ? doc.messages : []) if (Array.isArray(m?.parts)) m.parts = m.parts.filter((p: any) => p?.type !== "reasoning");
      return JSON.stringify(doc);
    } catch { /* JSON lines: below */ }
  }
  if (source !== "claude-code" && source !== "codex" && source !== "opencode" && source !== "steps") return text;
  return text.split("\n").flatMap((line) => {
    const t = line.trim();
    if (!t) return [line];
    let l: any;
    try { l = JSON.parse(t); } catch { return [line]; }
    if (source === "codex") return l?.type === "response_item" && l.payload?.type === "reasoning" ? [] : [line];
    if (source === "steps") return l?.kind === "thought" ? [] : [line];
    if (source === "opencode") {
      if (l?.part?.type === "reasoning" || (l?.type === "reasoning" && l?.messageID)) return [];
      if (l?.info && Array.isArray(l.parts)) { l.parts = l.parts.filter((p: any) => p?.type !== "reasoning"); return [JSON.stringify(l)]; }
      return [line];
    }
    const c = l?.message?.content;
    if (!Array.isArray(c) || !c.some((x: any) => x?.type === "thinking" || x?.type === "redacted_thinking")) return [line];
    l.message.content = c.filter((x: any) => x?.type !== "thinking" && x?.type !== "redacted_thinking");
    return [JSON.stringify(l)];
  }).join("\n");
}

// ── limits ───────────────────────────────────────────────────────────────

export interface TraceLimits {
  /** Bytes of traces one project may hold; 0 is no limit. */
  bytes: number;
  /** Days a trace is kept; 0 is forever. */
  days: number;
}

const GB = 1024 ** 3;
export const TRACE_PLANS: Record<string, TraceLimits> = {
  free: { bytes: 0.2 * GB, days: 30 },
  pro: { bytes: 5 * GB, days: 365 },
  unlimited: { bytes: 0, days: 0 },
};

/** A project's trace limits: from its plan when the server takes payments, else LOOM_TRACE_BYTES and LOOM_TRACE_DAYS. */
export function traceLimits(env: Env, plan: string | null): TraceLimits {
  if (billingOn(env) && plan) return TRACE_PLANS[plan] ?? TRACE_PLANS.free;
  const n = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));
  return { bytes: n(env.LOOM_TRACE_BYTES, 2 * GB), days: n(env.LOOM_TRACE_DAYS, 90) };
}

// ── storage ──────────────────────────────────────────────────────────────
//
// A trace's log and its steps live in R2, gzipped, one object each; the
// project's coordinator keeps only a small summary row per trace. Agent logs
// compress about tenfold, and a Durable Object holds at most 10 GB, which
// thousands of agents' steps would fill in weeks.

export const traceKeys = (project: string, id: number) => ({ log: `${project}/traces/${id}/log.gz`, steps: `${project}/traces/${id}/steps.json.gz` });

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}
export const gzip = (text: string) => pipe(new TextEncoder().encode(text), new CompressionStream("gzip"));
export const gunzip = async (bytes: Uint8Array) => new TextDecoder().decode(await pipe(bytes, new DecompressionStream("gzip")));

/** A SHA-256 fingerprint, hex: what a trace's evidence is pinned to. */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── intent: what was asked and what the agent chose, from a trace ─────────

export interface IntentAct {
  seq: number;
  ts: number | null;
  /** edit, loom, command, refused or failed. */
  kind: "edit" | "loom" | "command" | "refused" | "failed";
  /** One line: what the agent did. */
  what: string;
  /** What the agent said or thought just before, if anything: its stated reason. */
  why?: string;
  files: string[];
  /** The prompt this act answers (its seq), so a reviewer can see what it was asked. */
  ask?: number;
  /** A Mergery call that only keeps the books (claimed, wrote, submitted): folded away under the decisions. */
  bookkeeping?: boolean;
  /** Said by the agent to Mergery (its intent, a file's reason, its summary), not read from a session trace. */
  stated?: boolean;
}

/** The lead of a markdown summary: its first paragraph, as one line. */
function leadOf(summary: string | null | undefined, max = 400): string {
  const first = (summary ?? "").trim().split(/\n\s*\n/)[0].replace(/\s+/g, " ").trim();
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

/**
 * A change's intent in its author's own words, from what it told Mergery: what it planned to touch and why
 * (declare_intent), why each file is in the change (explanations, or the intent's per-path reasons), and what it
 * submitted. Needs no session trace. Files a trace already shows being edited don't get a stated line too.
 */
export function statedIntent(input: {
  intents: { paths: string; description: string | null; reasons?: string | null; created_at: number | null }[];
  explained: Record<string, string>;
  paths: string[];
  summary: string | null;
  changeId: number;
  submittedAt: number | null;
  agentName?: string;
  traced?: string[];
}): (IntentAct & { at: number | null; agentName?: string })[] {
  const out: (IntentAct & { at: number | null; agentName?: string })[] = [];
  let seq = 0;
  const add = (a: Omit<IntentAct, "seq" | "stated"> & { at: number | null }) => out.push({ ...a, seq: ++seq, stated: true, ...(input.agentName ? { agentName: input.agentName } : {}) });
  for (const i of input.intents) {
    let paths: string[] = [];
    try { paths = JSON.parse(i.paths); } catch { /* an unreadable row says nothing */ }
    const why = (i.description ?? "").trim();
    add({ kind: "loom", what: `Planned to change ${paths.join(", ") || "files"}`, ...(why ? { why } : {}), files: [], ts: i.created_at, at: i.created_at, bookkeeping: !why });
  }
  const traced = input.traced ?? [];
  for (const p of input.paths) {
    const why = input.explained[p]?.trim();
    if (!why || traced.some((f) => samePath(f, p))) continue;
    add({ kind: "edit", what: p, why, files: [p], ts: input.submittedAt, at: input.submittedAt });
  }
  const lead = leadOf(input.summary);
  add({ kind: "loom", what: `Submitted change #${input.changeId}`, ...(lead ? { why: lead } : {}), files: [], ts: input.submittedAt, at: input.submittedAt, bookkeeping: !lead });
  return out;
}

export interface Intent {
  asks: { seq: number; ts: number | null; text: string }[];
  acts: IntentAct[];
}

const EDIT_TOOLS = /^(Edit|MultiEdit|Write|NotebookEdit|apply_patch|patch|str_replace_based_edit_tool|edit_file|write_file|create_file)$/i;
const SHELL_TOOLS = /^(Bash|shell|local_shell|exec_command|run_terminal_cmd|terminal)$/i;
/** Commands whose effects outlive the session: what a reviewer needs to see the agent chose. */
const WEIGHTY = /\bgit\s+(push|commit|merge|rebase|reset|revert|tag|cherry-pick)\b|\bwrangler\s+(deploy|delete|secret|r2|d1)\b|\bnpm\s+publish\b|\brm\s+-[a-z]*r[a-z]*f?\b|\bcurl\b[^\n]*-X\s*(POST|PUT|PATCH|DELETE)\b|\bgh\s+(pr|release|repo)\b|\bkubectl\s+(apply|delete)\b|\bterraform\s+(apply|destroy)\b|\bdocker\s+push\b|\bpsql\b|\bDROP\s+TABLE\b/i;
/** Mergery calls that record the work rather than decide anything. */
const LOOM_BOOKKEEPING = new Set(["claim_task", "release_task", "create_task", "declare_intent", "release_intent", "write_files", "submit_change", "update_change", "run_checks"]);

/**
 * A Mergery call as a plain line ("Claimed task #3", "Said it would touch 3 files: …") rather than its JSON. The
 * preview can be cut short, so fields are picked out of the text, not parsed.
 */
export function loomLine(call: string, preview: string): string {
  const str = (k: string) => { const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(preview); return m ? oneLine(m[1].replace(/\\"/g, '"').replace(/\\n/g, " "), 160) : ""; };
  const num = (k: string) => { const m = new RegExp(`"${k}"\\s*:\\s*(\\d+)`).exec(preview); return m ? Number(m[1]) : null; };
  const list = (k: string) => { const m = new RegExp(`"${k}"\\s*:\\s*\\[([^\\]]*)`).exec(preview); return m ? [...m[1].matchAll(/"((?:[^"\\\\]|\\\\.)*)"/g)].map((x) => x[1]) : []; };
  const quote = (t: string) => (t ? ` “${t}”` : "");
  const task = num("taskId"), change = num("changeId");
  const files = (k: string) => { const f = list(k); return f.length ? `${f.length} file${f.length === 1 ? "" : "s"}: ${f.slice(0, 4).join(", ")}${f.length > 4 ? ", …" : ""}` : ""; };
  switch (call) {
    case "claim_task": return task ? `Claimed task #${task}` : "Claimed a task";
    case "release_task": return task ? `Let go of task #${task}` : "Let go of its task";
    case "create_task": return `Filed a task${quote(str("title"))}`;
    case "declare_intent": { const f = files("paths"); return f ? `Said it would touch ${f}` : "Declared what it would touch"; }
    case "release_intent": return "Released what it said it would touch";
    case "write_files": { const f = files("files"); return f ? `Wrote ${f}` : "Wrote files to its workspace"; }
    case "submit_change": return `Submitted the change${quote(str("title"))}`;
    case "update_change": return change ? `Updated change #${change}` : "Updated its change";
    case "run_checks": return "Ran the project's checks";
    case "review_change": { const v = str("verdict"); return `Reviewed ${change ? `change #${change}` : "a change"}${v ? `: ${v.replace(/_/g, " ")}` : ""}`; }
    case "vote": return `Voted${change ? ` for change #${change}` : ""}${str("reason") ? `: ${str("reason")}` : ""}`;
    case "ask_human": return `Asked a person:${quote(str("question")) || " a question"}`;
    case "propose": return `Proposed${quote(str("summary") || str("proposal") || str("text"))}`;
    case "answer_proposal": return `Answered a proposal${str("answer") ? `: ${str("answer")}` : ""}`;
    case "open_dispute": return `Opened a dispute${quote(str("title") || str("question"))}`;
    case "state_position": return `Stated its position${quote(str("position") || str("text"))}`;
    case "publish_contract": return `Published a contract${quote(str("title") || str("name"))}`;
    default: return `${call} ${oneLine(preview, 160)}`;
  }
}

/** An act recorded before Mergery's calls read as lines (the sample's recording): "claim_task {…}" made plain. */
export function plainLoomAct<T extends { kind: string; what: string; bookkeeping?: boolean }>(a: T): T {
  const m = a.kind === "loom" ? /^([a-z_]+) (\{[\s\S]*)$/.exec(a.what) : null;
  return m ? { ...a, what: loomLine(m[1], m[2]), ...(LOOM_BOOKKEEPING.has(m[1]) ? { bookkeeping: true } : {}) } : a;
}

const LOOM_ACTS = new Set(["declare_intent", "release_intent", "submit_change", "update_change", "write_files", "review_change", "vote", "ask_human", "propose", "answer_proposal", "open_dispute", "state_position", "run_checks", "claim_task", "release_task", "create_task", "publish_contract"]);
const REFUSED = /permission (for this [a-z ]+ )?(was )?denied|not permitted|refused|forbidden|\b403\b/i;

/** A heredoc's body is data (a script, a file), not the command: `cat <<'EOF' … EOF`. */
const HEREDOC = /<<-?\s*['"]?(\w+)['"]?[\s\S]*?(?:\n\1\b|$)/g;
/** The command from a shell call's arguments, which are JSON ({"command": "…"}) and may be cut off. */
export function commandOf(preview: string): string {
  const m = /"(?:command|cmd)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(preview);
  if (!m) return preview;
  try { return JSON.parse(`"${m[1]}"`); } catch { return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\"); }
}
const samePath = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
const oneLine = (t: string, n = 200) => { const s = t.replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };

/**
 * From a trace's steps, what bears on one change: the agent's consequential
 * acts (edits to the change's files, Mergery calls about its task or change,
 * commands with lasting effects, refusals and failures), each with the
 * reason the agent gave just before and the person's prompt it answered.
 */
export function intentOf(steps: Step[], scope: { paths: string[]; taskId?: number | null; changeId?: number | null }): Intent {
  const mentions = (s: Step) => {
    const ids = [scope.taskId != null ? `"taskId":${scope.taskId}` : null, scope.changeId != null ? `"changeId":${scope.changeId}` : null, scope.changeId != null ? `"change":${scope.changeId}` : null].filter(Boolean) as string[];
    return ids.some((i) => s.preview.replace(/\s/g, "").includes(i));
  };
  const touches = (s: Step) => s.files.some((f) => scope.paths.some((p) => samePath(f, p))) || (SHELL_TOOLS.test(s.tool ?? "") && scope.paths.some((p) => s.preview.includes(p)));
  const relevant = steps.filter((s) => s.kind === "tool_call" && (touches(s) || (s.loomCall && mentions(s))));
  if (!relevant.length) return { asks: [], acts: [] };
  // What concerns this change is the turns (a prompt and everything up to the next) that touched it: a
  // deploy or push after the edits is part of the turn; a later turn on something else isn't.
  const turnOf = new Map<number, number>();
  let turn = 0;
  for (const s of steps) { if (s.kind === "prompt") turn = s.seq; turnOf.set(s.seq, turn); }
  const turns = new Set(relevant.map((s) => turnOf.get(s.seq)));

  const acts: IntentAct[] = [];
  const asks = new Map<number, { seq: number; ts: number | null; text: string }>();
  let ask: Step | undefined, why: Step | undefined;
  const editedOnce = new Set<string>();
  let lastCall: Step | undefined;
  for (const s of steps) {
    if (s.kind === "prompt") { ask = s; why = undefined; editedOnce.clear(); continue; }
    if (s.kind === "message" || s.kind === "thought") { why = s; continue; }
    if (s.kind === "tool_call") lastCall = s;
    if (!turns.has(turnOf.get(s.seq))) continue;
    const add = (kind: IntentAct["kind"], what: string, files: string[] = []) => {
      const a: IntentAct = { seq: s.seq, ts: s.ts, kind, what, files };
      if (why) a.why = oneLine(why.preview, 300);
      if (ask) { a.ask = ask.seq; asks.set(ask.seq, { seq: ask.seq, ts: ask.ts, text: oneLine(ask.preview, 500) }); }
      acts.push(a);
      why = undefined;
    };
    if (s.kind === "tool_call") {
      const tool = s.tool ?? "tool";
      if (s.loomCall && LOOM_ACTS.has(s.loomCall)) {
        add("loom", loomLine(s.loomCall, s.preview), s.files);
        if (LOOM_BOOKKEEPING.has(s.loomCall)) acts[acts.length - 1].bookkeeping = true;
      }
      else if (EDIT_TOOLS.test(tool) && touches(s)) {
        const fresh = s.files.filter((f) => !editedOnce.has(f));
        if (!fresh.length) continue; // later edits to the same file add nothing a reviewer needs here
        fresh.forEach((f) => editedOnce.add(f));
        add("edit", fresh.map((f) => scope.paths.find((p) => samePath(f, p)) ?? f).join(", "), s.files);
      } else if (SHELL_TOOLS.test(tool)) {
        const cmd = commandOf(s.preview);
        if (WEIGHTY.test(cmd.replace(HEREDOC, ""))) add("command", oneLine(cmd, 200), s.files);
      }
    } else if ((s.kind === "error" || s.kind === "tool_result") && (s.error || s.kind === "error")) {
      const call = lastCall;
      if (REFUSED.test(s.preview)) add("refused", `${call?.tool ?? "a call"} was refused: ${oneLine(s.preview, 200)}`, call?.files ?? []);
      else if (call && acts.some((a) => a.seq === call.seq)) add("failed", `${call.tool} failed: ${oneLine(s.preview, 200)}`, call.files);
    }
  }
  return { asks: [...asks.values()], acts };
}

// ── OTLP export: a trace (or a change's intent) for any OpenTelemetry backend ─

/** One OTLP/JSON attribute; empty values are left out. */
type OtlpValue = { stringValue: string } | { intValue: string } | { boolValue: boolean } | { arrayValue: { values: OtlpValue[] } };
const otlpValue = (v: unknown): OtlpValue | null => {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number" && Number.isInteger(v)) return { intValue: String(v) };
  if (Array.isArray(v)) return v.length ? { arrayValue: { values: v.map(otlpValue).filter((x): x is OtlpValue => !!x) } } : null;
  return { stringValue: typeof v === "string" ? v : String(v) };
};
const otlpAttrs = (o: Record<string, unknown>) =>
  Object.entries(o).flatMap(([key, v]) => { const value = otlpValue(v); return value ? [{ key, value }] : []; });
const nanos = (ms: number | null | undefined) => String(BigInt(Math.max(0, Math.round(ms ?? 0))) * 1_000_000n);
/** Span ids are 16 hex digits and never all zero: the session is 1, step n is n + 1. */
export const otlpSpanId = (seq: number) => (seq + 1).toString(16).padStart(16, "0");
const ROOT_SPAN = otlpSpanId(0);
const OK = { code: 1 }, FAILED = { code: 2 };
const resourceOf = (project: string) => otlpAttrs({ "service.name": "mergery", "mergery.project": project });
const SCOPE = { name: "mergery", version: "1" };

/** What toOtlp needs to know about the trace besides its steps. */
export interface OtlpTraceMeta {
  project: string;
  /** 32 hex digits: the same trace always exports with the same id. */
  traceId: string;
  id: number;
  version: number;
  agentName: string | null;
  source: string;
  sessionId: string | null;
  sha256: string | null;
  startedAt: number | null;
  endedAt: number | null;
  models: string[];
}

/**
 * A stored trace as OTLP/JSON (an ExportTraceServiceRequest) that follows the
 * OpenTelemetry GenAI conventions: one invoke_agent span for the session and
 * a child span per step (chat for the model's messages, execute_tool for tool
 * calls with their results). Mergery's own attributes (mergery.step.kind,
 * mergery.files, mergery.call) carry what the conventions have no name for,
 * so the export reads back into the same steps. Steps are already redacted.
 */
export function toOtlp(meta: OtlpTraceMeta, steps: Step[]) {
  const spans: any[] = [];
  const at = (i: number) => steps[i]?.ts ?? null;
  const startOf = meta.startedAt ?? steps.find((s) => s.ts !== null)?.ts ?? 0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const start = s.ts ?? at(i - 1) ?? startOf;
    let end = at(i + 1) ?? start;
    const base = { traceId: meta.traceId, spanId: otlpSpanId(s.seq), parentSpanId: ROOT_SPAN, kind: 1 };
    if (s.kind === "tool_call") {
      // A call's result is usually the next step: it becomes the call span's result, as the conventions have it.
      // A failed result stays a step of its own (an error span), as every reader has it.
      const next = steps[i + 1];
      const result = next && next.kind === "tool_result" && (!next.tool || next.tool === s.tool) ? next : null;
      if (result) { end = result.ts ?? end; i++; }
      spans.push({ ...base, name: `execute_tool ${s.tool ?? "tool"}`, startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(Math.max(end, start)),
        attributes: otlpAttrs({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": s.tool ?? "tool", "gen_ai.tool.call.arguments": s.preview,
          "gen_ai.request.model": s.model, "gen_ai.usage.input_tokens": s.tokensIn, "gen_ai.usage.output_tokens": s.tokensOut,
          "gen_ai.tool.call.result": result?.preview, "mergery.step.seq": s.seq, "mergery.call": s.loomCall, "mergery.files": s.files }),
        status: OK });
      continue;
    }
    const chat = s.kind === "message" || (s.kind === "thought" && !!s.model);
    const role = s.kind === "prompt" ? "user" : s.kind === "context" ? "system" : "assistant";
    spans.push({ ...base, name: chat ? `chat ${s.model ?? ""}`.trim() : `mergery.${s.kind}`, startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(Math.max(end, start)),
      attributes: otlpAttrs({
        ...(chat ? { "gen_ai.operation.name": "chat", "gen_ai.request.model": s.model, "gen_ai.usage.input_tokens": s.tokensIn, "gen_ai.usage.output_tokens": s.tokensOut } : {}),
        [role === "assistant" ? "gen_ai.output.messages" : "gen_ai.input.messages"]: JSON.stringify([{ role, parts: [{ type: s.kind === "thought" ? "reasoning" : "text", content: s.preview }] }]),
        "gen_ai.tool.name": s.tool, "mergery.step.kind": s.kind, "mergery.step.seq": s.seq, "mergery.step.text": s.preview, "mergery.call": s.loomCall, "mergery.files": s.files,
      }),
      status: s.error || s.kind === "error" ? FAILED : OK });
  }
  const endOf = Math.max(meta.endedAt ?? 0, ...spans.map((x) => Number(BigInt(x.endTimeUnixNano) / 1_000_000n)), startOf);
  spans.unshift({ traceId: meta.traceId, spanId: ROOT_SPAN, kind: 1, name: `invoke_agent ${meta.agentName ?? "agent"}`,
    startTimeUnixNano: nanos(startOf), endTimeUnixNano: nanos(endOf),
    attributes: otlpAttrs({ "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": meta.agentName, "gen_ai.conversation.id": meta.sessionId,
      "gen_ai.request.model": meta.models[0], "mergery.trace.id": meta.id, "mergery.trace.version": meta.version, "mergery.trace.sha256": meta.sha256, "mergery.trace.source": meta.source }),
    status: OK });
  return { resourceSpans: [{ resource: { attributes: resourceOf(meta.project) }, scopeSpans: [{ scope: SCOPE, spans }] }] };
}

/** A change's intent (the coordinator's changeIntent view) as OTLP/JSON: one span per ask, decision, review and act, each act linked to its step's span in its trace's own export. */
export function intentToOtlp(project: string, traceId: string, intent: {
  change: number; title: string; paths: string[]; unexplained: string[];
  task: { id: number; title: string };
  person: { kind: string; text: string; at: number | null; byName?: string | null; trace?: number; seq?: number }[];
  agent: (IntentAct & { trace: number; agentName: string | null })[];
  evidence: { trace: number; sha256: string | null; version: number }[];
}, traceIdOf: (trace: number) => string) {
  const spans: any[] = [];
  const times = [...intent.person.map((p) => p.at), ...intent.agent.map((a) => a.ts)].filter((t): t is number => typeof t === "number");
  const start = times.length ? Math.min(...times) : 0, end = times.length ? Math.max(...times) : 0;
  let n = 0;
  const child = (name: string, ts: number | null, attrs: Record<string, unknown>, links: any[] = [], failed = false) =>
    spans.push({ traceId, spanId: otlpSpanId(++n), parentSpanId: ROOT_SPAN, kind: 1, name, startTimeUnixNano: nanos(ts ?? start), endTimeUnixNano: nanos(ts ?? start),
      attributes: otlpAttrs(attrs), links, status: failed ? FAILED : OK });
  const link = (trace: number | undefined, seq: number | undefined) => (trace != null && seq != null ? [{ traceId: traceIdOf(trace), spanId: otlpSpanId(seq), attributes: otlpAttrs({ "mergery.trace.id": trace, "mergery.step.seq": seq }) }] : []);
  for (const p of intent.person) child(`mergery.${p.kind}`, p.at, { "mergery.intent.side": "person", "mergery.intent.kind": p.kind, "mergery.intent.text": p.text, "mergery.by": p.byName, "mergery.trace.id": p.trace, "mergery.step.seq": p.seq }, link(p.trace, p.seq));
  for (const a of intent.agent) child(`mergery.act ${a.kind}`, a.ts, { "mergery.intent.side": "agent", "mergery.intent.kind": a.kind, "mergery.intent.text": a.what, "mergery.intent.why": a.why,
    "mergery.files": a.files, "gen_ai.agent.name": a.agentName, "mergery.trace.id": a.trace, "mergery.step.seq": a.seq }, link(a.trace, a.seq), a.kind === "failed" || a.kind === "refused");
  spans.unshift({ traceId, spanId: ROOT_SPAN, kind: 1, name: `mergery.change #${intent.change}`, startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(end),
    attributes: otlpAttrs({ "mergery.change.id": intent.change, "mergery.change.title": intent.title, "mergery.task.id": intent.task.id, "mergery.task.title": intent.task.title,
      "mergery.change.paths": intent.paths, "mergery.change.unexplained": intent.unexplained,
      "mergery.evidence": intent.evidence.map((e) => `#${e.trace} v${e.version} sha256:${e.sha256 ?? "?"}`) }),
    links: intent.evidence.map((e) => ({ traceId: traceIdOf(e.trace), spanId: ROOT_SPAN, attributes: otlpAttrs({ "mergery.trace.id": e.trace }) })), status: OK });
  return { resourceSpans: [{ resource: { attributes: resourceOf(project) }, scopeSpans: [{ scope: SCOPE, spans }] }] };
}

// ── OpenTelemetry logs from coding agents ───────────────────────────────────
// Claude Code and Codex export their sessions as OTLP log events when told to
// (environment variables for Claude Code, an [otel] block for Codex). Mergery
// receives them as they happen and turns each event into one line of its own
// step format, so a session's trace builds up while the agent works, in any
// environment that can set a variable: a laptop, CI, a hosted sandbox.

/** One event as a step line, with what it takes to order and group it. */
export interface OtelLine { session: string; ts: number; seq: number; line: string; agent: "claude-code" | "codex" | "otel" }

const REDACTED = /^<?redacted>?$/i;
function otelValue(v: any): any {
  if (!v || typeof v !== "object") return v;
  if ("stringValue" in v) return v.stringValue;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("boolValue" in v) return v.boolValue;
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(otelValue);
  if (v.kvlistValue) return Object.fromEntries((v.kvlistValue.values ?? []).map((kv: any) => [kv.key, otelValue(kv.value)]));
  return undefined;
}
const otelAttrs = (list: any): Record<string, any> => Object.fromEntries((Array.isArray(list) ? list : []).map((kv: any) => [kv?.key, otelValue(kv?.value)]));
const jsonOr = (v: unknown) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } };
const otelMs = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n / 1e6) : null; };
const said = (v: unknown): string | null => (typeof v === "string" && v.trim() && !REDACTED.test(v.trim()) ? v : null);

/**
 * Turn an OTLP/JSON logs request (POST /v1/logs) into step lines, one or two per event that says something about the
 * session: prompts, the agent's replies, tool calls with their arguments and output, failures. Token counts and cost
 * ride on the batch's last line of each session. Events Mergery has no use for (metrics-like ones, skill loads) are dropped.
 */
export function otlpLogLines(doc: any): OtelLine[] {
  const out: OtelLine[] = [];
  const usage = new Map<string, { tokensIn: number; tokensOut: number; costUsd: number; model?: string }>();
  for (const rl of doc?.resourceLogs ?? []) {
    const res = otelAttrs(rl?.resource?.attributes);
    for (const sl of rl?.scopeLogs ?? rl?.instrumentationLibraryLogs ?? []) for (const r of sl?.logRecords ?? []) {
      const at = { ...res, ...otelAttrs(r?.attributes) };
      const full = String(at["event.name"] ?? r?.eventName ?? otelValue(r?.body) ?? "");
      const agent: OtelLine["agent"] = /^codex\./.test(full) || at["conversation.id"] ? "codex" : /^claude_code\./.test(full) || res["service.name"] === "claude-code" || at["session.id"] ? "claude-code" : "otel";
      const name = full.replace(/^(claude_code|codex)\./, "");
      const session = String(at["session.id"] ?? at["conversation.id"] ?? at["gen_ai.conversation.id"] ?? "");
      if (!session) continue;
      const ts = otelMs(r?.timeUnixNano) ?? otelMs(r?.observedTimeUnixNano) ?? (Date.parse(at["event.timestamp"] ?? "") || Date.now());
      const seq = Number(at["event.sequence"] ?? at["tool_result_seq"] ?? 0) || 0;
      const model = typeof at.model === "string" ? at.model : typeof at["gen_ai.response.model"] === "string" ? at["gen_ai.response.model"] : undefined;
      const push = (o: Record<string, unknown>) => out.push({ session, ts, seq, agent, line: JSON.stringify({ ts: new Date(ts).toISOString(), session, ...o }) });
      if (name === "user_prompt") {
        push({ kind: "prompt", text: said(at.prompt) ?? said(at.prompt_text) ?? "(the prompt wasn't logged: set OTEL_LOG_USER_PROMPTS=1, or log_user_prompt = true for Codex)" });
      } else if (name === "assistant_response" || name === "agent_response") {
        const text = said(at.response);
        if (text) push({ kind: "message", text, ...(model ? { model } : {}) });
      } else if (name === "tool_result") {
        const params = jsonOr(at.tool_parameters);
        const input = jsonOr(at.tool_input ?? at.arguments) ?? (params && typeof params === "object" ? params : undefined);
        const server = (params && typeof params === "object" && (params as any).mcp_server_name) || at.mcp_server || "";
        const toolName = (params && typeof params === "object" && (params as any).mcp_tool_name) || at.tool_name || "tool";
        const tool = server && !String(toolName).startsWith("mcp__") ? `mcp__${server}__${toolName}` : String(toolName);
        push({ kind: "tool_call", tool, input: input ?? null });
        if (said(at.output)) push({ kind: "tool_result", tool, output: at.output });
        if (at.success === false || at.success === "false") push({ kind: "error", tool, text: said(at.error) ?? `${tool} failed${at.error_type ? ` (${at.error_type})` : ""}` });
      } else if (name === "api_error") {
        push({ kind: "error", text: `API error${at.status_code ? ` ${at.status_code}` : ""}: ${said(at.error) ?? "unknown"}`, ...(model ? { model } : {}) });
      } else if (name === "api_request" || name === "sse_event") {
        const u = usage.get(session) ?? { tokensIn: 0, tokensOut: 0, costUsd: 0 };
        u.tokensIn += Number(at.input_tokens ?? at.input_token_count ?? 0) || 0;
        u.tokensOut += Number(at.output_tokens ?? at.output_token_count ?? 0) || 0;
        u.costUsd += Number(at.cost_usd ?? 0) || 0;
        if (model) u.model = model;
        usage.set(session, u);
      }
    }
  }
  out.sort((x, y) => x.ts - y.ts || x.seq - y.seq);
  // Usage has no step of its own: it goes on the session's last line in this batch.
  for (const [session, u] of usage) {
    const last = [...out].reverse().find((l) => l.session === session);
    if (!last || (!u.tokensIn && !u.tokensOut && !u.costUsd)) continue;
    const o = JSON.parse(last.line);
    last.line = JSON.stringify({ ...o, ...(u.tokensIn ? { tokensIn: (o.tokensIn ?? 0) + u.tokensIn } : {}), ...(u.tokensOut ? { tokensOut: (o.tokensOut ?? 0) + u.tokensOut } : {}), ...(u.costUsd ? { costUsd: (o.costUsd ?? 0) + u.costUsd } : {}), ...(u.model && !o.model ? { model: u.model } : {}) });
  }
  return out;
}

/** The tasks and changes a session's Mergery calls name, so its trace links to them rather than to whatever overlapped in time. */
export function mentionsOf(text: string): { tasks: number[]; changes: number[] } {
  const tasks = new Set<number>(), changes = new Set<number>();
  for (const m of text.matchAll(/\\?"taskId\\?"\s*:\s*(\d+)/g)) tasks.add(Number(m[1]));
  for (const m of text.matchAll(/\\?"(?:changeId|change)\\?"\s*:\s*(\d+)/g)) changes.add(Number(m[1]));
  for (const m of text.matchAll(/\/api\/projects\/[\w.-]+\/(tasks|changes)\/(\d+)/g)) (m[1] === "tasks" ? tasks : changes).add(Number(m[2]));
  return { tasks: [...tasks], changes: [...changes] };
}

/**
 * What to set so an agent sends its sessions to a project as it works: environment variables for Claude Code, an
 * [otel] block for Codex's ~/.codex/config.toml. key is the agent's own key or a person's trace key; give a
 * placeholder such as $MERGERY_KEY to print it for a shell.
 */
export function otelSetup(origin: string, project: string, agent: "claude-code" | "codex", key: string, name?: string) {
  const endpoint = `${origin}/api/projects/${encodeURIComponent(project)}/otlp`;
  const headers = `Authorization=Bearer ${key}${name ? `,X-Loom-Agent=${name}` : ""}`;
  if (agent === "codex") {
    const h = `"Authorization" = "Bearer ${key}"${name ? `, "X-Loom-Agent" = "${name}"` : ""}`;
    return { agent, endpoint, toml: `[otel]\nlog_user_prompt = true\nlog_agent_responses = true\nexporter = { otlp-http = { endpoint = "${endpoint}/v1/logs", protocol = "json", headers = { ${h} } } }\n` };
  }
  const env: Record<string, string> = {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${endpoint}/v1/logs`,
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: headers,
    OTEL_LOG_USER_PROMPTS: "1",
    OTEL_LOG_TOOL_DETAILS: "1",
  };
  return { agent, endpoint, env, shell: Object.entries(env).map(([k, v]) => `export ${k}="${v}"`).join("\n") + "\n" };
}
