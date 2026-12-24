// Small helpers ProjectCoordinator and its modules (src/coordinator/*.ts) share.
// Kept free of runtime imports from ../coordinator so there is no import cycle.

import type { AgentLimits } from "../coordinator";
import { normalizePattern } from "../paths";

/**
 * When an agent was last known to be alive: its last call, or now while it is
 * inside a busy window it declared (a long build makes no calls). Once the
 * window ends, the quiet clock starts from its end.
 */
export const aliveAt = (lastSeen: unknown, busyUntil: unknown, now = Date.now()) => Math.max((lastSeen as number) ?? 0, Math.min((busyUntil as number) ?? 0, now));

/** How long an unacknowledged directive keeps nagging the agents it went to. */
export const DIRECTIVE_TTL = 7 * 24 * 3600_000;

/**
 * Task priority: which open task to take first. It orders the board and the
 * work list, and nothing else: it never puts a task in front of a person.
 * Agents may file or raise a task to high; only people set urgent.
 */
export const PRIORITIES = ["urgent", "high", "normal"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** SQL rank for ORDER BY: urgent first, then high, then normal. */
export const PRIORITY_RANK = (col = "priority") => `CASE ${col} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END`;
export const since = (ms: number) => (ms < 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : ms < 86400_000 ? `${Math.round(ms / 3600_000)}h` : `${Math.round(ms / 86400_000)}d`);

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const json = (data: unknown, status = 200) => Response.json(data, { status });

/** Where agents find their own session log, said wherever Mergery asks for one. */
export const TRACE_LOG_PLACES = "Claude Code: the newest .jsonl in ~/.claude/projects/<your working directory with / as ->/ (ls -t ~/.claude/projects/*/*.jsonl | head -1). Codex: the newest file under ~/.codex/sessions/. OpenCode: opencode export <session id> > session.json.";

/** A session trace that hasn't been replaced by a later version or removed. */
export const LIVE_TRACE = "superseded_by IS NULL AND removed_at IS NULL";

export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomId(bytes = 12): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** The agent the deputy (the humans' delegate) acts as. */
export const DELEGATE_ID = "delegate";
/** Mergery's own review agent, which reviews a change nobody else is around to (src/reviewer.ts). */
export const REVIEW_AGENT_ID = "loom-reviewer";

/** An agent's limits from a request body; 400 on anything else. */
export function parseLimits(x: any): AgentLimits {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new HttpError(400, "limits is an object: {paths?, changesPerDay?, checkMinutesPerDay?}; null clears it");
  const out: AgentLimits = {};
  if (x.paths !== undefined && x.paths !== null) {
    if (!Array.isArray(x.paths) || x.paths.some((p: unknown) => typeof p !== "string")) throw new HttpError(400, "limits.paths is a list of path patterns");
    const paths = x.paths.map((p: string) => normalizePattern(p)).filter(Boolean);
    if (paths.length > 50) throw new HttpError(400, "limits.paths takes at most 50 patterns");
    if (paths.length) out.paths = paths;
  }
  for (const k of ["changesPerDay", "checkMinutesPerDay"] as const) {
    if (x[k] === undefined || x[k] === null) continue;
    const n = Number(x[k]);
    if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new HttpError(400, `limits.${k} is a number from 0 to 100000`);
    out[k] = k === "changesPerDay" ? Math.floor(n) : n;
  }
  const unknown = Object.keys(x).filter((k) => !["paths", "changesPerDay", "checkMinutesPerDay"].includes(k));
  if (unknown.length) throw new HttpError(400, `unknown limit ${unknown.join(", ")}; use paths, changesPerDay, checkMinutesPerDay`);
  return out;
}

/** How long the git tokens handed out with a claim last, in seconds. */
export const TOKEN_TTL = 6 * 3600;

/** {path: why} from either {path: why} or [{path, why}]; reasons cut to 300 characters. */
export function explanationsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (p: unknown, why: unknown) => { if (typeof p === "string" && p.trim() && typeof why === "string" && why.trim()) out[p.trim()] = why.trim().slice(0, 300); };
  if (Array.isArray(v)) for (const x of v) add(x?.path, x?.why ?? x?.reason);
  else if (v && typeof v === "object") for (const [p, why] of Object.entries(v)) add(p, why);
  if (Object.keys(out).length > 200) throw new HttpError(400, "explain at most 200 files");
  return out;
}

/** Event types that are noise in a feed: kept to the newest few. */
export const CHATTER = new Set(["collision.forecast", "memory.recalled", "consult.requested", "task.assigned"]);

/** The project's check minutes for the day are used up; the merge queue waits until `until`. */
export class CheckBudgetError extends Error {
  constructor(readonly minutes: number, readonly until: number, message?: string) {
    super(message ?? `This project used its ${minutes} minutes of checks for today. The merge queue waits until ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC, or its owner's plan can be raised.`);
  }
}

export const MERGE_IDENTITY = { name: "Mergery merge queue", email: "merge-queue@mergery.dev" };

/** A merge still "merging" this long after it started was cut off (the object restarted mid-merge): check main and finish it. */
export const MERGE_STALL_MS = 5 * 60_000;
