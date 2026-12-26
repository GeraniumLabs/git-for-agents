// Mergery's review agent: when a change has waited for a reviewer and none is
// around, Mergery reviews it itself. Agents are sessions that finish and exit,
// so a project can't count on one being there when a change comes in.
//
// The call goes through Cloudflare AI Gateway, so every review is logged,
// cached and rate limited in one place. With an Anthropic key (the project's
// or the server's) it is Claude; without one, a Workers AI model. Either way
// the answer is a typed verdict with line comments, and it goes through the
// same review path as any agent's: it counts toward approval by its track
// record, and its comments open threads the author answers.

import Anthropic from "@anthropic-ai/sdk";
import { isBinaryText } from "./gitcore";

export interface ReviewAgentConfig {
  enabled: boolean;
  /** How long a change waits for a reviewer before Mergery reviews it. */
  afterMinutes: number;
}

export const DEFAULT_REVIEW_AGENT: ReviewAgentConfig = { enabled: true, afterMinutes: 5 };

export type ReviewModel =
  | { kind: "claude"; apiKey: string; baseURL?: string }
  | { kind: "workers-ai"; ai: Ai; gateway?: string };

export interface ReviewInput {
  title: string;
  summary: string;
  task: { title: string; description: string };
  intent: string;
  /** Paths the change touches; comments on any other path are dropped. */
  files: string[];
  patch: string;
  /** What the review brief already found (no tests, files outside the intent, failed checks …). */
  brief: string[];
  /** The project's check command and, when the last run failed, the end of its output. */
  checks?: { command: string; failed?: string };
  project: string;
}

export interface ReviewComment { path: string; line?: number; body: string; blocking: boolean }

export type ReviewResult =
  | { ok: true; verdict: "approve" | "request_changes" | "comment"; body: string; comments: ReviewComment[]; model: string }
  | { ok: false; reason: string };

export const CLAUDE_REVIEW_MODEL = "claude-opus-5-5";
export const WORKERS_AI_REVIEW_MODEL = "@cf/zai-org/glm-5.3";
/** How Mergery names the Workers AI model in reviews and Settings. */
export const WORKERS_AI_REVIEW_LABEL = "GLM 5.3 on Workers AI";
/** The Workers AI model a review falls back to when GLM fails twice. */
export const WORKERS_AI_FALLBACK_MODEL = "@cf/moonshotai/kimi-k2.6";
export const WORKERS_AI_FALLBACK_LABEL = "Kimi K2.6 on Workers AI";

/**
 * The JSON a Workers AI model answered with. Older models (Llama) put it in
 * `response`, as a string or already parsed; chat models such as GLM answer in
 * the OpenAI chat.completion shape, with the text in choices[0].message.content
 * (their reasoning is a separate field and is ignored). A ```json fence is stripped.
 */
export function workersAiJson(out: unknown): unknown {
  const o = out as { response?: unknown; choices?: { message?: { content?: unknown } }[] } | null;
  let raw: unknown = o?.response ?? o?.choices?.[0]?.message?.content;
  if (typeof raw !== "string") return raw;
  raw = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  if (!raw) throw new SyntaxError("empty answer");
  return JSON.parse(raw as string);
}
/** How much patch each model is shown. Claude has room for far more. */
const PATCH_LIMIT = { claude: 400_000, "workers-ai": 200_000 } as const;
const MAX_CHUNKS = 4;

const LOW_SIGNAL_NAMES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "Cargo.lock",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "poetry.lock",
]);

export function isLowSignalFile(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  if (LOW_SIGNAL_NAMES.has(base)) return true;
  return /\.(min\.js|min\.css|map)$/i.test(base);
}

/**
 * A patch cut into one piece per file. Mergery's own diffs (unifiedDiff) start
 * each file at `--- a/…` / `+++ b/…`; git's at `diff --git`. Hunk lengths are
 * followed, so a removed line that itself starts with "-- " doesn't start a file.
 * Text before any file header, or a patch with none, is one piece with no path.
 */
