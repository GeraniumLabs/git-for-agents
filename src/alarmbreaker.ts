/**
 * The project alarm re-arms for its earliest deadline, at least 100 ms ahead. A sweep whose
 * deadline stays in the past after a failure therefore runs about ten times a second until
 * someone notices (Oct 14: PR #31; Dec 20-23: a workspace delete that kept failing, change
 * #94, ~550k alarms a day). The breaker spots that shape, quick alarms in a row that each
 * find a deadline already due, and backs off exponentially, naming the deadline so the log
 * says which sweep is stuck. Merge passes that run long and re-arm at once are not quick,
 * so they never count.
 */

/** Overdue quick alarms in a row before the breaker backs off. */
export const BREAKER_AFTER = 20;
/** An alarm that took less wall time than this counts as quick. */
export const QUICK_ALARM_MS = 1_000;
/** The longest the breaker waits between alarms. */
export const BREAKER_MAX_MS = 10 * 60_000;

export interface Breaker { streak: number; tripped: string | null }

export const newBreaker = (): Breaker => ({ streak: 0, tripped: null });

/**
 * When to run the next alarm, given every deadline by name (null or Infinity for none).
 * Returns null when nothing is due, and `trip` the first time a streak crosses the limit,
 * for the caller to log once.
 */
export function nextAlarm(b: Breaker, deadlines: Record<string, number | null | undefined>, started: number, now = Date.now()): { at: number | null; trip?: string } {
  let next = Infinity, source = "";
  for (const [name, t] of Object.entries(deadlines)) if (t != null && t < next) { next = t; source = name; }
  if (next === Infinity) { b.streak = 0; b.tripped = null; return { at: null }; }
  const overdue = next <= now + 100;
  if (!overdue || now - started >= QUICK_ALARM_MS) {
    b.streak = 0; b.tripped = null;
    return { at: Math.max(next, now + 100) };
  }
  b.streak++;
  if (b.streak <= BREAKER_AFTER) return { at: now + 100 };
  const wait = Math.min(BREAKER_MAX_MS, 1_000 * 2 ** Math.min(b.streak - BREAKER_AFTER - 1, 20));
  const trip = b.tripped === source ? undefined : source;
  b.tripped = source;
  return { at: now + wait, trip };
}
