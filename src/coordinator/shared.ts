// Small helpers ProjectCoordinator and its modules (src/coordinator/*.ts) share.
// Kept free of imports from ../coordinator so there is no runtime import cycle.

/**
 * When an agent was last known to be alive: its last call, or now while it is
 * inside a busy window it declared (a long build makes no calls). Once the
 * window ends, the quiet clock starts from its end.
 */
export const aliveAt = (lastSeen: unknown, busyUntil: unknown, now = Date.now()) => Math.max((lastSeen as number) ?? 0, Math.min((busyUntil as number) ?? 0, now));

/** How long an unacknowledged directive keeps nagging the agents it went to. */
export const DIRECTIVE_TTL = 7 * 24 * 3600_000;

/** SQL rank for ORDER BY: urgent first, then high, then normal. */
export const PRIORITY_RANK = (col = "priority") => `CASE ${col} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END`;
export const since = (ms: number) => (ms < 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : ms < 86400_000 ? `${Math.round(ms / 3600_000)}h` : `${Math.round(ms / 86400_000)}d`);

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const json = (data: unknown, status = 200) => Response.json(data, { status });