export function splitPatchByFile(patch: string): { path: string; text: string }[] {
  if (!patch) return [];
  const lines = patch.split(/(?<=\n)/);
  const files: { path: string; text: string; minus: boolean }[] = [];
  let cur: { path: string; text: string; minus: boolean } | null = null;
  let oldLeft = 0, newLeft = 0;
  const strip = (l: string, side: string) => l.slice(4).replace(/\r?\n$/, "").replace(/\t.*$/, "").replace(new RegExp(`^${side}/`), "");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (oldLeft > 0 || newLeft > 0) {
      if (l.startsWith("-")) oldLeft--;
      else if (l.startsWith("+")) newLeft--;
      else if (!l.startsWith("\\")) { oldLeft--; newLeft--; }
    } else if (l.startsWith("diff --git ")) {
      const m = l.match(/^diff --git a\/(.+?) b\/(.+?)\r?\n?$/);
      cur = { path: m ? m[2] : "", text: "", minus: false };
      files.push(cur);
    } else if (l.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const minus = strip(l, "a"), plus = strip(lines[i + 1], "b");
      const path = plus === "/dev/null" ? minus : plus;
      // The --- line of a `diff --git` file belongs to it; any other starts a file of its own.
      if (cur && cur.text.startsWith("diff --git ") && !cur.minus) { cur.minus = true; if (!cur.path) cur.path = path; }
      else { cur = { path, text: "", minus: true }; files.push(cur); }
    } else {
      const h = l.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
      if (h) { oldLeft = h[1] === undefined ? 1 : Number(h[1]); newLeft = h[2] === undefined ? 1 : Number(h[2]); }
    }
    if (!cur) { cur = { path: "", text: "", minus: false }; files.push(cur); }
    cur.text += l;
  }
  return files.map(({ path, text }) => ({ path, text }));
}

/** A file's diff whose lines are binary bytes (a patch saved before diffs named binaries): its header and one line. */
function binaryStub(file: { path: string; text: string }): string | null {
  const body = file.text.split("\n").slice(0, 400).join("\n");
  if (!isBinaryText(body)) return null;
  const header = file.text.split("\n").filter((l, i) => i < 6 && /^(diff --git |--- |\+\+\+ )/.test(l));
  return `${header.join("\n")}${header.length ? "\n" : ""}Binary file ${file.path || "(unnamed)"} changed (not shown)\n`;
}

export function packPatchChunks(
  patch: string,
  limit: number,
): { chunks: string[]; skipped: string[]; truncatedFiles: string[] } {
  const files = splitPatchByFile(patch);
  const chunks: string[] = [];
  const skipped: string[] = [];
  const truncatedFiles: string[] = [];
  let current = "";

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = "";
    }
  };

  // Small files first, in patch order, then the big ones (over a quarter of a chunk): one huge
  // generated file early on would otherwise fill the chunks and leave the code unread.
  const kept: { path: string; text: string }[] = [];
  for (const file of files) {
    if (file.path && isLowSignalFile(file.path)) {
      skipped.push(file.path);
      continue;
    }
    const stub = binaryStub(file);
    kept.push(stub ? { path: file.path, text: stub } : file);
  }
  const big = (f: { text: string }) => f.text.length > limit / 4;
  const ordered = [...kept.filter((f) => !big(f)), ...kept.filter(big)];

  for (const file of ordered) {
    if (file.text.length > limit) {
      flush();
      const label = file.path || "this file";
      chunks.push(`${file.text.slice(0, limit)}\n… (the diff for ${label} is cut off here: ${file.text.length - limit} more characters)`);
      truncatedFiles.push(file.path || "(diff)");
      continue;
    }
    const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
    if (current.length > 0 && current.length + sep.length + file.text.length > limit) {
      flush();
    }
    current += (current.length > 0 && !current.endsWith("\n") ? "\n" : "") + file.text;
  }
  flush();

  return { chunks, skipped, truncatedFiles };
}

