// Trust (github.com/GeraniumLabs/Trust) as an optional add-on: a second,
// provenance-first copy of a project's notes and decisions. Mergery's own
// notes stay the source of truth and keep working without it. Trust adds
// sources pinned to the commit an agent saw, staleness when those files
// change, and a judge that spots duplicates and contradictions.
//
// Everything here fails open: a slow or broken Trust never blocks or fails a
// Mergery request. The coordinator calls it from waitUntil, one call at a time.

export interface TrustSource { uri: string; hash?: string; kind?: string }

/** What the coordinator keeps for us: the space, its sealed admin token, and which Trust entry mirrors which note. */
export interface TrustStore {
  space(): Promise<{ id: string; adminToken: string } | null>;
  saveSpace(id: string, adminToken: string): Promise<void>;
  entryFor(local: string): string | null;
  link(local: string, entry: string): void;
}

export interface TrustOptions {
  url: string;
  /** Create the project's space on first use (the server's Trust). Off when the project connected its own space. */
  canCreate?: boolean;
  project: string;
  store: TrustStore;
  fetch?: typeof fetch;
  /** Per call. Notes and decisions are one small call each; a merge gets mergeTimeoutMs. */
  timeoutMs?: number;
  /** Per call while recording a merge: a session, the change, then one call per changed file. */
  mergeTimeoutMs?: number;
  /** Per page while reading memory statuses back. */
  statusTimeoutMs?: number;
  /** Agent sessions to start from and keep, so a fresh client (one per queued write) reuses them. */
  sessions?: Map<string, { token: string; id: string; expires: number }>;
}

/** How long a merge's calls may take before Mergery gives up on them. Trust's first request after a quiet spell can be slow. */
export const MERGE_TIMEOUT_MS = 20_000;
/** How many changed files a merge reports to Trust; past this, the rest aren't flagged. */
export const MERGE_PATHS_MAX = 200;

export const TRUST_SCOPE = "project";
const SUPERVISOR = "mergery";

export class TrustLink {
  private readonly sessions: Map<string, { token: string; id: string; expires: number }>;
  private readonly f: typeof fetch;

  constructor(private o: TrustOptions) {
    this.f = o.fetch ?? fetch.bind(globalThis);
    this.sessions = o.sessions ?? new Map();
  }

