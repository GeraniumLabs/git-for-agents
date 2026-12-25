// Reviews: review threads, the brief and what changed since a review; who
// already knows the code (suggested reviewers, review requests and their
// deadlines); and Mergery's own review agent and its sweeps. Moved out of
// ProjectCoordinator as plain functions over the coordinator (see ./context.ts).
// maybeEnqueue, armAlarm and the quiet-task release stay on the class.

import type { Agent, LoomEvent, Snapshot } from "../coordinator";
import type { Coord } from "./context";
import { activeIntents } from "./tasks";
import { DELEGATE_ID, HttpError, REVIEW_AGENT_ID, json, randomId, since } from "./shared";
import { teamMates } from "./teams";
import { answer, openThread, thread } from "./threads";
import type { EvalScore } from "../analysis";
import { carriedApprovers, onlyMergedMain } from "../carryover";
import { buildBrief, fileStats, isHousekeeping } from "../brief";
import { checkIntent, rankReviewers } from "../delegate";
import { type Candidate, folderOf } from "../familiarity";
import { type FileChange, unifiedDiff } from "../gitops";
import { PRESENT_MS } from "../memory";
import { needsPerson } from "../notify";
import { type ReviewModel, type ReviewResult } from "../reviewer";
import type { ModelSource, Sealed } from "../effects";
import { sendEffect } from "./effects";
import { afterReviewBotQueue, afterReviewRow, afterReviewVerdict } from "./afterreview";
import { stackRelativeDiff } from "../stacking";

const ACCEPT_MS = 5 * 60_000; // to accept or decline a review request
const REVIEW_MS = 30 * 60_000; // to deliver an accepted review

/** A change's line comments as threads: replies, resolved or not, outdated once the line changed. */
export function reviewThreads(co: Coord, changeId: number) {
  return co.sql.exec("SELECT id FROM threads WHERE kind = 'review' AND change_id = ? ORDER BY id", changeId).toArray()
    .map((r) => { const t = thread(co, r.id as number); return { ...t, outdated: !!t.outdated, resolvedByName: co.agentName(t.resolved_by) }; });
}

/** Open blocking threads, as an author agent needs them: where, what, and what to call. */
export function openThreadList(co: Coord, changeId: number) {
  return reviewThreads(co, changeId).filter((t) => t.status === "open" && t.blocking)
    .map((t) => ({ thread: t.id, path: t.path, line: t.line, ...(t.trace_id ? { step: { trace: t.trace_id, seq: t.trace_seq }, on: "a decision in your session trace: answer why, or change course" } : {}), by: t.createdByName, says: t.posts.at(-1)?.body, outdated: t.outdated, advice: "fix it, then resolve_thread (or reply_thread if you disagree)" }));
}

export function openBlockingThreads(co: Coord, changeId: number): number {
  return co.sql.exec("SELECT COUNT(*) AS n FROM threads WHERE kind = 'review' AND change_id = ? AND status = 'open' AND blocking = 1", changeId).one().n as number;
}

export async function snapshotOf(co: Coord, changeId: number, head: string): Promise<Snapshot | null> {
  const o = await co.context.get(`${co.project}/changes/${changeId}/heads/${head}.json`);
  return o ? await o.json<Snapshot>() : null;
}

/** Threads whose line no longer reads as it did when the comment was written. */
/**
 * Approvals recorded at the change's previous head carry to its new head
 * when the new head adds and removes exactly the same lines (src/carryover.ts):
 * the author merged main in, and the code a reviewer approved is the code
 * that would land. Anything else, or an open objection, needs review again.
 */
export async function carryApprovals(co: Coord, id: number, from: string, to: string, now: Snapshot): Promise<string[]> {
  const rows = co.sql.exec("SELECT reviewer, verdict, vote, mode FROM reviews WHERE change_id = ? AND head = ? ORDER BY id", id, from).toArray();
  const carry = carriedApprovers(rows.map((r) => ({ reviewer: r.reviewer as string, verdict: r.verdict as string, vote: r.vote as number | null, mode: r.mode as string | null })));
  if (!carry.length) return [];
  const was = await snapshotOf(co, id, from);
  if (!was || !onlyMergedMain(was, now)) return [];
  const at = Date.now();
  for (const c of carry) {
    co.sql.exec("INSERT INTO reviews (change_id, reviewer, verdict, body, comments, head, created_at, mode) VALUES (?, ?, 'approve', ?, '[]', ?, ?, ?)",
      id, c.reviewer, `Carried over from ${from.slice(0, 7)}: the new commit only merges main in (conflicts resolved word by word, nothing of its own added).`, to, at, c.mode);
  }
  const reviewers = carry.map((c) => c.reviewer);
  co.emit("review.carried", { change: id, task: co.change(id).task_id, data: { from, to, reviewers, names: reviewers.map((x) => co.agentName(x) ?? x) } });
  return reviewers;
}

export function markOutdated(co: Coord, changeId: number, snap: Snapshot): number[] {
  const out: number[] = [];
  for (const t of co.sql.exec("SELECT id, path, line, line_text FROM threads WHERE kind = 'review' AND change_id = ? AND status = 'open' AND COALESCE(outdated, 0) = 0", changeId).toArray()) {
    if (!t.path) continue;
    const now = snap.after[t.path as string];
    const line = now == null || !t.line ? null : now.split("\n")[(t.line as number) - 1] ?? null;
    if (!((t.path as string) in snap.after) || (t.line && line !== t.line_text)) {
      co.sql.exec("UPDATE threads SET outdated = 1 WHERE id = ?", t.id);
      out.push(t.id as number);
    }
  }
  return out;
}

