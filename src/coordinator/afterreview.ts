// Turbo: review after landing. A change Turbo let land with less review than
// Auto would have asked for gets its review afterwards: agents who know the
// code (and the review bot, if nobody takes it) are asked, an approval clears
// it, and a request for changes opens a revert that waits for a person, unless
// a person already approved the change. Unreviewed landings older than an hour
// show under Stuck. Rules in ../reviewmode.ts; called from merge.ts (opening),
// reviews.ts (verdicts, the bot) and the coordinator (Stuck, the change page,
// the weekly report).

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { HttpError, REVIEW_AGENT_ID } from "./shared";
import { type AfterReviewStatus, AFTER_REVIEW_STUCK_MS, afterReviewOutcome, describeAfterReview, skippedReview } from "../reviewmode";
import { PRESENT_MS } from "../memory";
import { assignReviewer, learn, reviewerCandidates } from "./reviews";
import { revertChange } from "./checks";

/** How many agents are asked to review a Turbo landing. */
const AFTER_REVIEWERS = 2;

export type AfterReview = {
  change: number; status: AfterReviewStatus; openedAt: number; closedAt: number | null;
  reviewer: string | null; reviewerName: string | null; verdict: string | null; body: string | null;
  revert: number | null; error: string | null; stuck: boolean; note: string;
};

export function afterReviewRow(co: Coord, id: number): AfterReview | null {
  const r = co.sql.exec("SELECT * FROM after_reviews WHERE change_id = ?", id).toArray()[0];
  if (!r) return null;
  const status = r.status as AfterReviewStatus;
  const reviewerName = r.reviewer ? co.agentName(r.reviewer as string) ?? (r.reviewer as string) : null;
  const revert = (r.revert_change as number | null) ?? null, error = (r.error as string | null) ?? null;
  return {
    change: id, status, openedAt: r.opened_at as number, closedAt: (r.closed_at as number | null) ?? null,
    reviewer: (r.reviewer as string | null) ?? null, reviewerName, verdict: (r.verdict as string | null) ?? null, body: (r.body as string | null) ?? null,
    revert, error, stuck: status === "open" && Date.now() - (r.opened_at as number) >= AFTER_REVIEW_STUCK_MS,
    note: describeAfterReview({ status, reviewerName, revert, error }),
  };
}

/** Whether a person approved this change (at any version). */
function personApproved(co: Coord, id: number): boolean {
  return co.sql.exec(`SELECT 1 FROM reviews r LEFT JOIN agents a ON a.id = r.reviewer
      WHERE r.change_id = ? AND r.verdict = 'approve' AND COALESCE(r.vote, 0) = 0 AND (a.role = 'human' OR r.reviewer = 'admin') LIMIT 1`, id).toArray().length > 0;
}

/**
 * After a change lands: if Turbo let it through without the review Auto would
 * have asked for, open its review after landing and ask reviewers. Safe to run
 * twice (a merge step can be retried): an existing record is left alone.
 */
export function openAfterReview(co: Coord, id: number): AfterReview | null {
  const ch = co.change(id);
  if (ch.status !== "merged" || co.sql.exec("SELECT 1 FROM after_reviews WHERE change_id = ?", id).toArray().length) return null;
  const a = co.approval(id);
  const mode = co.reviewModeFor(ch.team as number | null).mode;
  if (!skippedReview({ mode, required: co.requiredApprovals, skipsReview: co.skipsReview(ch.files), weight: a.weight, humanApproved: a.approvers.some((x) => x.human) })) return null;
  const now = Date.now();
  co.sql.exec("INSERT OR IGNORE INTO after_reviews (change_id, status, opened_at) VALUES (?, 'open', ?)", id, now);
  // Agents who know the code, around now first. reviewerCandidates leaves out the author, people and the bot.
  const picked = reviewerCandidates(co, id, 6).sort((x, y) => Number(y.present) - Number(x.present) || y.score - x.score).slice(0, AFTER_REVIEWERS);
  const note = `#${id} already landed in Turbo with no review first. Review it after landing: approve to clear it, or request_changes to open a revert (a person decides whether it lands).`;
  for (const p of picked) assignReviewer(co, id, p.agent, "loom", `${p.reasons[0] ?? "can review it"} (landed in Turbo, reviewed after)`, note);
  co.emit("review.requested", { change: id, task: ch.task_id, to: ch.agent_id, data: { reviewers: picked.map((p) => p.agent), afterLanding: true, note } });
  // Mergery's review agent takes it if no agent answers in its usual wait.
  if (co.reviewAgent.enabled) void co.armAlarm(now + co.reviewAgent.afterMinutes * 60_000 + 1000);
  return afterReviewRow(co, id);
}

/**
 * A verdict on a landed change whose review after landing is open. Recorded
 * like any review; an approval clears it, a request for changes opens a revert
 * (a person's request queues it; anyone else's waits for a person), unless a
 * person already approved the change, and a comment leaves it open.
 */