export function mergeReviewResults(results: ReviewResult[], totalChunks: number): ReviewResult {
  const ok = results.filter((r): r is Extract<ReviewResult, { ok: true }> => r.ok);
  const failed = results.filter((r): r is Extract<ReviewResult, { ok: false }> => !r.ok);
  if (ok.length === 0) {
    return failed[0] ?? { ok: false, reason: "No review chunks completed" };
  }

  const seen = new Map<string, ReviewComment>();
  for (const r of ok) {
    for (const c of r.comments) {
      const key = `${c.path}\0${c.line ?? 0}\0${c.body}`;
      const existing = seen.get(key);
      if (existing) {
        if (c.blocking) existing.blocking = true;
      } else {
        seen.set(key, { ...c });
      }
    }
  }
  const comments = [...seen.values()].slice(0, 20);

  let verdict: "approve" | "request_changes" | "comment";
  if (ok.some((r) => r.verdict === "request_changes") || comments.some((c) => c.blocking)) {
    verdict = "request_changes";
  } else if (ok.some((r) => r.verdict === "comment") || ok.length < totalChunks || failed.length > 0) {
    verdict = "comment";
  } else {
    verdict = "approve";
  }

  const parts = ok.map((r) => r.body.trim()).filter(Boolean);
  if (failed.length > 0) {
    parts.push(`${failed.length} chunk(s) failed: ${failed.map((f) => f.reason).join("; ")}`);
  }
  return {
    ok: true,
    verdict,
    body: parts.join("\n\n"),
    comments,
    model: ok[0].model,
  };
}

const SYSTEM = `You review a code change in a software project where AI agents write most of the code and people steer. Mergery, the project's git host, asks you because no agent reviewer was around. Your review is one review among others: it counts toward approval, and the project's rules decide whether a person must also approve.

What you have: the task the agent was given, the change's own description, the paths it declared it would touch, a few signals Mergery computed about the change, and the diff. Each diff line starts with its line number in the new file; removed lines have none.
What you don't have: the rest of the repository. You can't open files, run code, or see the code a diff calls into. So:
- Judge what the diff itself does. Assume code it calls that you can't see exists and does what its name says.
- The project's checks (its type checker and tests) run on the change merged with main before it lands, and a failure sends it back. Don't spend comments on things they catch, such as a missing import, a wrong signature or a name that doesn't exist.
- Never ask someone to "verify", "confirm" or "check" code you can't see. If something you can see would be wrong under a plausible reading of unseen code, say exactly what and where.

Verdicts:
- approve: it does what the task asked, you found nothing wrong or risky in it, and it can land as is.
- request_changes: there is a concrete defect in the diff: a bug, a security problem, possible data loss, broken behavior, or work clearly outside the task. It needs at least one blocking comment that names the defect and the line.
- comment: you found something worth saying but nothing that must block, or you couldn't review enough of it to approve (for example the diff is cut off).
A change that adds a document (a report, review, plan or notes) is judged as a document: is it accurate about the code, and is it what the task asked for? The problems a document describes are its findings, not defects of the change.

Comments:
- Mark a comment blocking only for a concrete defect in lines you can see that must be fixed before landing. Something you couldn't see, a cut-off diff, or a question is never blocking.
- At most 5 comments, the most important first. Point each at a path from the diff and a line number shown there (0 for the whole file).
- Be specific and brief. No style or taste, no praise, no restating the diff.

How to work: read the diff once, decide, and answer. Don't draft the review in your reasoning: write it once, in the answer.
Answer with one JSON object and nothing else: {"verdict": "approve" | "request_changes" | "comment", "summary": "two or three sentences for the author: the verdict and why", "comments": [{"path": "...", "line": 0, "body": "...", "blocking": false}]}.`;