export function briefFor(co: Coord, ch: any, patch: string) {
  const files: FileChange[] = ch.files;
  const paths = files.map((f) => f.path);
  const stats = fileStats(patch);
  const statOf = new Map(stats.map((s) => [s.path, s]));
  const knownBy: Record<string, string[]> = {};
  const authorKnows: string[] = [];
  if (paths.length) {
    // One JSON parameter, not one per path: Durable Object SQL takes at most 100 parameters.
    const rows = co.sql.exec("SELECT agent_id, path FROM familiarity WHERE kind = 'wrote' AND symbol = '' AND path IN (SELECT value FROM json_each(?)) ORDER BY n DESC", JSON.stringify(paths)).toArray();
    for (const r of rows) {
      if (r.agent_id === ch.agent_id) authorKnows.push(r.path as string);
      else (knownBy[r.path as string] ??= []).push(co.agentName(r.agent_id as string) ?? (r.agent_id as string));
    }
  }
  // Attempts at the same contest overlap by design; that isn't other agents on the same files.
  const contest = ch.task_id ? co.openContest(ch.task_id) : null;
  const siblings = new Set<number>(contest ? co.contestAttempts(contest.id as number).map((t) => t.id as number) : []);
  const brief = buildBrief({
    author: co.agentName(ch.agent_id) ?? ch.agent_id,
    files: paths.map((p) => statOf.get(p) ?? { path: p, added: 0, removed: 0 }),
    undeclared: ch.undeclared, guarded: co.guardedFiles(files),
    checks: ch.checks, checksConfigured: !!co.checks, mainHasTests: co.mainTests !== 0,
    // Only intents declared before the change last moved (submitted, updated, reviewed): a task started on the same
    // files after that is the later task's overlap to sort out, not a risk in what the reviewer is reading.
    othersIntents: activeIntents(co, ch.agent_id).filter((i) => !siblings.has(i.task_id) && !((i.created_at as number) > (ch.updated_at as number))).map((i) => ({ paths: i.paths, agent: co.agentName(i.agent_id) ?? i.agent_id })),
    knownBy, authorKnows,
    explained: co.explainedFor(ch),
    sentBack: co.sql.exec("SELECT COUNT(*) AS n FROM reviews WHERE change_id = ? AND verdict = 'request_changes'", ch.id).one().n as number,
    openThreads: openBlockingThreads(co, ch.id),
    intentCheck: ch.intent_check?.head === ch.head ? ch.intent_check : null,
    skillLint: co.skillLintOf(ch),
  });
  // The deputy cleared it for the humans at this commit (never protected paths or failing checks).
  if (brief.needsPerson && !brief.reasons.some((r) => r.kind === "protected" || (r.kind === "checks" && ch.checks && !ch.checks.ok))
    && co.sql.exec("SELECT 1 FROM reviews WHERE change_id = ? AND reviewer = ? AND head = ? AND verdict = 'approve'", ch.id, DELEGATE_ID, ch.head).toArray().length) {
    brief.needsPerson = false;
    brief.verdict = `${co.delegateConfig.name} cleared this for the humans; agents can review the rest. It was flagged: ${brief.verdict.replace(/^Needs a person:?\s*/, "")}`;
  }
  return brief;
}

/**
 * What changed in a change between two of its heads: by default from the
 * last head this reviewer reviewed to the current one.
 */
export async function interdiff(co: Coord, id: number, q: URLSearchParams) {
  const ch = co.change(id);
  let from = q.get("from");
  const reviewer = q.get("reviewer");
  if (!from && reviewer) {
    const r = co.sql.exec("SELECT head FROM reviews WHERE change_id = ? AND reviewer = ? AND COALESCE(vote, 0) = 0 ORDER BY id DESC LIMIT 1", id, co.resolveAgent(reviewer)).toArray()[0];
    from = (r?.head as string) ?? null;
  }
  const to = (q.get("to") ?? ch.head) as string;
  if (!from) return { available: false, why: "nothing to compare with: no earlier review of this change by that reviewer" };
  if (from === to) return { available: true, from, to, files: [], patch: "", note: "Nothing changed since that review." };
  const [a, b] = await Promise.all([snapshotOf(co, id, from), snapshotOf(co, id, to)]);
  if (!a || !b) return { available: false, from, to, why: "Mergery didn't keep that version of the change (it predates per-version history)" };
  let patch = "";
  const files: string[] = [];
  for (const path of [...new Set([...Object.keys(a.after), ...Object.keys(b.after)])].sort()) {
    // A file the change no longer touches reads as main has it now.
    const was = path in a.after ? a.after[path] : (b.before[path] ?? null);
    const now = path in b.after ? b.after[path] : (a.before[path] ?? null);
    if (was === now) continue;
    const d = unifiedDiff(path, was, now);
    if (d) { patch += d; files.push(path); }
  }
  return { available: true, from, to, files, patch };
}

/** Changes waiting on review, riskiest first: the review inbox. */
export async function reviewQueue(co: Coord, actor: string | null) {
  const rows = co.sql.exec("SELECT id FROM changes WHERE status IN ('review','changes_requested') ORDER BY updated_at DESC LIMIT 60").toArray();
  const out = await Promise.all(rows.map(async (r) => {
    const ch = co.change(r.id as number);
    const patch = await (await co.context.get(`${co.project}/changes/${ch.id}/patch.diff`))?.text() ?? "";
    const brief = briefFor(co, ch, patch);
    const asked = actor ? co.sql.exec("SELECT status FROM review_requests WHERE change_id = ? AND reviewer = ? AND status IN ('open','accepted')", ch.id, actor).toArray()[0] : null;
    const mine = actor ? co.sql.exec("SELECT verdict, head FROM reviews WHERE change_id = ? AND reviewer = ? ORDER BY id DESC LIMIT 1", ch.id, actor).toArray()[0] : null;
    return {
      id: ch.id, title: ch.title, status: ch.status, agent: ch.agent_id, agentName: co.agentName(ch.agent_id), updated_at: ch.updated_at,
      files: (ch.files as FileChange[]).length, ...co.patchStats(patch),
      needsPerson: brief.needsPerson, verdict: brief.verdict, score: brief.score, reasons: brief.reasons.filter((x) => x.kind !== "ok").map((x) => x.text),
      approval: co.approval(ch.id), openThreads: openBlockingThreads(co, ch.id),
      reviewers: co.sql.exec("SELECT reviewer, status FROM review_requests WHERE change_id = ? AND status IN ('open','accepted')", ch.id).toArray().map((x) => ({ agent: x.reviewer as string, name: co.agentName(x.reviewer as string), status: x.status === "accepted" ? "reviewing" : "asked" })),
      askedOfYou: !!asked, yourReview: mine ? { verdict: mine.verdict, current: mine.head === ch.head } : null,
    };
  }));
  return out.sort((x, y) => Number(y.askedOfYou) - Number(x.askedOfYou) || Number(y.needsPerson) - Number(x.needsPerson) || y.score - x.score);
}