  private async call(token: string | null, method: string, path: string, body?: unknown, timeoutMs = this.o.timeoutMs ?? 5000): Promise<{ status: number; data: any }> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await this.f(`${apiRoot(this.o.url)}${path}`, {
        method,
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctl.signal,
      });
      const data = await r.json().catch(() => ({}));
      return { status: r.status, data };
    } catch (e: any) {
      // "The operation was aborted" says nothing about where or how long; say both.
      if (ctl.signal.aborted) throw new Error(`Trust didn't answer ${method} ${path.replace(/^\/spaces\/[^/]+/, "") || path} within ${Math.round(timeoutMs / 1000)} s`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The project's space, created on first use. */
  async space(): Promise<{ id: string; adminToken: string }> {
    const have = await this.o.store.space();
    if (have) return have;
    if (!this.o.canCreate) throw new Error("no Trust space is connected");
    const r = await this.call(null, "POST", "/spaces", {
      name: `mergery/${this.o.project}`,
      scopes: [{ id: TRUST_SCOPE, label: this.o.project, kind: "project" }],
    });
    if (r.status !== 200 || !r.data?.space || !r.data?.adminToken) throw new Error(`Trust didn't create a space (HTTP ${r.status}: ${r.data?.error ?? "no detail"})`);
    await this.o.store.saveSpace(r.data.space, r.data.adminToken);
    return { id: r.data.space, adminToken: r.data.adminToken };
  }

  /** A session token for this agent, started lazily and renewed before it expires. */
  private async session(agent: string, fresh = false, timeoutMs?: number): Promise<{ token: string; id: string }> {
    const cached = this.sessions.get(agent);
    if (!fresh && cached && cached.expires > Date.now() + 60_000) return cached;
    const sp = await this.space();
    const r = await this.call(sp.adminToken, "POST", `/spaces/${sp.id}/sessions`, { scope: TRUST_SCOPE, agent, supervisor: SUPERVISOR }, timeoutMs);
    if (r.status !== 200 || !r.data?.token) throw new Error(`Trust didn't start a session for ${agent} (HTTP ${r.status}: ${r.data?.error ?? "no detail"})`);
    const s = { token: r.data.token as string, id: r.data.id as string, expires: Number(r.data.token_expires_at) || Date.now() + 3_600_000 };
    this.sessions.set(agent, s);
    return s;
  }

  /** As an agent, with one retry on a fresh session if the token was refused. */
  private async asAgent(agent: string, method: string, path: string, body: Record<string, unknown>) {
    const sp = await this.space();
    let s = await this.session(agent);
    let r = await this.call(s.token, method, `/spaces/${sp.id}${path}`, { ...body, session: s.id });
    if (r.status === 401) {
      s = await this.session(agent, true);
      r = await this.call(s.token, method, `/spaces/${sp.id}${path}`, { ...body, session: s.id });
    }
    return r;
  }

  private async asAdmin(method: string, path: string, body?: Record<string, unknown>, timeoutMs?: number) {
    const sp = await this.space();
    return this.call(sp.adminToken, method, `/spaces/${sp.id}${path}`, body, timeoutMs);
  }

  /** Mirror a note or decision. `local` is Mergery's id for it ("note:12", "decision:4"); written once. */
  async remember(local: string, agent: string, m: { title: string; body: string; kind: string; sources: TrustSource[]; derivation: "observed" | "stated" }) {
    if (this.o.store.entryFor(local)) return null;
    const r = await this.asAgent(agent, "POST", "/remember", { scope: TRUST_SCOPE, ...m });
    if (r.status !== 200 || !r.data?.id) throw new Error(`Trust didn't keep ${local} (HTTP ${r.status}: ${r.data?.error ?? "no detail"})`);
    this.o.store.link(local, r.data.id);
    return r.data;
  }

  /** Retract the mirror of a retired note. A note Trust never saw is nothing to do. */
  async retract(local: string, agent: string, reason: string) {
    const entry = this.o.store.entryFor(local);
    if (!entry) return null;
    const r = await this.asAgent(agent, "POST", "/retract", { scope: TRUST_SCOPE, entry, reason });
    if (r.status !== 200) throw new Error(`Trust didn't retract ${local} (HTTP ${r.status}: ${r.data?.error ?? "no detail"})`);
    return r.data;
  }

  /** A merge: record it against the author's session, then flag memories whose files it changed. */
  async merged(agent: string, commit: string, title: string, paths: string[]) {
    const ms = this.o.mergeTimeoutMs ?? MERGE_TIMEOUT_MS;
    const s = await this.session(agent, false, ms);
    await this.asAdmin("POST", "/changes", { session: s.id, ref: commit, title }, ms);
    const flagged: string[] = [];
    for (const uri of paths.slice(0, MERGE_PATHS_MAX)) {
      const r = await this.asAdmin("POST", "/source-changed", { scope: TRUST_SCOPE, uri, hash: commit }, ms);
      if (r.status === 200 && Array.isArray(r.data?.flagged)) flagged.push(...r.data.flagged);
    }
    return { flagged };
  }

  /**
   * What Trust now thinks of each memory in the project scope: its status, an open conflict, and
   * what superseded it. One admin read of the scope's graph, a page (500 memories) at a time, up
   * to `pages` pages. Entry ids Mergery didn't write are included too, so a conflict with one can
   * be named.
   */
  async statuses(pages = STATUS_PAGES): Promise<Map<string, TrustEntryStatus>> {
    const out = new Map<string, TrustEntryStatus>();
    let after: string | null = null;
    for (let i = 0; i < pages; i++) {
      const q = new URLSearchParams({ scope: TRUST_SCOPE, limit: "500", ...(after ? { after } : {}) });
      const r = await this.asAdmin("GET", `/graph?${q}`, undefined, this.o.statusTimeoutMs ?? STATUS_TIMEOUT_MS);
      if (r.status !== 200) throw new Error(`Trust didn't list the project's memories (HTTP ${r.status}: ${r.data?.error ?? "no detail"})`);
      const g = r.data?.graphs?.[TRUST_SCOPE];
      for (const e of Array.isArray(g?.entries) ? g.entries : []) {
        if (!e?.id) continue;
        out.set(e.id, {
          status: String(e.status ?? "active"),
          conflictWith: e.conflict?.with ?? null,
          conflictReason: e.conflict?.reason ?? null,
          supersededBy: e.superseded_by ?? null,
          updatedAt: Number(e.updated_at) || null,
        });
      }
      after = g?.next ?? null;
      if (!after) break;
    }
    return out;
  }
}

/** What Mergery keeps of a memory's state in Trust. */
export interface TrustEntryStatus {
  status: string;
  conflictWith: string | null;
  conflictReason: string | null;
  supersededBy: string | null;
  updatedAt: number | null;
}

/** Pages of 500 memories read per status refresh. */
export const STATUS_PAGES = 4;
/** Per page of a status refresh. Recall waits for at most a little of this; the rest finishes in the background. */
export const STATUS_TIMEOUT_MS = 8000;

/** How a recalled note or decision stands in Trust, when it isn't simply current. */
export interface TrustMark {
  status: "stale" | "duplicate" | "contradicts" | "superseded" | "quarantined" | "retracted" | "contested";
  text: string;
  /** The Mergery record it points at, "note:12" or "decision:4", when there is one. */
  of?: string;
}

/** "note:12" -> "note 12". */
const named = (local: string) => local.replace(":", " ");

/**
 * The mark for one note or decision, from what Mergery stored about it.
 * - `entry`, `status`, `note`: its trust_links row (note = the change that made it stale, "#29").
 * - `first`: the earliest Mergery record linked to the same Trust entry (Trust folded this one into it).
 * - `localOf`: a Trust entry id -> the Mergery record it mirrors, for conflicts and supersessions.
 * Current memories get null.
 */
export function markFor(
  local: string,
  row: { entry: string; status: string | null; note: string | null; conflict_with?: string | null; superseded_by?: string | null },
  first: string | null,
  localOf: (entry: string) => string | null,
): TrustMark | null {
  if (first && first !== local) return { status: "duplicate", text: `duplicate of ${named(first)}`, of: first };
  const st = row.status ?? "active";
  if (st === "stale") return { status: "stale", text: row.note ? `stale since ${row.note}` : "stale: a file it cites has changed" };
  if (st === "contested") {
    const other = row.conflict_with ? localOf(row.conflict_with) : null;
    return other ? { status: "contradicts", text: `contradicts ${named(other)}`, of: other } : { status: "contested", text: "contradicts another memory in Trust" };
  }
  if (st === "superseded") {
    const other = row.superseded_by ? localOf(row.superseded_by) : null;
    return other ? { status: "superseded", text: `superseded by ${named(other)}`, of: other } : { status: "superseded", text: "superseded in Trust" };
  }
  if (st === "quarantined") return { status: "quarantined", text: "quarantined in Trust: a source it cites was removed" };
  if (st === "retracted") return { status: "retracted", text: "retracted in Trust" };
  return null;
}

/** Order recalled records so the current ones come first and marked ones last, keeping each group's order. */
export function currentFirst<T extends { trust?: TrustMark | null }>(rows: T[]): T[] {
  return [...rows.filter((r) => !r.trust), ...rows.filter((r) => !!r.trust)];
}

/** A one-line title for a note: its first sentence, cut short. */
export function titleFor(text: string): string {
  const first = text.trim().split(/(?<=[.!?])\s|\n/)[0] ?? "";
  return first.length > 100 ? `${first.slice(0, 97)}…` : first;
}

/** Note paths as Trust sources, pinned to the commit main was at when the note was written. */
export function sourcesFor(paths: string[], commit: string | null): TrustSource[] {
  return paths.map((uri) => ({ uri, kind: "file", ...(commit ? { hash: commit } : {}) }));
}

/**
 * Where Trust's API lives. A bare server ("https://trust.example") means its /api; a value that
 * already names the API root ("https://trust.example/api", "https://api-staging.trusthq.dev/v1")
 * is used as it is.
 */
export function apiRoot(url: string): string {
  const u = String(url ?? "").trim().replace(/\/+$/, "");
  return /^https?:\/\/[^/\s]+\/(api|v1)$/.test(u) ? u : `${u}/api`;
}

/**
 * "https://trust.example/api/spaces/abc123" or "https://api-staging.trusthq.dev/v1/spaces/abc123"
 * -> the API root ("https://trust.example/api") and space id, or null.
 */
export function parseSpaceUrl(raw: string): { base: string; space: string } | null {
  const m = String(raw ?? "").trim().match(/^(https?:\/\/[^/\s]+\/(?:api|v1))\/spaces\/([A-Za-z0-9-]{1,64})\/?$/);
  return m ? { base: m[1], space: m[2] } : null;
}

/**
 * Check a space URL and admin key someone pasted, and make sure the space has the project scope
 * Mergery writes to. Throws a message fit to show them.
 */
export async function checkSpace(base: string, space: string, key: string, project: string, f: typeof fetch = fetch.bind(globalThis)) {
  const headers = { "content-type": "application/json", authorization: `Bearer ${key}` };
  const root = apiRoot(base);
  let r: Response;
  try {
    r = await f(`${root}/spaces/${space}`, { headers, signal: AbortSignal.timeout(8000) });
  } catch (e: any) {
    throw new Error(`couldn't reach Trust at ${base} (${String(e?.message ?? e).slice(0, 120)})`);
  }
  const info: any = await r.json().catch(() => ({}));
  if (r.status === 401 || r.status === 403) throw new Error("Trust refused that key; it must be the space's admin key");
  if (!r.ok || !Array.isArray(info.scopes)) throw new Error(`Trust didn't answer for that space (HTTP ${r.status}${info.error ? `: ${info.error}` : ""})`);
  if (!info.scopes.some((x: any) => x.id === TRUST_SCOPE)) {
    const add = await f(`${root}/spaces/${space}/scopes`, { method: "POST", headers, body: JSON.stringify({ id: TRUST_SCOPE, label: project, kind: "project" }) });
    if (!add.ok) throw new Error(`Trust didn't add a "${TRUST_SCOPE}" scope to that space (HTTP ${add.status})`);
  }
  return { name: (info.name as string) ?? null, persistent: !!info.persistent };
}
