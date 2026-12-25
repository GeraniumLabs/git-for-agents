// Review modes: one setting that says how much review a change needs before
// it lands, as a preset over the approval settings a project already has.
//
//   cautious  a person approves every change, and it needs at least 2 approvals
//   auto      the project's own settings as they are (protected paths need a
//             person, requiredApprovals from agents and the review bot)
//   turbo     outside protected paths and rule files nothing waits for an
//             approval; the checks still run and blocking threads still block.
//             Always has an end time, then the mode falls back to auto.
//
// In every mode, protected paths and rule files need a person. A team may set
// its own mode for its changes. ("Review mode", because approvalMode already
// means weighted vs counted approvals.)

export const REVIEW_MODES = ["cautious", "auto", "turbo"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

export interface ModeSetting { mode: ReviewMode; until: number | null; by: string | null; at: number }

/** Turbo lasts this long when no end time is given, and never longer than TURBO_MAX_MS. */
export const TURBO_DEFAULT_MS = 4 * 60 * 60_000;
export const TURBO_MAX_MS = 24 * 60 * 60_000;
/** Cautious needs at least this many approvals. */
export const CAUTIOUS_MIN_APPROVALS = 2;

/**
 * Read a mode from a request body: a mode name, or {mode, until | minutes}.
 * until is a time (ms, or an ISO string); minutes counts from now. Turbo gets
 * an end time even when none is given; other modes have none.
 */
export function parseModeSetting(input: unknown, by: string | null, now = Date.now()): ModeSetting {
  const o = typeof input === "string" ? { mode: input } : input && typeof input === "object" ? input as Record<string, unknown> : null;
  const mode = typeof o?.mode === "string" ? o.mode.trim().toLowerCase() : "";
  if (!(REVIEW_MODES as readonly string[]).includes(mode)) throw new Error("reviewMode is cautious, auto or turbo");
  if (mode !== "turbo") return { mode: mode as ReviewMode, until: null, by, at: now };
  let until: number | null = null;
  if (o?.minutes !== undefined && o.minutes !== null) {
    const m = Number(o.minutes);
    if (!Number.isFinite(m) || m <= 0) throw new Error("reviewMode.minutes is a number of minutes above 0");
    until = now + m * 60_000;
  } else if (o?.until !== undefined && o.until !== null) {
    until = typeof o.until === "number" ? o.until : Date.parse(String(o.until));
    if (!Number.isFinite(until)) throw new Error("reviewMode.until is a time, like 2026-12-24T18:00:00Z");
  }
  until ??= now + TURBO_DEFAULT_MS;
  if (until <= now) throw new Error("reviewMode.until has to be in the future");
  if (until > now + TURBO_MAX_MS) throw new Error("Turbo lasts at most 24 hours; pick an earlier end time");
  return { mode: "turbo", until: Math.round(until), by, at: now };
}

/** A stored setting as it stands now: a Turbo whose end time has passed is auto again. */
export function effectiveMode(stored: ModeSetting | null | undefined, now = Date.now()): ModeSetting & { expired: boolean } {
  if (!stored) return { mode: "auto", until: null, by: null, at: 0, expired: false };
  if (stored.mode === "turbo" && stored.until !== null && stored.until <= now) return { mode: "auto", until: null, by: stored.by, at: stored.until, expired: true };
  return { ...stored, expired: false };
}

/** Parse what meta holds (JSON), tolerating nothing or garbage. */
export function readModeSetting(raw: string | null | undefined): ModeSetting | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (v && (REVIEW_MODES as readonly string[]).includes(v.mode)) return { mode: v.mode, until: typeof v.until === "number" ? v.until : null, by: v.by ?? null, at: Number(v.at) || 0 };
  } catch { /* fall through */ }
  return null;
}

/** How many approvals a change needs in a mode, given the project's setting and whether its files skip review. */
export function approvalsNeeded(mode: ReviewMode, required: number, skipsReview: boolean): number {
  if (mode === "cautious") return Math.max(required, CAUTIOUS_MIN_APPROVALS);
  if (mode === "turbo" || skipsReview) return 0;
  return required;
}

/** One line for people and agents: what the mode means right now. */
export function describeMode(m: { mode: ReviewMode; until: number | null }, source: "project" | "team" = "project"): string {
  const whose = source === "team" ? "This team's review mode" : "Review mode";
  if (m.mode === "cautious") return `${whose} is Cautious: a person approves every change, and it needs at least ${CAUTIOUS_MIN_APPROVALS} approvals.`;
  if (m.mode === "turbo") return `${whose} is Turbo${m.until ? ` until ${new Date(m.until).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}: changes outside protected paths land when their checks pass, with no approval needed first.`;
  return `${whose} is Auto: protected paths need a person, everything else needs the project's usual approvals.`;
}

// ── Turbo: review after landing ──────────────────────────────────────────────
// A change Turbo let land with less review than Auto would have asked for gets
// its review after landing: the review bot and agents who know the code are
// asked, an approval clears it, and an objection opens a revert that waits for
// a person (unless a person already approved the change).

/** An after-landing review nobody has given after this long shows under Stuck. */
export const AFTER_REVIEW_STUCK_MS = 60 * 60_000;

/** Where an after-landing review stands. */
export type AfterReviewStatus = "open" | "approved" | "reverting" | "objected" | "revert_failed";

/**
 * Whether a landing skipped review because of Turbo: Turbo was on, Auto would
 * have asked for approvals, and the change landed with less approval weight
 * than that and no person's approval.
 */
export function skippedReview(o: { mode: ReviewMode; required: number; skipsReview: boolean; weight: number; humanApproved: boolean }): boolean {
  if (o.mode !== "turbo" || o.humanApproved) return false;
  const auto = approvalsNeeded("auto", o.required, o.skipsReview);
  return auto > 0 && o.weight < auto;
}

/**
 * What a verdict does to an open after-landing review: an approval clears it,
 * a request for changes opens a revert (or, when a person already approved the
 * change, is recorded as an objection for people to weigh), and a comment
 * leaves it open.
 */
export function afterReviewOutcome(verdict: string, personApproved: boolean): AfterReviewStatus | null {
  if (verdict === "approve") return "approved";
  if (verdict === "request_changes") return personApproved ? "objected" : "reverting";
  return null;
}

/** Whether an open after-landing review has waited long enough to count as Stuck. */
export function afterReviewStuck(r: { status: string; openedAt: number }, now = Date.now()): boolean {
  return r.status === "open" && now - r.openedAt >= AFTER_REVIEW_STUCK_MS;
}

/** One line for the change page: how its review after landing went. */
export function describeAfterReview(r: { status: AfterReviewStatus; reviewerName?: string | null; revert?: number | null; error?: string | null }): string {
  const by = r.reviewerName ? ` by ${r.reviewerName}` : "";
  if (r.status === "approved") return `Landed in Turbo, reviewed after: approved${by}.`;
  if (r.status === "reverting") return `Landed in Turbo, reviewed after: changes requested${by}, so Mergery opened ${r.revert ? `revert #${r.revert}` : "a revert"}, which waits for a person.`;
  if (r.status === "objected") return `Landed in Turbo, reviewed after: changes requested${by}. A person had already approved it, so nothing was reverted.`;
  if (r.status === "revert_failed") return `Landed in Turbo, reviewed after: changes requested${by}, but the revert couldn't be opened${r.error ? ` (${r.error})` : ""}. A person decides what to do.`;
  return "Landed in Turbo with no review first; its review after landing is still open.";
}