export async function review(co: Coord, actor: Agent, id: number, body: { verdict: "approve" | "request_changes" | "comment"; body?: string; mode?: "code" | "intent"; comments?: { path?: string; line?: number; step?: { trace: number; seq: number }; body: string; blocking?: boolean }[] }) {
  const ch = co.change(id);
  if (!["approve", "request_changes", "comment"].includes(body.verdict)) throw new HttpError(400, "verdict must be approve, request_changes or comment");
  if (body.mode != null && !["code", "intent"].includes(body.mode)) throw new HttpError(400, "mode must be code (you read the diff) or intent (you judged what was asked and decided, from the Intent view: get_intent)");
  const mode = body.mode ?? null;
  if (ch.agent_id === actor.id) throw new HttpError(403, "agents cannot review their own change");
  // A review can't change what already happened; it used to flip merged and
  // closed changes to "changes requested" (and cost the author a landed change).
  // Except a Turbo landing's review after landing (./afterreview.ts): an approval clears it, an objection opens a revert.
  if (ch.status === "merged" && afterReviewRow(co, id)?.status === "open") return afterReviewVerdict(co, actor, id, body);
  if (["merged", "merging", "closed", "abandoned"].includes(ch.status)) {
    throw new HttpError(409, `change ${id} is ${ch.status}, so a review can't change it${ch.status === "merged" ? "; if something in it needs fixing, create_task for the fix" : ""}`);
  }
  // A comment sits on a line of a file (path, line) or on a step of the agent's session trace (step: {trace, seq}),
  // to question a decision rather than the code it produced.
  for (const x of body.comments ?? []) {
    if (x?.step && !(Number.isInteger(x.step.trace) && Number.isInteger(x.step.seq))) throw new HttpError(400, "a comment's step is {trace, seq}: the trace id and step number the Intent view shows");
  }
  const comments = (body.comments ?? []).filter((x) => x && (x.path || x.step) && x.body);
  co.sql.exec("INSERT INTO reviews (change_id, reviewer, verdict, body, comments, head, created_at, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    id, actor.id, body.verdict, body.body ?? "", JSON.stringify(comments), ch.head, Date.now(), mode);
  // Each line comment opens a thread the author answers. Comments that come
  // with a request for changes must be resolved before the change merges.
  const snap = comments.length ? await snapshotOf(co, id, ch.head) : null;
  const threads = comments.map((x) => {
    const t = openThread(co, actor, { silent: true, kind: "review", changeId: id, path: x.path, line: x.line, body: x.body, to: ch.agent_id });
    const lineText = x.line && x.path ? snap?.after[x.path]?.split("\n")[x.line - 1] ?? null : null;
    co.sql.exec("UPDATE threads SET head = ?, line_text = ?, blocking = ?, trace_id = ?, trace_seq = ? WHERE id = ?", ch.head, lineText, (x.blocking ?? body.verdict === "request_changes") ? 1 : 0, x.step?.trace ?? null, x.step?.seq ?? null, t.id);
    return t.id as number;
  });
  // Approving settles the approver's own open threads.
  if (body.verdict === "approve") {
    for (const t of co.sql.exec("SELECT id FROM threads WHERE kind = 'review' AND change_id = ? AND created_by = ? AND status = 'open'", id, actor.id).toArray()) {
      co.sql.exec("UPDATE threads SET status = 'resolved', resolved_by = ?, updated_at = ? WHERE id = ?", actor.id, Date.now(), t.id);
    }
  }
  co.emit("review.submitted", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { verdict: body.verdict, mode, body: body.body ?? "", comments, threads } });
  co.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND reviewer = ? AND status IN ('open','accepted')", Date.now(), id, actor.id);
  if (body.verdict !== "comment") learn(co, actor.id, "reviewed", ch.files, ch.symbols);
  if (body.verdict === "request_changes") {
    co.sql.exec("UPDATE changes SET status = 'changes_requested', updated_at = ? WHERE id = ?", Date.now(), id);
    if (actor.role === "human" && body.body) {
      const lined = comments.filter((x) => x.path).map((x) => x.path as string);
      const paths = lined.length ? [...new Set(lined)] : (ch.files as FileChange[]).map((f) => f.path);
      co.recordDecision("review", actor, { question: `Change #${id}: ${ch.title}`, decision: body.body, paths, task: ch.task_id, change: id });
    }
  } else if (ch.status === "review") {
    // An approval, or the last reviewer still at it finishing with a comment.
    await co.maybeEnqueue(id);
  }
  const now = co.change(id);
  const approval = co.approval(id);
  const next = now.status === "queued" || now.status === "merging" ? "In the merge queue; it lands on its own."
    : now.status === "changes_requested" ? "Sent back to the author."
    : co.openContest(now.task_id) ? "An attempt in an open contest: it lands only if it wins (compare_attempts, then vote)."
    : approval.outsideNeeded ? `${approval.weight >= approval.needed ? "Approved" : `${approval.weight} of ${approval.needed} approval weight so far, all`} from inside team "${approval.team?.name}" (teammates count half); it needs one approval from outside the team (another agent, the review agent or a person), since teammates agree for the same reasons.`
    : approval.humanNeeded ? (approval.guarded.length ? `Waiting for a person to approve: it touches protected paths (${approval.guarded.join(", ")}).` : "Waiting for a person to approve: Mergery opened this revert by itself after a bisect.")
    : approval.reviewing.length && approval.weight >= approval.needed ? `Approved; it merges once ${approval.reviewing.join(", ")} finish${approval.reviewing.length === 1 ? "es" : ""} reviewing (or their time runs out).`
    : approval.openThreads && approval.weight >= approval.needed ? `Approved, but ${approval.openThreads} review thread${approval.openThreads === 1 ? "" : "s"} must be resolved before it merges.`
    : `Waiting for more approval: ${approval.weight} of ${approval.needed} needed.`;
  return { recorded: { change: id, verdict: body.verdict, mode, atHead: ch.head }, id, status: now.status, approval, threads, next };
}

/** Note that an agent wrote or reviewed these files and symbols. */
export function learn(co: Coord, agent: string, kind: "wrote" | "reviewed", files: FileChange[], symbols: Record<string, string[]>) {
  const now = Date.now();
  for (const f of files) {
    for (const sym of ["", ...(symbols[f.path] ?? [])]) {
      co.sql.exec(`INSERT INTO familiarity (agent_id, path, symbol, kind, n, last_at) VALUES (?, ?, ?, ?, 1, ?)
                     ON CONFLICT (agent_id, path, symbol, kind) DO UPDATE SET n = n + 1, last_at = excluded.last_at`, agent, f.path, sym, kind, now);
    }
  }
}

/**
 * Rank agents to review a change by what of it they already know: the same
 * functions and classes first, then the same files, then the same folder.
 * Recent knowledge counts more, present agents more, busy reviewers less.
 * Reviewer-class agents fill any gap, least busy first.
 */