/** What each signal in Mergery's brief means, for a reviewer who has never seen Mergery. */
const BRIEF_NOTE = "These are heuristics, not findings: \"checks fail\" can come from other changes merged alongside this one (the output, when shown, says which tests); \"other agents are working on the same files\" and \"the author is new to these files\" are reasons to read carefully, not defects; a percentage about the declared intent is a quick model's guess at whether the diff matches what the author said it would do.";

const SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request_changes", "comment"] },
    summary: { type: "string", description: "Two or three sentences for the author: the verdict and why." },
    comments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          line: { type: "integer", description: "Line in the new file; 0 for the file as a whole." },
          body: { type: "string" },
          blocking: { type: "boolean" },
        },
        required: ["path", "line", "body", "blocking"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "summary", "comments"],
  additionalProperties: false,
} as const;

/**
 * Number each line of the diff by where it sits in the new file, so a line
 * comment can point at it without the model counting hunk offsets (Llama
 * on Workers AI got this wrong). Removed lines get no number.
 */
export function numberPatch(patch: string): string {
  let n = 0;
  let inHunk = false;
  return patch.split("\n").map((l) => {
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (h) { n = Number(h[1]); inHunk = true; return l; }
    if (!inHunk || /^(diff |index |--- |\+\+\+ )/.test(l)) { inHunk = inHunk && !l.startsWith("diff "); return l; }
    if (l.startsWith("-")) return `      ${l}`;
    if (l.startsWith("\\")) return l;
    return `${String(n++).padStart(5)} ${l}`;
  }).join("\n");
}

export interface ReviewPromptOptions {
  skipped?: string[];
  truncatedFiles?: string[];
  chunkIndex?: number;
  totalChunks?: number;
  preChunked?: boolean;
}

export function reviewPrompt(i: ReviewInput, limit: number, opts?: ReviewPromptOptions): string {
  const truncated = opts?.preChunked ? (opts.truncatedFiles?.length ?? 0) > 0 : i.patch.length > limit;
  const cut = !opts?.preChunked && i.patch.length > limit
    ? `${i.patch.slice(0, limit)}\n… (the diff is cut off here: ${i.patch.length - limit} more characters)`
    : i.patch;
  const patch = numberPatch(cut);
  const skipped = opts?.skipped ?? [];
  const truncatedFiles = opts?.truncatedFiles ?? [];
  return [
    `Project: ${i.project}`,
    `Task: ${i.task.title}${i.task.description ? `\n${i.task.description}` : ""}`,
    `Change: ${i.title}${i.summary ? `\n${i.summary}` : ""}`,
    `Declared intent: ${i.intent || "(none)"}`,
    i.brief.length ? `Mergery's brief notes:\n${i.brief.map((b) => `- ${b}`).join("\n")}\n${BRIEF_NOTE}` : "",
    i.checks ? `Checks: \`${i.checks.command}\` runs on the change merged with main before it lands.${i.checks.failed ? `\nThe last run failed. The end of its output:\n${i.checks.failed}` : ""}` : "",
    opts?.totalChunks && opts.totalChunks > 1 ? `Reviewing chunk ${(opts.chunkIndex ?? 0) + 1} of ${opts.totalChunks}.` : "",
    skipped.length ? `Skipped low-signal files (not shown in diff): ${skipped.join(", ")}` : "",
    truncatedFiles.length ? `Truncated files (too large for a single chunk): ${truncatedFiles.join(", ")}` : "",
    truncated ? "The diff below is cut off, so don't approve: review what you can see, and say in the summary which part you couldn't. That is not a blocking comment." : "",
    patch ? `Diff (each line starts with its line number in the new file; removed lines have none):\n${patch}` : "Diff: (no high-signal diff lines to show)",
    "Answer with the JSON object only.",
  ].filter(Boolean).join("\n\n");
}

