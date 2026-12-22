// A person's own credentials, kept in the registry: personal tokens for scripts
// and the command line, and the browser sessions they're signed in with.
// Only hashes of tokens are stored; the token itself is shown once.

export const PERSONAL_TABLES = `
  CREATE TABLE IF NOT EXISTS person_tokens (
    id TEXT PRIMARY KEY, login TEXT NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, last4 TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used INTEGER, expires_at INTEGER, revoked_at INTEGER);
  CREATE INDEX IF NOT EXISTS person_tokens_login ON person_tokens (login);
  CREATE TABLE IF NOT EXISTS person_sessions (
    sid TEXT PRIMARY KEY, login TEXT NOT NULL, device TEXT, created_at INTEGER NOT NULL, last_seen INTEGER, expires_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE INDEX IF NOT EXISTS person_sessions_login ON person_sessions (login);
  CREATE TABLE IF NOT EXISTS session_cutoffs (login TEXT PRIMARY KEY, before INTEGER NOT NULL);
`;

/** What a personal token starts with, so the Worker knows it from an agent key at a glance. */
export const TOKEN_PREFIX = "mergery_pat_";
/** At most this many live tokens per person. */
export const MAX_TOKENS = 20;
/** Last-used times are written at most this often, so a busy script doesn't write on every call. */
const TOUCH_MS = 5 * 60_000;