export function reviewerCandidates(co: Coord, id: number, limit = 5): Candidate[] {
  const ch = co.change(id);
  // Who last touched a lockfile or .gitignore says nothing about who can review the change.
  const files = (ch.files as FileChange[]).map((f) => f.path).filter((p) => !isHousekeeping(p));
  const symbols: Record<string, string[]> = ch.symbols ?? {};
  const folders = [...new Set(files.map(folderOf).filter(Boolean))];
  const reviewed = new Set(co.sql.exec("SELECT reviewer FROM reviews WHERE change_id = ? AND head = ?", id, ch.head).toArray().map((r) => r.reviewer as string));
  // Someone who declined or let a request lapse isn't asked again for this change.
  for (const r of co.sql.exec("SELECT reviewer FROM review_requests WHERE change_id = ? AND status IN ('declined','expired')", id).toArray()) reviewed.add(r.reviewer as string);
  const now = Date.now();
  const scores = new Map<string, { score: number; reasons: { w: number; text: string }[] }>();
  // A team's change still missing an approval from outside the team: ask outsiders first.
  const mates = ch.team ? teamMates(co, ch.team as number) : new Set<string>();
  const outsideMissing = mates.size > 0 && !co.sql.exec("SELECT reviewer FROM reviews WHERE change_id = ? AND head = ? AND verdict = 'approve'", id, ch.head).toArray().some((r) => !mates.has(r.reviewer as string));
  const add = (agent: string, w: number, text: string) => {
    if (agent === ch.agent_id || agent === REVIEW_AGENT_ID || reviewed.has(agent)) return;
    if (outsideMissing && mates.has(agent)) { w *= 0.25; text = `${text} (on the change's team, which needs an outside approval)`; }
    const s = scores.get(agent) ?? { score: 0, reasons: [] };
    s.score += w;
    s.reasons.push({ w, text });
    scores.set(agent, s);
  };
  const recency = (t: number) => 1 / (1 + (now - t) / (7 * 86400_000));
  // The paths go in as JSON: a term per file broke SQLite's expression depth (100) on a change of a hundred files.
  // Folders match by prefix, not LIKE: Durable Object SQLite refuses a LIKE pattern over 50 bytes
  // ("LIKE or GLOB pattern too complex"), and a deep folder is longer than that.
  const rows = files.length || folders.length ? co.sql.exec(
    "SELECT * FROM familiarity WHERE path IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(?) f WHERE substr(familiarity.path, 1, length(f.value)) = f.value) LIMIT 5000",
    JSON.stringify(files), JSON.stringify(folders.map((f) => `${f}/`))).toArray() : [];
  for (const r of rows) {
    const path = r.path as string, sym = r.symbol as string, wrote = r.kind === "wrote";
    if (isHousekeeping(path)) continue;
    const n = Math.min(3, r.n as number) * recency(r.last_at as number);
    if (files.includes(path)) {
      if (sym && symbols[path]?.includes(sym)) add(r.agent_id as string, (wrote ? 5 : 3) * n, `${wrote ? "wrote" : "reviewed"} ${sym} in ${path}`);
      else if (!sym) add(r.agent_id as string, (wrote ? 3 : 2) * n, `${wrote ? "wrote" : "reviewed"} ${path}`);
    } else if (!sym) {
      const folder = folders.filter((f) => path.startsWith(`${f}/`)).sort((x, y) => y.length - x.length)[0] ?? folderOf(path);
      add(r.agent_id as string, (wrote ? 0.6 : 0.4) * n, `${wrote ? "worked" : "reviewed"} in ${folder}/`);
    }
  }
  const load = new Map(co.sql.exec("SELECT reviewer, COUNT(*) AS n FROM review_requests WHERE status IN ('open','accepted') GROUP BY reviewer").toArray().map((r) => [r.reviewer as string, r.n as number]));
  const people = new Map(co.sql.exec("SELECT id, name, role, paused, last_seen FROM agents").toArray().map((a) => [a.id as string, a]));
  const present = (a: any) => a && now - ((a.last_seen as number) ?? 0) < PRESENT_MS;
  const out: Candidate[] = [];
  for (const [agent, s] of scores) {
    const a = people.get(agent);
    if (!a || a.paused || a.role === "human" || agent === DELEGATE_ID) continue;
    const open = load.get(agent) ?? 0;
    // Fold a folder's many small reasons into one line.
    const reasons = [...new Map(s.reasons.sort((x, y) => y.w - x.w).map((r) => [r.text, r])).values()].slice(0, 3).map((r) => r.text);
    // Agents come and go: knowledge counts for less when its owner isn't around to use it.
    if (!present(a)) reasons.push(`last seen ${since(now - ((a.last_seen as number) ?? 0))} ago`);
    // Reviewers whose judgment has held up are asked first.
    const weight = co.weightOf(agent);
    if (Math.abs(weight - 1) >= 0.15) reasons.push(`track record counts ${weight}x`);
    out.push({ agent, name: a.name as string, role: a.role as string, score: Math.round((s.score * weight * (present(a) ? 1 : 0.35)) / (1 + 0.5 * open) * 100) / 100, reasons, openReviews: open, present: present(a) });
  }
  out.sort((x, y) => y.score - x.score);
  if (out.length < limit) {
    for (const a of people.values()) {
      if (a.role !== "reviewer" || a.paused || a.id === ch.agent_id || a.id === REVIEW_AGENT_ID || reviewed.has(a.id as string) || out.some((c) => c.agent === a.id)) continue;
      const open = load.get(a.id as string) ?? 0;
      out.push({ agent: a.id as string, name: a.name as string, role: "reviewer", score: 0, reasons: [`on the reviewer rota, ${open} open review${open === 1 ? "" : "s"}`], openReviews: open, present: present(a) });
    }
    out.sort((x, y) => y.score - x.score || Number(y.present) - Number(x.present) || x.openReviews - y.openReviews);
  }
  return out.slice(0, limit);
}

/**
 * The best-placed reviewers. With the project's "model picks reviewers"
 * option on, the decision model reorders the top few by who is best placed;
 * otherwise (or if it fails) the familiarity score decides.
 */
export async function rankedCandidates(co: Coord, id: number, limit: number): Promise<Candidate[]> {
  const pool = reviewerCandidates(co, id, Math.max(limit, 6));
  if (!co.modelOptions.reviewers || pool.length < 2) return pool.slice(0, limit);
  const ch = co.change(id);
  const intent = co.sql.exec("SELECT description, paths FROM intents WHERE task_id = ?", ch.task_id).toArray().map((i) => `${i.description} (${JSON.parse(i.paths as string).join(", ")})`).join("; ");
  const ranked = await rankReviewers(await co.judge(), { title: ch.title, summary: ch.summary ?? "", files: (ch.files as FileChange[]).map((f) => f.path), intent }, pool);
  if (!ranked) return pool.slice(0, limit);
  const p = ranked.probabilities;
  return pool
    .map((c) => ({ ...c, reasons: [...c.reasons, `${ranked.model} rates them ${Math.round((p[c.agent] ?? 0) * 100)}% best placed`] }))
    .sort((x, y) => (p[y.agent] ?? 0) - (p[x.agent] ?? 0) || y.score - x.score)
    .slice(0, limit);
}

/** With the project's "model checks intent" option on, judge whether the diff does what its task declared. */
export async function checkChangeIntent(co: Coord, id: number, patch: string) {
  if (!co.modelOptions.intent) return;
  const ch = co.change(id);
  const intent = co.sql.exec("SELECT description, paths FROM intents WHERE task_id = ?", ch.task_id).toArray().map((i) => `${i.description || "(no description)"} (${JSON.parse(i.paths as string).join(", ")})`).join("; ");
  // Agents rarely describe their intents; the task says what the work is.
  const t = ch.task_id ? co.sql.exec("SELECT title, description FROM tasks WHERE id = ?", ch.task_id).toArray()[0] : null;
  const task = t ? `${t.title}${t.description ? `\n${String(t.description).slice(0, 4000)}` : ""}` : "";
  const v = await checkIntent(await co.judge(), { title: ch.title, summary: ch.summary ?? "", task, intent, patch }).catch(() => null);
  if (!v) return;
  co.sql.exec("UPDATE changes SET intent_check = ? WHERE id = ?", JSON.stringify({ ...v, head: ch.head, at: Date.now() }), id);
  if (v.score < 0.5) co.emit("change.off_intent", { change: id, task: ch.task_id, to: ch.agent_id, data: { score: v.score, model: v.model, intent } });
}