/** Keep what the model said to what the change actually touches. */
export function parseReview(raw: unknown, files: string[], truncated: boolean, model: string): ReviewResult {
  const r = raw as { verdict?: string; summary?: string; comments?: unknown[] } | null;
  if (!r || !["approve", "request_changes", "comment"].includes(r.verdict ?? "")) return { ok: false, reason: `${model} returned no verdict` };
  const touched = new Set(files);
  const comments: ReviewComment[] = (Array.isArray(r.comments) ? r.comments : [])
    .map((c: any) => ({ path: String(c?.path ?? "").replace(/^[ab]\//, ""), line: Number.isInteger(c?.line) && c.line > 0 ? c.line : undefined, body: String(c?.body ?? "").trim(), blocking: !!c?.blocking }))
    .filter((c) => touched.has(c.path) && c.body)
    .slice(0, 20);
  let verdict = r.verdict as "approve" | "request_changes" | "comment";
  // A blocking comment is a request for changes, whatever the verdict says;
  // and a truncated diff is never approved.
  // A request for changes names what to fix; without a blocking comment it is a comment.
  if (comments.some((c) => c.blocking)) verdict = "request_changes";
  else if (verdict === "request_changes") verdict = "comment";
  if (verdict === "approve" && truncated) verdict = "comment";
  // Smaller models sometimes echo the verdict as the summary.
  const said = String(r.summary ?? "").trim();
  const body = said && !["approve", "request_changes", "comment"].includes(said.toLowerCase())
    ? said
    : verdict === "approve" ? "Looks right for the task; approving." : verdict === "request_changes" ? "Needs changes before it lands: see the line comments." : "Not sure this is ready: see the line comments.";
  return { ok: true, verdict, body, comments, model };
}

async function runReviewCall(m: ReviewModel, prompt: string, files: string[], truncated: boolean): Promise<ReviewResult> {
  if (m.kind === "claude") {
    const client = new Anthropic({ apiKey: m.apiKey, baseURL: m.baseURL });
    try {
      const res = await client.beta.messages.create({
        model: CLAUDE_REVIEW_MODEL,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: "high", format: { type: "json_schema", schema: SCHEMA } },
        system: SYSTEM,
        messages: [{ role: "user", content: prompt }],
      });
      if (res.stop_reason === "refusal") return { ok: false, reason: "Claude declined to review this change" };
      if (res.stop_reason === "max_tokens") return { ok: false, reason: "Claude ran out of room before finishing the review" };
      const text = res.content.find((b) => b.type === "text");
      if (!text || text.type !== "text") return { ok: false, reason: "Claude returned no review" };
      return parseReview(JSON.parse(text.text), files, truncated, "Claude");
    } catch (e) {
      if (e instanceof SyntaxError) return { ok: false, reason: "Claude's review wasn't valid JSON" };
      if (e instanceof Anthropic.APIError) return { ok: false, reason: `Claude unavailable (${e.status ?? "network"}: ${e.message.slice(0, 80)})` };
      throw e;
    }
  }
  // Workers AI answers empty or cut-off now and then ("Workers AI unavailable (empty answer)" 14 times in
  // project mergery, Dec 22-25), and each miss left a change with no verdict for a person to pick up. Try
  // GLM again once, then a second model, before giving up.
  const attempts: { model: string; label: string; glm: boolean }[] = [
    { model: WORKERS_AI_REVIEW_MODEL, label: WORKERS_AI_REVIEW_LABEL, glm: true },
    { model: WORKERS_AI_REVIEW_MODEL, label: WORKERS_AI_REVIEW_LABEL, glm: true },
    { model: WORKERS_AI_FALLBACK_MODEL, label: WORKERS_AI_FALLBACK_LABEL, glm: false },
  ];
  const reasons: string[] = [];
  let outOfRoom = false;
  for (const a of attempts) {
    // The same model with the same budget runs out of room again: go straight to the other one.
    if (a.glm && outOfRoom) continue;
    const r = await workersAiReview(m, a, prompt, files, truncated);
    if (r.ok) return r;
    reasons.push(r.reason);
    if (a.glm && /ran out of room/.test(r.reason)) outOfRoom = true;
  }
  return { ok: false, reason: [...new Set(reasons)].join("; ") };
}

/** One review call to a Workers AI model. */
async function workersAiReview(m: Extract<ReviewModel, { kind: "workers-ai" }>, a: { model: string; label: string; glm: boolean }, prompt: string, files: string[], truncated: boolean): Promise<ReviewResult> {
  try {
    const out = await m.ai.run(a.model as any, {
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }],
      // Workers AI wants the schema wrapped with a name: a bare schema is ignored, and the model answers in whatever shape it likes.
      response_format: { type: "json_schema", json_schema: { name: "review", schema: SCHEMA, strict: true } },
      // GLM always reasons, and the reasoning counts against this budget. Its effort levels are
      // low, high and max; anything else (medium included) means max, which reasoned through all
      // 16k tokens on a 6k-token change and left no room for the answer. Low answers in seconds.
      max_completion_tokens: 16_000,
      ...(a.glm ? { reasoning_effort: "low" } : {}),
    } as any, m.gateway ? { gateway: { id: m.gateway, metadata: { loom: "review" } } } : undefined);
    if ((out as any)?.choices?.[0]?.finish_reason === "length") {
      return { ok: false, reason: `${a.label} ran out of room before finishing the review (${(out as any)?.usage?.completion_tokens ?? "?"} tokens, most of them reasoning)` };
    }
    return parseReview(workersAiJson(out), files, truncated, a.label);
  } catch (e: any) {
    if (e instanceof SyntaxError) return { ok: false, reason: `${a.label}'s review wasn't valid JSON (${e.message.slice(0, 60)})` };
    return { ok: false, reason: `Workers AI unavailable (${String(e?.message ?? e).slice(0, 80)})` };
  }
}

export async function reviewChange(m: ReviewModel, i: ReviewInput): Promise<ReviewResult> {
  const limit = PATCH_LIMIT[m.kind];
  const { chunks, skipped, truncatedFiles } = packPatchChunks(i.patch, limit);

  if (chunks.length <= 1) {
    const chunk = chunks[0] ?? "";
    const truncated = truncatedFiles.length > 0;
    const prompt = reviewPrompt(
      { ...i, patch: chunk },
      limit,
      { skipped, truncatedFiles, preChunked: true },
    );
    return runReviewCall(m, prompt, i.files, truncated);
  }

  const toReview = chunks.slice(0, MAX_CHUNKS);
  const unreviewed = chunks.slice(MAX_CHUNKS);
  const unreviewedFiles = unreviewed.flatMap((c) => splitPatchByFile(c).map((f) => f.path).filter(Boolean));
  const results: ReviewResult[] = [];
  for (let idx = 0; idx < toReview.length; idx++) {
    const chunkTruncatedFiles = truncatedFiles.filter((f) => toReview[idx].includes(`diff for ${f} is cut off`));
    const prompt = reviewPrompt(
      { ...i, patch: toReview[idx] },
      limit,
      { skipped: idx === 0 ? skipped : [], truncatedFiles: chunkTruncatedFiles, chunkIndex: idx, totalChunks: chunks.length, preChunked: true },
    );
    results.push(await runReviewCall(m, prompt, i.files, chunkTruncatedFiles.length > 0));
  }

  const merged = mergeReviewResults(results, chunks.length);
  if (merged.ok && unreviewed.length > 0) {
    const note = unreviewedFiles.length
      ? `Unreviewed files (exceeded ${MAX_CHUNKS}-chunk limit): ${unreviewedFiles.join(", ")}`
      : `${unreviewed.length} additional chunk(s) were not reviewed (exceeded ${MAX_CHUNKS}-chunk limit).`;
    return {
      ...merged,
      verdict: merged.verdict === "approve" ? "comment" : merged.verdict,
      body: merged.body ? `${merged.body}\n\n${note}` : note,
    };
  }
  return merged;
}
