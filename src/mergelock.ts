/**
 * A Durable Object alarm is stopped after 15 minutes of wall time, and the merge queue runs in the
 * alarm. Checks in a merge pass must finish inside this, with time left to push main and record it.
 */
export const MERGE_PASS_MS = 13 * 60_000;

/** A merge pass older than this (past the 15-minute DO alarm limit) is assumed dead even if this isolate survived. */
export const MERGE_LOCK_MS = MERGE_PASS_MS + 2 * 60_000;

/** True when an in-memory merge lock is still fresh enough to belong to a live merge pass. */
export function isMergeLockActive(mergingSince: number | null, now = Date.now()): boolean {
  return mergingSince !== null && now - mergingSince < MERGE_LOCK_MS;
}

/**
 * Failed merge attempts before the queue stops retrying a change quickly and
 * flags it to people. Failures that reach the retry path are the queue's own
 * (cut-offs, Artifacts errors, a runner that broke), never the change's:
 * failing checks and conflicts route back to the author on their own. So the
 * change keeps its approval and stays queued; before, the fifth failure
 * marked approved changes "changes requested" (Dec 21-22 2026: #56 #58 #60
 * #63 #73, each fine on the next try).
 */
export const MERGE_ATTEMPTS = 5;

/** How often a change that failed MERGE_ATTEMPTS times is tried again: slow enough not to burn check minutes, soon enough to land once the trouble passes. */
export const MERGE_SLOW_RETRY_MS = 30 * 60_000;

/** How long to wait before the next try after `attempts` failures: 5 s, 10 s, 20 s, … up to 5 minutes, then every MERGE_SLOW_RETRY_MS. */
export function mergeRetryDelay(attempts: number): number {
  return attempts >= MERGE_ATTEMPTS ? MERGE_SLOW_RETRY_MS : Math.min(5000 * 2 ** (attempts - 1), 300_000);
}