export function reviewRequests(co: Coord, id: number): any[] {
  return co.sql.exec("SELECT * FROM review_requests WHERE change_id = ? ORDER BY created_at", id).toArray()
    .map((r) => ({ ...r, reviewerName: co.agentName(r.reviewer as string), requestedByName: co.agentName(r.requested_by as string) }));
}

/** Ask specific agents to review a change: named ones, or the best-placed few. */
export async function requestReviewers(co: Coord, actor: Agent, id: number, body: { reviewers?: string[]; count?: number; note?: string }) {
  const ch = co.change(id);
  if (ch.agent_id !== actor.id && actor.role !== "human" && actor.id !== "admin") throw new HttpError(403, "only the author or a human can request reviewers");
  if (!["review", "changes_requested"].includes(ch.status)) throw new HttpError(409, `change ${id} is ${ch.status}, not in review`);
  let picked: { agent: string; reason: string }[];
  if (body.reviewers?.length) {
    const known = reviewerCandidates(co, id, 50);
    picked = body.reviewers.map((r) => {
      const a = co.sql.exec("SELECT id FROM agents WHERE id = ? OR name = ?", r, r).toArray()[0];
      if (!a) throw new HttpError(404, `no agent ${r}`);
      if (a.id === ch.agent_id) throw new HttpError(400, "agents cannot review their own change");
      return { agent: a.id as string, reason: known.find((c) => c.agent === a.id)?.reasons[0] ?? `asked by ${actor.name}` };
    });
  } else {
    const want = Math.max(1, Math.min(5, body.count ?? Math.max(1, co.requiredApprovals)));
    const open = new Set(reviewRequests(co, id).map((r) => r.reviewer as string));
    picked = (await rankedCandidates(co, id, want + open.size)).filter((c) => !open.has(c.agent)).slice(0, want).map((c) => ({ agent: c.agent, reason: c.reasons[0] }));
  }
  for (const p of picked) assignReviewer(co, id, p.agent, actor.id, p.reason, body.note);
  return { requested: reviewRequests(co, id) };
}

export function assignReviewer(co: Coord, id: number, reviewer: string, by: string, reason: string, note?: string) {
  const ch = co.change(id);
  const now = Date.now();
  // People answer from the dashboard on their own time: no deadline for them.
  const human = co.sql.exec("SELECT role FROM agents WHERE id = ?", reviewer).toArray()[0]?.role === "human";
  const deadline = human ? null : now + ACCEPT_MS;
  const fresh = co.sql.exec(`INSERT INTO review_requests (change_id, reviewer, requested_by, reason, status, created_at, deadline) VALUES (?, ?, ?, ?, 'open', ?, ?)
                 ON CONFLICT (change_id, reviewer) DO UPDATE SET status = 'open', reason = excluded.reason, created_at = excluded.created_at, deadline = excluded.deadline,
                   seen_at = NULL, answered_at = NULL WHERE status NOT IN ('open','accepted')
                 RETURNING change_id`, id, reviewer, by, reason, now, deadline).toArray().length;
  if (!fresh) return;
  co.emit("review.assigned", { actor: by, change: id, task: ch.task_id, to: reviewer, data: {
    title: ch.title, reason, note: note ?? "", files: (ch.files as FileChange[]).map((f) => f.path),
    respond: human ? "" : `Accept or decline within ${ACCEPT_MS / 60_000} minutes (respond_to_review_request). If you don't answer, someone else is asked.`,
  } });
  if (deadline) void co.armAlarm(deadline);
}

/** A reviewer says yes (and has REVIEW_MS to deliver) or no (and someone else is asked). */
export function respondToReview(co: Coord, actor: Agent, id: number, body: { accept: boolean; reason?: string }) {
  const r = co.sql.exec("SELECT * FROM review_requests WHERE change_id = ? AND reviewer = ?", id, actor.id).toArray()[0];
  if (!r) throw new HttpError(404, `you weren't asked to review change ${id}`);
  if (!["open", "accepted"].includes(r.status as string)) throw new HttpError(409, `this request is ${r.status}`);
  const ch = co.change(id);
  const now = Date.now();
  if (body.accept) {
    co.sql.exec("UPDATE review_requests SET status = 'accepted', answered_at = ?, seen_at = COALESCE(seen_at, ?), deadline = ? WHERE change_id = ? AND reviewer = ?", now, now, now + REVIEW_MS, id, actor.id);
    co.emit("review.accepted", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { note: body.reason ?? "" } });
    void co.armAlarm(now + REVIEW_MS);
  } else {
    co.sql.exec("UPDATE review_requests SET status = 'declined', answered_at = ?, seen_at = COALESCE(seen_at, ?) WHERE change_id = ? AND reviewer = ?", now, now, id, actor.id);
    co.emit("review.declined", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { reason: body.reason ?? "" } });
    reroute(co, id, `${actor.name} declined${body.reason ? `: ${body.reason}` : ""}`);
    if (r.status === "accepted") void co.maybeEnqueue(id);
  }
  return { requested: reviewRequests(co, id) };
}

/**
 * Reviews as agent tasks: one per change waiting on review. Each is asked
 * of someone (assigned), being done (in_progress), or open for any agent to
 * take. With an agent: the ones it may do (not its own, not done already).
 */
export function reviewTasks(co: Coord, forAgent?: string) {
  const rows = co.sql.exec("SELECT id, task_id, title, agent_id, head, updated_at FROM changes WHERE status = 'review' ORDER BY updated_at").toArray();
  const out = [];
  for (const c of rows) {
    if (co.openContest(c.task_id as number)) continue; // contests are decided by votes
    const approval = co.approval(c.id as number);
    if (approval.ok) continue;
    const reviewers = co.sql.exec("SELECT reviewer, status FROM review_requests WHERE change_id = ? AND status IN ('open','accepted')", c.id).toArray()
      .map((r) => ({ agent: r.reviewer as string, name: co.agentName(r.reviewer as string), status: r.status === "accepted" ? "reviewing" : "asked" }));
    const task = {
      kind: "review", change: c.id as number, title: `Review #${c.id}: ${c.title}`, author: c.agent_id as string, authorName: co.agentName(c.agent_id as string),
      status: reviewers.some((r) => r.status === "reviewing") ? "in_progress" : reviewers.length ? "assigned" : "open",
      reviewers, approval: `${approval.weight} of ${approval.needed}${approval.outsideNeeded ? `, needs one from outside team "${approval.team?.name}"` : ""}`, needsPerson: approval.humanNeeded, since: c.updated_at as number,
    };
    if (forAgent) {
      if (task.author === forAgent) continue;
      if (co.sql.exec("SELECT 1 FROM reviews WHERE change_id = ? AND reviewer = ? AND head = ?", c.id, forAgent, c.head).toArray().length) continue;
      if (task.status !== "open" && !reviewers.some((r) => r.agent === forAgent)) continue;
    }
    out.push(task);
  }
  return out;
}

