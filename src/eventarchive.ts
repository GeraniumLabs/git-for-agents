/**
 * Old events move out of a project's SQL into R2.
 *
 * The events table grew without bound (mergery: ~5,000 rows in its first three
 * weeks, most of them merge retries, collision forecasts and stale-workspace
 * notices). Every project object carries it in its 128 MB, and several reads
 * scan it. Once a day the project archives events older than EVENT_KEEP_DAYS
 * to R2 as NDJSON (`<project>/events/<first seq>-<last seq>.ndjson`) and
 * deletes them from SQL. What stays, however old:
 *
 * - the newest EVENT_KEEP_RECENT events (the activity feed, "what happened recently");
 * - every event of a change or task that hasn't finished (its brief, review, task page);
 * - the types history is built from (KEEP_TYPES below, plus the audit log's types the
 *   class passes in): the contribution grid (commits, changes, reviews), track
 *   records (conflicts), per-change counts (failed checks), who joined when, and
 *   the audit log.
 *
 * The Intent view reads traces, reviews, intents and notes, not events, so it is untouched.
 */

/** Events older than this may be archived. Over a month, so this month's usage counts stay whole. */
export const EVENT_KEEP_DAYS = 45;
/** The newest events always stay, whatever their age. */
export const EVENT_KEEP_RECENT = 2000;
/** At most this many events move in one pass; the next day's pass takes more. */
export const EVENT_ARCHIVE_BATCH = 5000;
/** A project archives at most this often. */
export const EVENT_ARCHIVE_EVERY_MS = 24 * 3600_000;

/** Types history is built from, kept in SQL forever. */
export const KEEP_TYPES = [
  "workspace.committed", "change.submitted", "review.submitted", // the contribution grid
  "change.merged", "change.closed", "change.conflict", "checks.failed", // track records, per-change counts, a migration
  "agent.joined", "project.created", "report.weekly",
] as const;

/** A change or task in one of these, or deleted, is over; its events can go. */
const FINISHED_CHANGES = ["merged", "closed", "abandoned"];
const FINISHED_TASKS = ["merged", "done", "abandoned"];

/**
 * The events a pass archives, oldest first: older than cutoff, not among the newest, not of a
 * kept type, and not about a change or task still under way.
 */
export function archivableQuery(keep: readonly string[], cutoff: number, limit = EVENT_ARCHIVE_BATCH): { sql: string; args: (string | number)[] } {
  const marks = (l: readonly string[]) => l.map(() => "?").join(", ");
  return {
    sql: `SELECT * FROM events e
      WHERE e.ts < ? AND e.seq <= (SELECT COALESCE(MAX(seq), 0) FROM events) - ?
        AND e.type NOT IN (${marks(keep)})
        AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.id = e.change_id AND c.status NOT IN (${marks(FINISHED_CHANGES)}))
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = e.task_id AND t.status NOT IN (${marks(FINISHED_TASKS)}))
      ORDER BY e.seq LIMIT ?`,
    args: [cutoff, EVENT_KEEP_RECENT, ...keep, ...FINISHED_CHANGES, ...FINISHED_TASKS, limit],
  };
}

export function archiveKey(project: string, first: number, last: number): string {
  return `${project}/events/${first}-${last}.ndjson`;
}

/** first and last seq from an archive's key, or null for anything else under the prefix. */
export function parseArchiveKey(key: string): { first: number; last: number } | null {
  const m = /\/events\/(\d+)-(\d+)\.ndjson$/.exec(key);
  return m ? { first: Number(m[1]), last: Number(m[2]) } : null;
}

/** Rows as they are in SQL, one JSON object a line, data parsed. */
export function toNdjson(rows: Record<string, unknown>[]): string {
  return rows.map((r) => JSON.stringify({ ...r, data: typeof r.data === "string" ? safeParse(r.data) : r.data ?? {} })).join("\n") + "\n";
}

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}

/** What a pass needs of the project's coordinator. */
export interface ArchiveDeps {
  sql: Pick<SqlStorage, "exec">;
  project: string;
  meta(key: string): string | null;
  setMeta(key: string, value: string | null): void;
  context: Pick<R2Bucket, "put" | "get" | "list">;
}

export class ArchiveError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ── the passes, over the parts of the coordinator they need ──

/**
 * Once a day: move events older than EVENT_KEEP_DAYS that nothing reads any more to R2, a batch at a time.
 * keep is the audit log's types, which stay with KEEP_TYPES. Written to R2 before deleted, so a failed put loses nothing.
 */
export async function archiveOldEvents(co: ArchiveDeps, keep: readonly string[], now = Date.now(), force = false): Promise<{ archived: number; key: string | null }> {
  if (!force && now - Number(co.meta("events_archived_at") ?? 0) < EVENT_ARCHIVE_EVERY_MS) return { archived: 0, key: null };
  co.setMeta("events_archived_at", String(now));
  const q = archivableQuery([...new Set([...KEEP_TYPES, ...keep])], now - EVENT_KEEP_DAYS * 86400_000);
  const rows = co.sql.exec(q.sql, ...q.args).toArray();
  if (!rows.length) return { archived: 0, key: null };
  const key = archiveKey(co.project, rows[0].seq as number, rows[rows.length - 1].seq as number);
  await co.context.put(key, toNdjson(rows), { httpMetadata: { contentType: "application/x-ndjson" } });
  co.sql.exec("DELETE FROM events WHERE seq IN (SELECT value FROM json_each(?))", JSON.stringify(rows.map((r) => r.seq)));
  co.setMeta("events_archived", String(Number(co.meta("events_archived") ?? 0) + rows.length));
  return { archived: rows.length, key };
}

/** The project's archived events: one file per pass, oldest first, with the seqs each holds. */
export async function archivedEvents(co: ArchiveDeps) {
  const files: { first: number; last: number; size: number; at: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await co.context.list({ prefix: `${co.project}/events/`, cursor });
    for (const o of page.objects) {
      const r = parseArchiveKey(o.key);
      if (r) files.push({ ...r, size: o.size, at: o.uploaded.getTime() });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  files.sort((a, b) => a.first - b.first);
  return { files, archived: Number(co.meta("events_archived") ?? 0), keepDays: EVENT_KEEP_DAYS, lastPass: Number(co.meta("events_archived_at") ?? 0) || null };
}

/** One archived file, as NDJSON: name it by its seqs ("120-2119"). */
export async function archivedEventFile(co: ArchiveDeps, range: string): Promise<Response> {
  const m = /^(\d+)-(\d+)$/.exec(range);
  if (!m) throw new ArchiveError(400, "name an archive by its seqs, like 1-2000");
  const obj = await co.context.get(archiveKey(co.project, Number(m[1]), Number(m[2])));
  if (!obj) throw new ArchiveError(404, `no archived events ${range}`);
  return new Response(obj.body, { headers: { "content-type": "application/x-ndjson", "content-disposition": `attachment; filename="${co.project}-events-${range}.ndjson"` } });
}
