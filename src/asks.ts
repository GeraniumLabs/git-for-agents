// Asks waiting on an agent: another agent consulted it, proposed how to share
// overlapping work, wrote to it in a discussion, or opened a dispute with it,
// and it hasn't answered. Until Dec 2026 these reached an agent only if it was
// long-polling wait_for_events at the time; now whoami's todo lists them and
// every response carries them (x-loom-asks), the way directives come through.

export const ASKS_HEADER = "x-loom-asks";
/** Asks older than this stop chasing the agent; the thread stays open for the asker to close. */
export const ASK_TTL = 7 * 24 * 60 * 60_000;

export type AskKind = "consult" | "proposal" | "dispute" | "discussion";
export type Ask = { thread: number; kind: AskKind; from: string; title: string; since: number; next: string };

/** A cheap check before anything per agent: is there any open ask in the project at all? */
export function anyOpenAsks(sql: SqlStorage, now = Date.now()): boolean {
  return sql.exec(`SELECT 1 FROM threads WHERE status = 'open' AND created_at > ?
      AND ((kind IN ('discussion','proposal') AND to_agent IS NOT NULL AND to_agent != 'humans') OR kind = 'dispute') LIMIT 1`, now - ASK_TTL).toArray().length > 0;
}

/**
 * Open threads that wait on this agent's answer, oldest first. A consult or
 * discussion addressed to it waits until it posts after the last post from
 * someone else; a proposal until it accepts or rejects; a dispute until it
 * states its position.
 */
export function asksFor(sql: SqlStorage, agentId: string, nameOf: (id: string) => string | null, now = Date.now()): Ask[] {
  const out: Ask[] = [];
  const since = now - ASK_TTL;
  const rows = sql.exec(`SELECT t.id, t.kind, t.title, t.created_by, t.created_at,
        (SELECT author FROM posts p WHERE p.thread_id = t.id ORDER BY p.id DESC LIMIT 1) AS last_author
      FROM threads t WHERE t.status = 'open' AND t.to_agent = ? AND t.kind IN ('discussion','proposal') AND t.created_at > ? ORDER BY t.created_at`, agentId, since).toArray();
  for (const r of rows) {
    const from = nameOf(r.created_by as string) ?? (r.created_by as string);
    const title = String(r.title ?? "");
    const id = r.id as number;
    if (r.kind === "proposal") {
      out.push({ thread: id, kind: "proposal", from, title, since: r.created_at as number, next: `answer_proposal ${id} (accept or reject, with a reason)` });
      continue;
    }
    if (r.last_author === agentId) continue;
    const consult = title.startsWith("Consult:");
    out.push({ thread: id, kind: consult ? "consult" : "discussion", from, title, since: r.created_at as number,
      next: consult ? `reply_thread ${id} with what you know (say so if you don't remember; your change's context may help)` : `reply_thread ${id}` });
  }
  // Disputes go to people, so the parties are in the terms: instr() rather than LIKE, which DO SQLite caps at 50 bytes.
  for (const r of sql.exec("SELECT id, title, created_by, created_at, terms FROM threads WHERE kind = 'dispute' AND status = 'open' AND created_at > ? AND instr(terms, ?) > 0 ORDER BY created_at", since, agentId).toArray()) {
    let terms: any;
    try { terms = JSON.parse(r.terms as string); } catch { continue; }
    if (!Array.isArray(terms?.parties) || !terms.parties.includes(agentId) || terms.positions?.[agentId]) continue;
    out.push({ thread: r.id as number, kind: "dispute", from: nameOf(r.created_by as string) ?? (r.created_by as string), title: String(r.title ?? ""), since: r.created_at as number,
      next: `state_position ${r.id} (a person or the deputy rules once both sides have)` });
  }
  return out.sort((a, b) => a.since - b.since);
}

/** One todo line per ask. */
export function askTodo(a: Ask): string {
  const what = a.kind === "consult" ? "consulted you" : a.kind === "proposal" ? "proposed how to share overlapping work" : a.kind === "dispute" ? "opened a dispute with you" : "wrote to you";
  return `${a.from} ${what} (thread #${a.thread}: "${a.title}"): ${a.next}`;
}

/** What the header carries: the oldest few, short. */
export function askHeader(asks: Ask[]): string {
  return encodeURIComponent(JSON.stringify(asks.slice(0, 3).map((a) => ({ thread: a.thread, kind: a.kind, from: a.from, title: a.title.slice(0, 120), next: a.next }))));
}