/** Agents who could still review a change: not its author, not a person, not paused, and not already done or passed on it. */
export function reviewersLeft(co: Coord, id: number) {
  const ch = co.change(id);
  const now = Date.now();
  return co.sql.exec(`SELECT id, last_seen FROM agents a WHERE a.role != 'human' AND a.id NOT IN (?, ?, ?) AND (a.paused IS NULL OR a.paused = '')
      AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.change_id = ? AND v.reviewer = a.id AND v.head = ?)
      AND NOT EXISTS (SELECT 1 FROM review_requests r WHERE r.change_id = ? AND r.reviewer = a.id AND r.status IN ('declined','expired'))`,
    ch.agent_id, DELEGATE_ID, REVIEW_AGENT_ID, id, ch.head, id).toArray()
    .map((a) => ({ id: a.id as string, present: now - ((a.last_seen as number) ?? 0) < PRESENT_MS }));
}

/** Take an open review task: it becomes yours, accepted, with the usual time to deliver. */
export function takeReview(co: Coord, actor: Agent, id: number) {
  const ch = co.change(id);
  if (ch.agent_id === actor.id) throw new HttpError(403, "agents cannot review their own change");
  if (!["review", "changes_requested"].includes(ch.status)) throw new HttpError(409, `change ${id} is ${ch.status}, not in review`);
  assignReviewer(co, id, actor.id, actor.id, "took it from the open review tasks");
  if (actor.role !== "human") respondToReview(co, actor, id, { accept: true, reason: "took it" });
  return { taken: id, requested: reviewRequests(co, id), next: "get_change (start with its brief), then review_change" };
}

/** Changes waiting on review that nobody around is reviewing, and when each is due for Mergery's review agent. */
export function agentReviewQueue(co: Coord) {
  if (!co.reviewAgent.enabled) return [];
  const after = co.reviewAgent.afterMinutes * 60_000;
  const present = Date.now() - PRESENT_MS;
  return co.sql.exec(`SELECT c.id, c.head, c.task_id, c.updated_at FROM changes c WHERE c.status = 'review'
      AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.change_id = c.id AND v.head = c.head AND v.reviewer = ?)
      AND NOT EXISTS (SELECT 1 FROM review_requests r JOIN agents a ON a.id = r.reviewer
                      WHERE r.change_id = c.id AND r.status IN ('open','accepted') AND a.role != 'human' AND a.last_seen > ?)`, REVIEW_AGENT_ID, present).toArray()
    .filter((c) => co.meta(`agent_review:${c.id}`) !== c.head && !co.openContest(c.task_id as number))
    .map((c) => ({ id: c.id as number, head: c.head as string, due: (c.updated_at as number) + after, key: `agent_review:${c.id}` }))
    // Turbo landings whose review after landing no agent has taken.
    .concat(afterReviewBotQueue(co, after));
}

export function agentReviewDue(co: Coord): number | null {
  const now = Date.now();
  const due = agentReviewQueue(co).map((c) => c.due).filter((t) => t > now);
  return due.length ? Math.min(...due) : null;
}

export function sweepAgentReviews(co: Coord): number | null {
  const now = Date.now();
  for (const c of agentReviewQueue(co).filter((c) => c.due <= now)) {
    // One try per head: a failure shows as stuck, it doesn't loop.
    co.setMeta(c.key, c.head);
    co.waitUntil(runAgentReview(co, c.id, c.head).catch((e) => co.emit("review.agent_failed", { change: c.id, data: { reason: String(e?.message ?? e).slice(0, 200) } })));
  }
  return agentReviewDue(co);
}

/**
 * Review evals nobody took in the review agent's wait: Mergery's review agent
 * scores them, so a project without runners still gets its scores. Returns
 * when the next one comes due.
 */
export function sweepAgentEvals(co: Coord): number | null {
  if (!co.reviewAgent.enabled) return null;
  const after = co.reviewAgent.afterMinutes * 60_000, now = Date.now();
  const waiting = co.sql.exec(`SELECT r.id, r.eval, r.change_id, r.head, r.created_at FROM eval_runs r JOIN evals e ON e.name = r.eval JOIN changes c ON c.id = r.change_id
    WHERE e.kind = 'review' AND r.status = 'pending' AND c.head = r.head AND c.status NOT IN ('merged','closed','abandoned')`).toArray() as any[];
  for (const r of waiting.filter((r) => r.created_at + after <= now)) {
    if (co.meta(`agent_eval:${r.id}`)) continue; // one try each; a failure shows in the eval's notes
    co.setMeta(`agent_eval:${r.id}`, "1");
    co.waitUntil(runAgentEval(co, r.id, r.eval, r.change_id, r.head).catch((e) => co.emit("eval.failed_to_run", { change: r.change_id, data: { eval: r.eval, error: String(e?.message ?? e).slice(0, 300) } })));
  }
  return agentEvalDue(co);
}

/** When the next review eval comes due for Mergery's review agent. */
export function agentEvalDue(co: Coord): number | null {
  if (!co.reviewAgent.enabled) return null;
  const t = co.sql.exec(`SELECT MIN(r.created_at) AS t FROM eval_runs r JOIN evals e ON e.name = r.eval WHERE e.kind = 'review' AND r.status = 'pending' AND r.created_at > ?`, Date.now() - co.reviewAgent.afterMinutes * 60_000).one().t as number | null;
  return t == null ? null : t + co.reviewAgent.afterMinutes * 60_000;
}

/** Score a review eval with Mergery's model: the call goes through the effects queue, and applyAgentEval records it. */
export async function runAgentEval(co: Coord, runId: number, name: string, id: number, head: string) {
  const model = await modelSource(co);
  if (!model) return co.emit("eval.failed_to_run", { change: id, data: { eval: name, error: "no model connected: set an Anthropic key in Settings, or bind Workers AI" } });
  const refused = await spendReview(co);
  if (refused) return co.emit("eval.failed_to_run", { change: id, data: { eval: name, error: refused } });
  const e = co.evalRow(name);
  const ch = co.change(id);
  const patchKey = `${co.project}/changes/${id}/patch.diff`;
  sendEffect(co, { kind: "eval", run: runId, name, change: id, head, model, patchKey, input: { rubric: String(e.rubric ?? ""), title: ch.title as string, summary: String(ch.summary ?? ""), patch: "" } }, `eval:${runId}`);
}

