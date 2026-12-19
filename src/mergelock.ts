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
