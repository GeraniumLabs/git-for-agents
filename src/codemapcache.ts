// The code map, built incrementally. A file's outline is a function of its blob, so it is kept in SQLite
// under the blob's oid (and the outline format version): the same file at any head, in any workspace,
// is outlined once. A head's map is its manifest (path -> oid, from one tree walk) plus those outlines;
// only blobs no head has had before are read and parsed. A landing that touches three files parses three
// files, and a second read of the same head, even after the object restarts, does no git at all.

import { MAX_FILE_BYTES, OUTLINE_VERSION, SKIP, assembleMap, langOf, outlineText, type CodeMap, type Outline } from "./codemap";

export const CODEMAP_TABLES = `
  CREATE TABLE IF NOT EXISTS codemap_outlines (key TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS codemap_outlines_at ON codemap_outlines(at);
  CREATE TABLE IF NOT EXISTS codemap_heads (head TEXT PRIMARY KEY, manifest TEXT NOT NULL, at INTEGER NOT NULL);`;

/** Heads whose manifests are kept (main's last few, and the workspaces and changes read lately). */
export const CODEMAP_HEADS = 20;
/** An outline no map has used for this long is dropped; every build touches the ones it uses. */
export const OUTLINE_TTL_MS = 14 * 24 * 3600_000;
/** The most files a map takes, as before. */
export const MAP_MAX_FILES = 5000;
/** A manifest past this isn't kept (a DO SQLite row holds at most 2 MB); that head is walked again on a cold read. */
const MANIFEST_MAX_BYTES = 1_500_000;
/** Lookups per statement: keys go in as one JSON array (json_each), so the query has no depth limit to hit. */
const CHUNK = 500;

/** A head's files: path and blob, in tree order, plus how many paths the map leaves out by name. */
export interface Manifest { files: [string, string][]; skipped: number }

/** Where blobs come from when the cache doesn't have them. Called only when needed, so a warm read opens no git. */
export interface MapSource {
  flatten(): Promise<Map<string, { oid: string }>>;
  read(oid: string): Promise<Uint8Array>;
}

/** What a build did, for tests and logs. */
export interface BuildStats { walked: boolean; parsed: number; reused: number }

export const outlineKey = (oid: string, lang: string) => `v${OUTLINE_VERSION}:${oid}:${lang}`;

type Cached = Outline | { skip: 1 };

export class CodeMapCache {
  constructor(private sql: SqlStorage, private heads = CODEMAP_HEADS) {}

  manifest(head: string): Manifest | null {
    const r = this.sql.exec("SELECT manifest FROM codemap_heads WHERE head = ?", head).toArray()[0];
    if (!r) return null;
    this.sql.exec("UPDATE codemap_heads SET at = ? WHERE head = ?", Date.now(), head);
    try {
      return JSON.parse(r.manifest as string) as Manifest;
    } catch {
      return null;
    }
  }

  putManifest(head: string, m: Manifest, now = Date.now()) {
    const body = JSON.stringify(m);
    if (body.length > MANIFEST_MAX_BYTES) return;
    this.sql.exec("INSERT OR REPLACE INTO codemap_heads (head, manifest, at) VALUES (?, ?, ?)", head, body, now);
    this.sql.exec("DELETE FROM codemap_heads WHERE rowid NOT IN (SELECT rowid FROM codemap_heads ORDER BY at DESC, rowid DESC LIMIT ?)", this.heads);
  }

  /** The cached outlines among these keys (a skipped blob, binary or too big, is cached as { skip: 1 }). */
  outlines(keys: string[]): Map<string, Cached> {
    const out = new Map<string, Cached>();
    for (let i = 0; i < keys.length; i += CHUNK) {
      for (const r of this.sql.exec("SELECT key, body FROM codemap_outlines WHERE key IN (SELECT value FROM json_each(?))", JSON.stringify(keys.slice(i, i + CHUNK))).toArray()) {
        try {
          out.set(r.key as string, JSON.parse(r.body as string));
        } catch { /* unreadable: parsed again */ }
      }
    }
    return out;
  }

  putOutline(key: string, o: Cached, now = Date.now()) {
    this.sql.exec("INSERT OR REPLACE INTO codemap_outlines (key, body, at) VALUES (?, ?, ?)", key, JSON.stringify(o), now);
  }

  /** Mark outlines as used now, so pruning keeps them; then drop the ones nothing has used lately. */
  touchAndPrune(keys: string[], now = Date.now()) {
    for (let i = 0; i < keys.length; i += CHUNK) this.sql.exec("UPDATE codemap_outlines SET at = ? WHERE key IN (SELECT value FROM json_each(?))", now, JSON.stringify(keys.slice(i, i + CHUNK)));
    this.sql.exec("DELETE FROM codemap_outlines WHERE at < ?", now - OUTLINE_TTL_MS);
  }

  /** How many outlines are kept, for tests and status. */
  size(): { outlines: number; heads: number } {
    return {
      outlines: this.sql.exec("SELECT COUNT(*) AS n FROM codemap_outlines").one().n as number,
      heads: this.sql.exec("SELECT COUNT(*) AS n FROM codemap_heads").one().n as number,
    };
  }

  /**
   * The map at a head. The manifest comes from the cache or one tree walk; each file's outline from the
   * cache by blob, else its blob is read and outlined once. Paths under SKIP and files past the size cap
   * or binary are counted in `skipped`, as before.
   */
  async build(head: string, source: MapSource): Promise<{ map: CodeMap; stats: BuildStats }> {
    let manifest = this.manifest(head);
    const walked = !manifest;
    if (!manifest) {
      const files: [string, string][] = [];
      let skipped = 0;
      for (const [path, { oid }] of await source.flatten()) {
        if (SKIP.test(path) || files.length >= MAP_MAX_FILES) skipped++;
        else files.push([path, oid]);
      }
      manifest = { files, skipped };
      this.putManifest(head, manifest);
    }
    const keys = manifest.files.map(([path, oid]) => outlineKey(oid, langOf(path)));
    const cached = this.outlines(keys);
    const entries: { path: string; outline: Outline }[] = [];
    let skipped = manifest.skipped, parsed = 0, reused = 0;
    for (const [n, [path, oid]] of manifest.files.entries()) {
      let o = cached.get(keys[n]);
      if (o) reused++;
      else {
        const bytes = await source.read(oid);
        o = bytes.byteLength > MAX_FILE_BYTES || bytes.subarray(0, 8000).includes(0) ? { skip: 1 } : outlineText(langOf(path), new TextDecoder().decode(bytes));
        this.putOutline(keys[n], o);
        cached.set(keys[n], o);
        parsed++;
      }
      if ("skip" in o) skipped++;
      else entries.push({ path, outline: o });
    }
    this.touchAndPrune(keys);
    return { map: assembleMap(head, entries, skipped), stats: { walked, parsed, reused } };
  }
}