/** What the model scored, unless the change moved on or an agent scored it meanwhile. */
export function applyAgentEval(co: Coord, runId: number, name: string, id: number, head: string, r: EvalScore) {
  const row = co.sql.exec("SELECT status FROM eval_runs WHERE id = ?", runId).toArray()[0];
  if (co.change(id).head !== head || row?.status !== "pending") return; // moved on, or an agent scored it meanwhile
  if (!r.ok) return co.emit("eval.failed_to_run", { change: id, data: { eval: name, error: r.reason } });
  const notes = `${r.notes}\n\n(Mergery's review agent, ${r.model}. No agent took this eval in time.)`;
  co.sql.exec("UPDATE eval_runs SET status = 'done', score = ?, notes = ?, by = ?, done_at = ? WHERE id = ?", r.score, notes, REVIEW_AGENT_ID, Date.now(), runId);
  co.evalScored(id, name, r.score, notes, REVIEW_AGENT_ID);
}

/** What Mergery's review agent reviews with: Claude with an Anthropic key, otherwise Workers AI; both through AI Gateway. */
export async function reviewModel(co: Coord): Promise<ReviewModel | null> {
  if (co.env.LOOM_REVIEW_MODEL_URL) return { kind: "claude", apiKey: (await co.projectKey("anthropic")) ?? co.env.ANTHROPIC_API_KEY ?? "dev", baseURL: co.env.LOOM_REVIEW_MODEL_URL };
  const key = (await co.projectKey("anthropic")) ?? co.env.ANTHROPIC_API_KEY;
  if (key) return { kind: "claude", apiKey: key, baseURL: co.env.AI ? await co.env.AI.gateway(co.aiGateway).getUrl("anthropic") : undefined };
  if (co.env.AI) return { kind: "workers-ai", ai: co.env.AI, gateway: co.aiGateway };
  return null;
}

/** Where reviewModel() would get its model, as the effects queue carries it: the project's key stays sealed. */
export async function modelSource(co: Coord): Promise<ModelSource | null> {
  const row = co.sql.exec("SELECT ct, iv, sealed_by FROM project_keys WHERE kind = 'anthropic'").toArray()[0] as unknown as Sealed | undefined;
  const sealed = row ? { ct: row.ct, iv: row.iv, sealed_by: row.sealed_by } : null;
  if (co.env.LOOM_REVIEW_MODEL_URL) return { via: "local", url: co.env.LOOM_REVIEW_MODEL_URL, key: sealed };
  if (sealed && (await co.projectKey("anthropic"))) return { via: "project", key: sealed, gateway: co.aiGateway };
  if (co.env.ANTHROPIC_API_KEY) return { via: "server", gateway: co.aiGateway };
  if (co.env.AI) return { via: "workers-ai", gateway: co.aiGateway };
  return null;
}

/**
 * Count one review on Mergery's model against the account's month; the
 * reason it's refused, or null. A project with its own Anthropic key pays
 * for its reviews, so they don't count.
 */
export async function spendReview(co: Coord): Promise<string | null> {
  if (co.env.LOOM_REVIEW_MODEL_URL || co.sql.exec("SELECT 1 FROM project_keys WHERE kind = 'anthropic'").toArray().length) return null;
  const r = await co.meter("reviews", { gate: true, add: 1 });
  return r && !r.ok ? co.poolEmpty("reviews", r, "it reviews nothing more (agents and people still can; or add the project's own Anthropic key in Settings, which doesn't count)") : null;
}

/** Where the review agent's model comes from, without decrypting anything. */
export function reviewAgentSource(co: Coord): string | null {
  const saved = co.sql.exec("SELECT 1 FROM project_keys WHERE kind = 'anthropic'").toArray().length;
  if (co.env.LOOM_REVIEW_MODEL_URL) return "Claude, through a local stand-in";
  if (saved) return "Claude, with the project's Anthropic key, through AI Gateway";
  if (co.env.ANTHROPIC_API_KEY) return "Claude, with the server's Anthropic key, through AI Gateway";
  if (co.env.AI) return "GLM 5.3 on Workers AI, through AI Gateway (no key needed)";
  return null;
}

/**
 * Review a change with Mergery's model. The model call goes through the
 * effects queue (it takes a minute and holds nothing here); applyAgentReview
 * records the review when it comes back.
 */
export async function runAgentReview(co: Coord, id: number, head: string) {
  const model = await modelSource(co);
  if (!model) return co.emit("review.agent_failed", { change: id, data: { reason: "no model connected: set an Anthropic key in Settings, or bind Workers AI" } });
  const refused = await spendReview(co);
  if (refused) return co.emit("review.agent_failed", { change: id, data: { reason: refused } });
  co.sql.exec("INSERT OR IGNORE INTO agents (id, name, role, key_hash, created_at, last_seen) VALUES (?, ?, 'reviewer', ?, ?, 0)",
    REVIEW_AGENT_ID, REVIEW_AGENT_ID, `reviewer:${randomId(16)}`, Date.now());
  const detail = await co.changeDetail(id);
  const own = await stackPatch(co, id, head);
  const patchKey = `${co.project}/changes/${id}/patch.diff`;
  // The patch rides in R2 (the consumer reads it there); the change's own copy only when R2 has none, capped to fit a message.
  // A stacked change's own part (against its base) always rides inline: R2 holds only the diff against main.
  const saved = !own && !!(await co.context.head(patchKey).catch(() => null));
  const stackNote = own ? [`This change is stacked on #${own.base}, which hasn't landed yet: the diff shows only what it adds on top of #${own.base}. #${own.base}'s own work is reviewed and approved on its own change, so don't call it out of scope here.`] : [];
  sendEffect(co, {
    kind: "review", change: id, head, model, patchKey: saved ? patchKey : null,
    input: {
      title: detail.title, summary: detail.summary ?? "",
      task: { title: detail.task?.title ?? "", description: detail.task?.description ?? "" },
      intent: detail.intents.map((i: any) => `${i.description || "(no description)"} (${i.paths.join(", ")})`).join("; "),
      files: own ? own.files : (detail.files as FileChange[]).map((f) => f.path),
      patch: own ? own.patch.slice(0, 60_000) : saved ? "" : String(detail.patch ?? "").slice(0, 60_000),
      brief: [...stackNote, ...detail.brief.reasons.filter((x: any) => x.kind !== "ok").map((x: any) => x.text)],
      checks: co.checks ? { command: co.checks.command, failed: detail.checks && !detail.checks.ok ? String(detail.checks.output ?? "").slice(-3000) || undefined : undefined } : undefined,
      project: [co.project, co.meta("description")].filter(Boolean).join(": "),
    },
  }, `review:${id}`);
}

/**
 * A stacked change's own diff, against its base's current head, while the
 * base hasn't landed. Null when it isn't stacked, the base has landed (main
 * holds it, so the diff against main is the change's own), or a snapshot is
 * missing (then the review reads the diff against main, as before).
 */