export async function afterReviewVerdict(co: Coord, actor: Agent, id: number, body: { verdict: "approve" | "request_changes" | "comment"; body?: string; mode?: "code" | "intent" | null; comments?: { path?: string; line?: number; body: string }[] }) {
  const ch = co.change(id);
  const open = afterReviewRow(co, id);
  if (!open || open.status !== "open") throw new HttpError(409, `change ${id} is merged, so a review can't change it; if something in it needs fixing, create_task for the fix`);
  // Line comments can't open threads on a landed change: they go into the review's text.
  const lines = (body.comments ?? []).filter((x) => x?.body).map((x) => `${x.path ?? ""}${x.line ? `:${x.line}` : ""} ${x.body}`.trim());
  const text = [body.body ?? "", ...lines].filter(Boolean).join("\n");
  const now = Date.now();
  co.sql.exec("INSERT INTO reviews (change_id, reviewer, verdict, body, comments, head, created_at, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    id, actor.id, body.verdict, text, JSON.stringify(body.comments ?? []), ch.head, now, body.mode ?? null);
  co.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND reviewer = ? AND status IN ('open','accepted')", now, id, actor.id);
  if (body.verdict !== "comment") learn(co, actor.id, "reviewed", ch.files, ch.symbols ?? {});
  const person = actor.role === "human" || actor.id === "admin";
  const outcome = afterReviewOutcome(body.verdict, personApproved(co, id));
  co.emit("review.submitted", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { verdict: body.verdict, mode: body.mode ?? null, body: text, comments: [], threads: [], afterLanding: true } });
  if (!outcome) return { status: "open" as const, afterReview: afterReviewRow(co, id), next: "Your comment is recorded; the review after landing stays open until someone approves or asks for changes." };
  co.sql.exec("UPDATE after_reviews SET status = ?, reviewer = ?, verdict = ?, body = ?, closed_at = ? WHERE change_id = ?", outcome, actor.id, body.verdict, text.slice(0, 2000), now, id);
  // Nobody else needs to look once it is settled.
  co.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND status IN ('open','accepted')", now, id);
  if (outcome === "reverting") {
    const reason = `${actor.name} asked for changes after it landed in Turbo${text ? `: ${text.slice(0, 500)}` : "."}`;
    try {
      // A person's objection is a person asking for the revert: it queues. Anyone else's waits for a person.
      const mergery = { id: "admin", name: "Mergery", role: "human", owner: true } as unknown as Agent;
      const r = person ? await revertChange(co, actor, id, { reason }) : await revertChange(co, mergery, id, { reason }, true, `${reason} Mergery opened this revert; a person decides whether it lands`);
      co.sql.exec("UPDATE after_reviews SET revert_change = ? WHERE change_id = ?", (r as any).id, id);
    } catch (e: any) {
      const error = String(e?.message ?? e).slice(0, 500);
      co.sql.exec("UPDATE after_reviews SET status = 'revert_failed', error = ? WHERE change_id = ?", error, id);
      co.emit("approval.needs_human", { change: id, task: ch.task_id, data: { paths: [], afterLanding: true, reason: `${reason} The revert couldn't be opened (${error}); a person decides what to do` } });
    }
  } else if (outcome === "objected") {
    co.emit("approval.needs_human", { change: id, task: ch.task_id, data: { paths: [], afterLanding: true, objection: true, reason: `${actor.name} asked for changes after it landed in Turbo; a person had approved it, so nothing was reverted` } });
  }
  const after = afterReviewRow(co, id)!;
  co.emit("review.after_landing", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { status: after.status, verdict: body.verdict, revert: after.revert, error: after.error } });
  return { status: "merged" as const, afterReview: after, next: after.note };
}

/** Open reviews after landing the review bot may take: no agent around has an open request for it. */
export function afterReviewBotQueue(co: Coord, afterMs: number): { id: number; head: string; task_id: number; due: number; key: string }[] {
  const present = Date.now() - PRESENT_MS;
  return co.sql.exec(`SELECT c.id, c.head, c.task_id, ar.opened_at FROM after_reviews ar JOIN changes c ON c.id = ar.change_id
      WHERE ar.status = 'open' AND c.status = 'merged' AND c.agent_id != ?
      AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.change_id = c.id AND v.reviewer = ? AND v.created_at >= ar.opened_at)
      AND NOT EXISTS (SELECT 1 FROM review_requests r JOIN agents a ON a.id = r.reviewer
                      WHERE r.change_id = c.id AND r.status IN ('open','accepted') AND a.role != 'human' AND a.last_seen > ?)`, REVIEW_AGENT_ID, REVIEW_AGENT_ID, present).toArray()
    .map((c) => ({ id: c.id as number, head: c.head as string, task_id: c.task_id as number, due: (c.opened_at as number) + afterMs, key: `agent_review_after:${c.id}` }))
    .filter((c) => co.meta(c.key) !== c.head);
}

/** Turbo landings nobody has reviewed an hour on: Stuck. */
export function afterReviewStuckRows(co: Coord, now = Date.now()) {
  return co.sql.exec(`SELECT ar.change_id, ar.opened_at, c.title, c.agent_id FROM after_reviews ar JOIN changes c ON c.id = ar.change_id
      WHERE ar.status = 'open' AND ar.opened_at <= ? ORDER BY ar.opened_at LIMIT 50`, now - AFTER_REVIEW_STUCK_MS).toArray()
    .map((r) => ({ change: r.change_id as number, since: r.opened_at as number, title: r.title as string, agent: r.agent_id as string }));
}

/** Turbo landings since a time, for the weekly report. */
export function afterReviewCounts(co: Coord, from: number) {
  const rows = co.sql.exec("SELECT status, opened_at FROM after_reviews WHERE opened_at >= ?", from).toArray();
  const now = Date.now();
  const n = (s: string) => rows.filter((r) => r.status === s).length;
  return {
    landed: rows.length, approved: n("approved"), reverted: n("reverting"), objected: n("objected") + n("revert_failed"),
    open: n("open"), stuck: rows.filter((r) => r.status === "open" && now - (r.opened_at as number) >= AFTER_REVIEW_STUCK_MS).length,
  };
}