export class PersonalError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function hashToken(token: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function random(bytes: number): string {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((b) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[b % 62]).join("");
}

/** "Firefox on macOS" from a User-Agent header, or "A browser" when it says nothing useful. */
export function deviceOf(ua: string | null | undefined): string {
  const s = ua ?? "";
  const browser = /Edg\//.test(s) ? "Edge" : /OPR\/|Opera/.test(s) ? "Opera" : /Firefox\//.test(s) ? "Firefox" : /Chrome\//.test(s) ? "Chrome" : /Safari\//.test(s) ? "Safari" : /curl\//i.test(s) ? "curl" : "";
  const os = /iPhone|iPad/.test(s) ? "iOS" : /Android/.test(s) ? "Android" : /Mac OS X|Macintosh/.test(s) ? "macOS" : /Windows/.test(s) ? "Windows" : /CrOS/.test(s) ? "ChromeOS" : /Linux/.test(s) ? "Linux" : "";
  return browser && os ? `${browser} on ${os}` : browser || os || "A browser";
}

const tokenView = (r: Record<string, SqlStorageValue>) => ({
  id: r.id as string, name: r.name as string, last4: r.last4 as string, createdAt: r.created_at as number,
  lastUsed: (r.last_used as number | null) ?? null, expiresAt: (r.expires_at as number | null) ?? null,
});

/**
 * The registry's half: /registry/tokens, /registry/token, /registry/sessions, /registry/session.
 * Only the Worker calls these, and it has already checked who's asking.
 */
export async function personalRegistry(sql: SqlStorage, method: string, what: string, sub: string | undefined, url: URL, body: any): Promise<unknown> {
  const q = (k: string) => url.searchParams.get(k) ?? "";
  const login = String(body?.login ?? q("login")).toLowerCase();
  const now = Date.now();

  if (what === "tokens") {
    if (!login) throw new PersonalError(400, "give a login");
    if (method === "GET") return sql.exec("SELECT * FROM person_tokens WHERE login = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC", login, now).toArray().map(tokenView);
    if (method === "POST") {
      const name = String(body?.name ?? "").trim().slice(0, 80);
      if (!name) throw new PersonalError(400, "name the token after what will use it, e.g. laptop script");
      const days = body?.days == null || body.days === "" ? null : Number(body.days);
      if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 366)) throw new PersonalError(400, "days is a whole number from 1 to 366, or leave it out for a token that doesn't expire");
      const live = sql.exec("SELECT COUNT(*) AS n FROM person_tokens WHERE login = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)", login, now).one().n as number;
      if (live >= MAX_TOKENS) throw new PersonalError(409, `you have ${MAX_TOKENS} tokens, the most at once; revoke one you don't use first`);
      const token = `${TOKEN_PREFIX}${random(32)}`, id = `pat_${random(10)}`;
      sql.exec("INSERT INTO person_tokens (id, login, name, hash, last4, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id, login, name, await hashToken(token), token.slice(-4), now, days ? now + days * 86400_000 : null);
      return { ...tokenView(sql.exec("SELECT * FROM person_tokens WHERE id = ?", id).one()), token };
    }
    if (method === "DELETE") {
      const gone = sql.exec("UPDATE person_tokens SET revoked_at = ? WHERE id = ? AND login = ? AND revoked_at IS NULL", now, q("id"), login).rowsWritten > 0;
      if (!gone) throw new PersonalError(404, "no such token");
      return { revoked: true };
    }
  }
  // Who a token belongs to, if it's live; the Worker sends the token's hash, never the token.
  if (what === "token" && method === "GET") {
    const r = sql.exec("SELECT * FROM person_tokens WHERE hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)", q("hash"), now).toArray()[0];
    if (!r) return { login: null };
    if (!r.last_used || now - (r.last_used as number) > TOUCH_MS) sql.exec("UPDATE person_tokens SET last_used = ? WHERE id = ?", now, r.id);
    const who = sql.exec("SELECT name, avatar FROM signins WHERE login = ?", r.login).toArray()[0];
    return { login: r.login, name: (who?.name as string) ?? r.login, avatar: (who?.avatar as string) ?? "", token: r.id };
  }

  if (what === "sessions") {
    if (!login) throw new PersonalError(400, "give a login");
    if (method === "GET") {
      return sql.exec("SELECT sid, device, created_at, last_seen FROM person_sessions WHERE login = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY COALESCE(last_seen, created_at) DESC", login, now).toArray()
        .map((r) => ({ sid: r.sid as string, device: r.device as string, createdAt: r.created_at as number, lastSeen: (r.last_seen as number | null) ?? (r.created_at as number) }));
    }
    if (method === "POST" && sub === "others") {
      // Everything but the session asking: the ones listed, and any older one Mergery has no row for.
      const keep = String(body?.keep ?? "");
      const n = sql.exec("UPDATE person_sessions SET revoked_at = ? WHERE login = ? AND sid <> ? AND revoked_at IS NULL", now, login, keep).rowsWritten;
      sql.exec("INSERT INTO session_cutoffs (login, before) VALUES (?, ?) ON CONFLICT(login) DO UPDATE SET before = excluded.before", login, now);
      return { revoked: n };
    }
    if (method === "POST") {
      const sid = String(body?.sid ?? "");
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(sid)) throw new PersonalError(400, "bad session id");
      sql.exec("INSERT OR IGNORE INTO person_sessions (sid, login, device, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        sid, login, String(body?.device ?? "A browser").slice(0, 80), now, now, Number(body?.expiresAt) || now + 30 * 86400_000);
      // Keep the table to sessions that could still be used.
      sql.exec("DELETE FROM person_sessions WHERE expires_at < ?", now - 86400_000);
      return { ok: true };
    }
    if (method === "DELETE") {
      const gone = sql.exec("UPDATE person_sessions SET revoked_at = ? WHERE sid = ? AND login = ? AND revoked_at IS NULL", now, q("sid"), login).rowsWritten > 0;
      return { revoked: gone };
    }
  }
  // Whether a signed session cookie still counts: not signed out from elsewhere, and not older than "sign out everywhere".
  if (what === "session" && method === "GET") {
    const sid = q("sid"), iat = Number(q("iat")) || 0;
    const cut = (sql.exec("SELECT before FROM session_cutoffs WHERE login = ?", login).toArray()[0]?.before as number | undefined) ?? 0;
    const r = sid ? sql.exec("SELECT revoked_at, last_seen FROM person_sessions WHERE sid = ? AND login = ?", sid, login).toArray()[0] : undefined;
    if (r) {
      if (r.revoked_at) return { ok: false };
      if (!r.last_seen || now - (r.last_seen as number) > TOUCH_MS) sql.exec("UPDATE person_sessions SET last_seen = ? WHERE sid = ?", now, sid);
      return { ok: true };
    }
    // A cookie from before sessions were listed, or whose sign-in wasn't recorded: fine until its person signs out everywhere.
    return { ok: iat > cut };
  }
  throw new PersonalError(404, "not found");
}