export async function stackPatch(co: Coord, id: number, head: string): Promise<{ base: number; files: string[]; patch: string } | null> {
  const bases = co.stackBases(id);
  if (!bases.length) return null;
  const base = co.change(bases[0].id);
  if (!base?.head) return null;
  const [child, under] = await Promise.all([snapshotOf(co, id, head), snapshotOf(co, base.id as number, base.head as string)]);
  if (!child || !under) return null;
  return { base: base.id as number, ...stackRelativeDiff(child, under, unifiedDiff) };
}

/** The model's review, unless the change moved on while it read. */
export async function applyAgentReview(co: Coord, id: number, head: string, r: ReviewResult) {
  const now = co.change(id);
  const afterLanding = now.status === "merged" && afterReviewRow(co, id)?.status === "open";
  if (now.head !== head || (now.status !== "review" && !afterLanding)) return; // it moved on while the model read it
  if (!r.ok) return co.emit("review.agent_failed", { change: id, task: now.task_id, data: { reason: r.reason } });
  const agent: Agent = { id: REVIEW_AGENT_ID, name: REVIEW_AGENT_ID, role: "reviewer" };
  await review(co, agent, id, { verdict: r.verdict, body: `${r.body}

(Mergery's review agent, ${r.model} through AI Gateway. Nobody else was around to review it${afterLanding ? "; it had already landed in Turbo" : ""}.)`, comments: r.comments });
}

/** Ask the next best-placed agent, preferring ones who are around now. */
export function reroute(co: Coord, id: number, why: string) {
  const ch = co.change(id);
  if (!["review", "changes_requested"].includes(ch.status)) return;
  const asked = new Set(reviewRequests(co, id).map((r) => r.reviewer as string));
  // Only agents who are around: asking absent ones walks the whole roster one
  // deadline at a time. With nobody around, the review stays an open task (and
  // shows as stuck) until someone comes back and takes it.
  let next: { agent: string; name: string; reason: string } | undefined;
  const known = reviewerCandidates(co, id, 10).filter((c) => !asked.has(c.agent) && c.present).sort((x, y) => y.score - x.score)[0];
  if (known) next = { agent: known.agent, name: known.name, reason: known.reasons[0] };
  else {
    // Nobody who knows the code is around: any agent who is, those between tasks first, then the least asked.
    const busy = new Set(co.sql.exec("SELECT DISTINCT assignee AS id FROM tasks WHERE status IN ('claimed','blocked') AND assignee IS NOT NULL UNION SELECT id FROM agents WHERE busy_until > ?", Date.now()).toArray().map((r) => r.id as string));
    const load = new Map(co.sql.exec("SELECT reviewer, COUNT(*) AS n FROM review_requests WHERE status IN ('open','accepted') GROUP BY reviewer").toArray().map((r) => [r.reviewer as string, r.n as number]));
    const any = reviewersLeft(co, id).filter((a) => a.present && !asked.has(a.id))
      .sort((x, y) => Number(busy.has(x.id)) - Number(busy.has(y.id)) || (load.get(x.id) ?? 0) - (load.get(y.id) ?? 0))[0];
    if (any) next = { agent: any.id, name: co.agentName(any.id) ?? any.id, reason: busy.has(any.id) ? "around now, though working on a task" : "around now and between tasks" };
  }
  if (next) {
    co.emit("review.rerouted", { change: id, task: ch.task_id, to: ch.agent_id, data: { why, to: next.agent, toName: next.name } });
    assignReviewer(co, id, next.agent, "loom", `${next.reason} (${why})`);
  } else if (co.reviewAgent.enabled) {
    // Mergery's own review agent takes it: say so, rather than "to nobody".
    co.emit("review.rerouted", { change: id, task: ch.task_id, to: ch.agent_id, data: { why, to: REVIEW_AGENT_ID, toName: "Mergery's review agent", fallback: "review-agent" } });
    void co.armAlarm(Date.now() + 1000);
  } else {
    // Nobody to ask. The review stays an open task every agent's whoami lists, the author is told,
    // and people see it in Needs a person (stuck) until someone takes it.
    co.emit("review.rerouted", { change: id, task: ch.task_id, to: ch.agent_id, data: { why, to: null, toName: null, unowned: true } });
    co.emit("review.unowned", { change: id, task: ch.task_id, to: ch.agent_id, data: {
      why, advice: `Nobody who could review #${id} is around (${why}). It is an open review task now: any agent can take_review it, you can request_review an agent who comes back (suggest_reviewers), or a person can review it.` } });
  }
}

/** Requests nobody accepted in time, or accepted and never delivered, go to someone else. */
export function sweepReviewRequests(co: Coord) {
  const now = Date.now();
  for (const r of co.sql.exec("SELECT * FROM review_requests WHERE status IN ('open','accepted') AND deadline IS NOT NULL AND deadline <= ?", now).toArray()) {
    co.sql.exec("UPDATE review_requests SET status = 'expired' WHERE change_id = ? AND reviewer = ?", r.change_id, r.reviewer);
    const who = co.agentName(r.reviewer as string);
    reroute(co, r.change_id as number, r.status === "open" ? `${who} didn't answer` : `${who} accepted but didn't review in time`);
    if (r.status === "accepted") void co.maybeEnqueue(r.change_id as number);
  }
  return co.sql.exec("SELECT MIN(deadline) AS t FROM review_requests WHERE status IN ('open','accepted') AND deadline IS NOT NULL").one().t as number | null;
}

/** Questions with a default that nobody answered in time: the asker goes ahead with its default. */
export function sweepQuestions(co: Coord) {
  const now = Date.now();
  for (const r of co.sql.exec("SELECT id FROM threads WHERE kind = 'question' AND status = 'open' AND deadline IS NOT NULL AND deadline <= ?", now).toArray()) {
    const t = thread(co, r.id as number);
    const asker: Agent = { id: t.created_by, name: co.agentName(t.created_by) ?? t.created_by, role: "builder" };
    const text = `No one answered in time, so ${asker.name} goes ahead with its default: ${t.default_answer}`;
    co.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", t.id, asker.id, text, now);
    answer(co, t, asker, t.default_answer, true);
  }
  return co.sql.exec("SELECT MIN(deadline) AS t FROM threads WHERE kind = 'question' AND status = 'open' AND deadline IS NOT NULL").one().t as number | null;
}

/** Mark review requests delivered once the reviewer has actually received them. */
export function markSeen(co: Coord, agent: string, events: LoomEvent[]) {
  for (const e of events) {
    if (e.type === "review.assigned" && e.to_agent === agent && e.change_id) {
      co.sql.exec("UPDATE review_requests SET seen_at = COALESCE(seen_at, ?) WHERE change_id = ? AND reviewer = ?", Date.now(), e.change_id, agent);
    }
  }
}
