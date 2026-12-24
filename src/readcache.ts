/**
 * Cached git reads for pages. A change's commit list (/commits) and a file list (/files) used to open a
 * Workspace against Artifacts and fetch main on every view: 3-25 s of CPU in the project object, which
 * blocks every other request to the project while it runs. Both are pure functions of the commits they
 * read, so they're kept in SQLite under a key made of those commit ids (the repo's head, and main's head
 * where the answer depends on it). A repeat view is then one cheap head lookup and a SQL read.
 *
 * A key names commits, so a push or a landing can't make an entry wrong, only unused: drop() on a push,
 * a merge or a deleted workspace just keeps the table small. Entries are also capped by count and size.
 */

export const READ_CACHE_TABLE = `
  CREATE TABLE IF NOT EXISTS read_cache (
    repo TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (repo, kind, key));
  CREATE INDEX IF NOT EXISTS read_cache_at ON read_cache(at);`;

/** Entries kept across all repos: the newest are what people open again. */
export const READ_CACHE_ROWS = 300;

/** A larger answer isn't kept (a DO SQLite row holds at most 2 MB); it's recomputed each time. */
export const READ_CACHE_MAX_BYTES = 1_000_000;

export type ReadKind = "commits" | "files";

export class ReadCache {
  constructor(private sql: SqlStorage, private rows = READ_CACHE_ROWS) {}

  get<T>(repo: string, kind: ReadKind, key: string): T | null {
    const r = this.sql.exec("SELECT body FROM read_cache WHERE repo = ? AND kind = ? AND key = ?", repo, kind, key).toArray()[0];
    if (!r) return null;
    try {
      return JSON.parse(r.body as string) as T;
    } catch {
      return null;
    }
  }

  put(repo: string, kind: ReadKind, key: string, value: unknown, now = Date.now()) {
    const body = JSON.stringify(value);
    if (body.length > READ_CACHE_MAX_BYTES) return;
    this.sql.exec("INSERT OR REPLACE INTO read_cache (repo, kind, key, body, at) VALUES (?, ?, ?, ?, ?)", repo, kind, key, body, now);
    this.sql.exec("DELETE FROM read_cache WHERE rowid NOT IN (SELECT rowid FROM read_cache ORDER BY at DESC, rowid DESC LIMIT ?)", this.rows);
  }

  /** The cached answer, or compute it, keep it and return it. With no key (a head couldn't be read) it just computes. */
  async through<T>(repo: string, kind: ReadKind, key: string | null, compute: () => Promise<T>): Promise<T> {
    if (key) {
      const hit = this.get<T>(repo, kind, key);
      if (hit !== null) return hit;
    }
    const value = await compute();
    if (key) this.put(repo, kind, key, value);
    return value;
  }

  /** Forget a repo's entries (a push or landing moved its head, or it was deleted). With `kind`, only those. */
  drop(repo: string, kind?: ReadKind) {
    if (kind) this.sql.exec("DELETE FROM read_cache WHERE repo = ? AND kind = ?", repo, kind);
    else this.sql.exec("DELETE FROM read_cache WHERE repo = ?", repo);
  }

  /**
   * Main moved. Every commit list but a landed change's was keyed on the old main (a workspace's stops
   * at main), and main's own file list was too. A landed change's entries name fixed commits: they stay.
   */
  mainMoved(mainRepo: string) {
    this.sql.exec("DELETE FROM read_cache WHERE (kind = 'commits' OR repo = ?) AND key NOT LIKE 'landed:%'", mainRepo);
  }
}

/** The key for a set of reads: the commit ids they depend on plus any options (limit). */
export function readKey(...parts: (string | number | null | undefined)[]): string | null {
  if (parts.slice(0, 1).some((p) => !p)) return null;
  return parts.map((p) => (p === null || p === undefined ? "-" : String(p))).join(":");
}
