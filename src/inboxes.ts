/**
 * Inbox digests: each project's part of a person's inbox, held by the registry.
 *
 * The projects home and the account inbox used to ask every project on the
 * server for its part (GET /inbox on each project object), member or not, on
 * every view. That is one Durable Object call per project per view, and the
 * project objects are the busy ones. Now each project pushes a small digest to
 * the registry when something happens there (at most every INBOX_PUSH_MS), and
 * the Worker reads the digests of the projects a person belongs to from the
 * registry in one call. A project with no digest yet (or one in a jurisdiction
 * whose data stays put) is still asked directly, as before.
 *
 * One digest serves every member: what needs a person differs only between
 * owners and the rest (needsPerson's owner flag), so items carry ownersOnly
 * and the view filters. Links are stored without the origin; the view adds it.
 */

/** A project pushes its digest at most this often (a burst of events is one push). */
export const INBOX_PUSH_MS = 10_000;
/** A digest this old is still shown, and the project is asked to push a fresh one. */
export const INBOX_REFRESH_MS = 5 * 60_000;
/** A digest bigger than this isn't kept: the project is asked directly instead. */
export const INBOX_MAX_BYTES = 256 * 1024;

export const INBOX_TABLES = `
  CREATE TABLE IF NOT EXISTS inbox_digests (name TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS inbox_members (identity TEXT NOT NULL, name TEXT NOT NULL, owner INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (identity, name));
  CREATE INDEX IF NOT EXISTS inbox_members_name ON inbox_members (name);
`;

export interface InboxItem {
  key: string;
  id: string;
  kind: string;
  text: string;
  since?: number;
  /** The item's link without the origin, like "/?project=x#change/3". */
  url: string;
  youCan: { scope: string; allowed: boolean } | null;
  detail: unknown;
  /** Shown to the project's owners only (a stuck item meant for owners). */
  ownersOnly?: boolean;
}

export interface InboxDigest {
  members: { identity: string; owner: boolean }[];
  private: boolean;
  description: string | null;
  displayName: string | null;
  archived: boolean;
  items: InboxItem[];
  /** Stuck work no person can act on, counted for owners and for everyone else. */
  stuck: { owners: number; others: number };
  agentsActive: number;
  lastLanding: { change: number; title: string; at: number } | null;
  checks: { command: string; lastOk: boolean | null } | null;
}

/** One project's part of the inbox, in the shape GET /inbox on a project has always answered. */
export function inboxView(d: InboxDigest, owner: boolean, origin: string) {
  const items = d.items.filter((i) => owner || !i.ownersOnly).map(({ ownersOnly, ...i }) => ({ ...i, url: `${origin}${i.url}` }));
  return {
    owner, private: d.private, description: d.description, displayName: d.displayName, archived: d.archived,
    items,
    summary: {
      needsYou: items.length,
      stuck: owner ? d.stuck.owners : d.stuck.others,
      agentsActive: d.agentsActive,
      lastLanding: d.lastLanding,
      checks: d.checks,
    },
  };
}

type Sql = Pick<SqlStorage, "exec">;

/** The registry keeps a project's digest and who it is for. Returns false if it was too big to keep. */
export function putDigest(sql: Sql, name: string, d: InboxDigest, now = Date.now()): boolean {
  const body = JSON.stringify(d);
  sql.exec("DELETE FROM inbox_members WHERE name = ?", name);
  if (body.length > INBOX_MAX_BYTES) {
    sql.exec("DELETE FROM inbox_digests WHERE name = ?", name);
    return false;
  }
  sql.exec("INSERT OR REPLACE INTO inbox_digests (name, body, at) VALUES (?, ?, ?)", name, body, now);
  for (const m of d.members) sql.exec("INSERT OR REPLACE INTO inbox_members (identity, name, owner) VALUES (?, ?, ?)", m.identity, name, m.owner ? 1 : 0);
  return true;
}

export function dropDigest(sql: Sql, name: string) {
  sql.exec("DELETE FROM inbox_digests WHERE name = ?", name);
  sql.exec("DELETE FROM inbox_members WHERE name = ?", name);
}

/**
 * A person's inbox as the registry knows it: the digests of the projects they belong to,
 * and the projects with no digest, which the Worker asks directly.
 */
export function inboxOf(sql: Sql, identity: string) {
  const digests = sql.exec(
    `SELECT m.name AS name, m.owner AS owner, d.body AS body, d.at AS at, p.jurisdiction AS jurisdiction
     FROM inbox_members m JOIN inbox_digests d ON d.name = m.name JOIN projects p ON p.name = m.name
     WHERE m.identity = ? ORDER BY m.name`, identity,
  ).toArray().map((r) => ({ name: r.name as string, owner: !!r.owner, at: r.at as number, jurisdiction: (r.jurisdiction as string | null) ?? null, digest: JSON.parse(r.body as string) as InboxDigest }));
  const missing = sql.exec(
    "SELECT p.name AS name, p.jurisdiction AS jurisdiction FROM projects p LEFT JOIN inbox_digests d ON d.name = p.name WHERE d.name IS NULL ORDER BY p.name",
  ).toArray().map((r) => ({ name: r.name as string, jurisdiction: (r.jurisdiction as string | null) ?? null }));
  return { digests, missing };
}

/** Whether a project's digest may leave it for the registry: not when its data must stay in its jurisdiction. */
export function digestMayLeave(jurisdiction: string | null | undefined): boolean {
  return !jurisdiction;
}

/** Runs push at most every ms, once for a burst of changes; a push is skipped when the digest didn't change. */
export class DigestPusher {
  private scheduled = false;
  private last: string | null = null;
  pushes = 0;

  constructor(private deps: {
    compute: () => InboxDigest | null;
    send: (d: InboxDigest) => Promise<void>;
    later: (fn: () => void, ms: number) => void;
    ms?: number;
  }) {}

  changed() {
    if (this.scheduled) return;
    this.scheduled = true;
    this.deps.later(() => { this.scheduled = false; void this.flush().catch((e) => console.error("inbox digest", e)); }, this.deps.ms ?? INBOX_PUSH_MS);
  }

  /** Push now, unless the digest is what the registry already has (force: push anyway, to renew its time). */
  async flush(force = false) {
    const d = this.deps.compute();
    if (!d) return;
    const body = JSON.stringify(d);
    if (!force && body === this.last) return;
    this.last = body;
    this.pushes++;
    try { await this.deps.send(d); } catch (e) { this.last = null; throw e; }
  }
}
