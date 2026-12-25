// Search and the agent views: the dashboard's search (agents, tasks, changes,
// decisions and notes), contribution activity for the grids, and an agent's
// profile (what it wrote, reviewed and knows). Moved out of ProjectCoordinator
// as plain functions over the coordinator (see ./context.ts).

import type { Coord } from "./context";
import { activeIntents } from "./tasks";
import { HttpError } from "./shared";
import { reviewTasks } from "./reviews";
import { thread } from "./threads";
import type { FileChange } from "../gitops";
import { byName } from "../presence";
import { searchWords } from "../search";

/** What the dashboard's search finds: agents (by state too), tasks, changes, decisions and notes. */
export function search(co: Coord, q: URLSearchParams) {
  const text = (q.get("q") ?? "").trim();
  const state = q.get("state");
  const limit = Math.min(Number(q.get("limit") ?? 20), 200);
  // instr, not LIKE: Durable Object SQLite refuses a LIKE pattern over 50 bytes, and a pasted path is longer.
  const like = text.toLowerCase();
  const num = Number(text.replace(/^#/, ""));
  let agents = co.agentStates(
    text ? "WHERE instr(lower(a.name), ?) > 0 OR instr(lower(a.id), ?) > 0 OR a.id IN (SELECT assignee FROM tasks WHERE instr(lower(title), ?) > 0 OR id = ?) OR a.id IN (SELECT agent_id FROM intents WHERE released_at IS NULL AND instr(lower(paths), ?) > 0) OR a.id IN (SELECT agent_id FROM changes WHERE id = ?)" : "",
    ...(text ? [like, like, like, num || -1, like, num || -1] : []),
  ).filter((a) => a.state !== "human" || !state);
  // "present": every agent that isn't away, the ones a person might steer right now.
  // A state's list matches the dashboard's count: one row per name, in its busiest state.
  if (state) {
    const records = new Map<string, number>();
    for (const a of agents) if (a.state !== "human") records.set(a.name.trim().toLowerCase(), (records.get(a.name.trim().toLowerCase()) ?? 0) + 1);
    agents = byName(agents).map((a) => ({ ...a, records: records.get(a.name.trim().toLowerCase()) ?? 1 }));
  }
  if (state === "present") agents = agents.filter((a) => a.state !== "human" && a.state !== "away" && a.state !== "gone");
  else if (state) agents = agents.filter((a) => a.state === state);
  agents.sort((a, b) => b.lastSeen - a.lastSeen);
  const total = agents.length;
  const tasks = text ? co.sql.exec("SELECT id, title, status, assignee FROM tasks WHERE instr(lower(title), ?) > 0 OR id = ? ORDER BY updated_at DESC LIMIT 8", like, num || -1).toArray().map((t) => ({ ...t, assigneeName: co.agentName(t.assignee as string) })) : [];
  const changes = text ? co.sql.exec("SELECT id, title, status, agent_id FROM changes WHERE instr(lower(title), ?) > 0 OR id = ? OR instr(lower(files), ?) > 0 ORDER BY updated_at DESC LIMIT 8", like, num || -1, like).toArray().map((c) => ({ ...c, agentName: co.agentName(c.agent_id as string) })) : [];
  // Decisions and agent notes still in force, matched by every word that carries the query.
  const words = text ? searchWords(text) : [];
  const all = (expr: string) => words.map(() => `instr(lower(${expr}), ?) > 0`).join(" AND ");
  const decisions = words.length ? co.decisionRows(`retired_at IS NULL AND ${all("coalesce(question, '') || ' ' || decision || ' ' || paths")} ORDER BY id DESC LIMIT 5`, ...words)
    .map((d: any) => ({ id: d.id, kind: d.kind, question: d.question, decision: d.decision, paths: d.paths, by: d.by, byName: d.byName, task: d.task_id, change: d.change_id, createdAt: d.created_at })) : [];
  const notes = words.length ? co.noteRows(`retired_at IS NULL AND ${all("text || ' ' || paths")} ORDER BY id DESC LIMIT 5`, ...words)
    .map((n) => ({ id: n.id, kind: n.kind, text: n.text, paths: n.paths, by: n.by, byName: n.byName, task: n.task, change: n.change, createdAt: n.createdAt })) : [];
  return { agents: agents.slice(0, limit), total, tasks, changes, decisions, notes };
}

/** Commits, changes and reviews per time bucket: a year of days, or finer for a young project. */
export function activity(co: Coord, agent: string | null, range: string | null) {
  const now = Date.now();
  const types = { "workspace.committed": "commits", "change.submitted": "changes", "review.submitted": "reviews" } as const;
  const id = agent ? co.sql.exec("SELECT id FROM agents WHERE id = ? OR name = ?", agent, agent).toArray()[0]?.id as string : null;
  if (agent && !id) throw new HttpError(404, `no agent ${agent}`);
  const first = (co.sql.exec(`SELECT MIN(ts) AS t FROM events WHERE type IN ('workspace.committed','change.submitted','review.submitted')${id ? " AND actor = ?" : ""}`, ...(id ? [id] : [])).one().t as number) ?? now;
  const year = range === "year" || (range !== "recent" && now - first > 7 * 86400_000);
  let start: number, bucketMs: number, n: number;
  if (year) {
    // GitHub's layout: 53 week columns ending this week, Sunday at the top.
    bucketMs = 86400_000;
    const today = new Date(now); today.setHours(0, 0, 0, 0);
    start = today.getTime() - (52 * 7 + today.getDay()) * bucketMs;
    n = 53 * 7;
  } else {
    // Pick the smallest tidy square size that fits the project's life in 26 columns.
    n = 26 * 7;
    const span = Math.max(now - first, 5 * 60_000);
    const NICE = [2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000);
    bucketMs = NICE.find((b) => b * n >= span * 1.1) ?? 86400_000;
    start = Math.floor((now - bucketMs * (n - 1)) / bucketMs) * bucketMs;
  }
  const cells = Array.from({ length: n }, () => ({ commits: 0, changes: 0, reviews: 0 }));
  const rows = co.sql.exec(`SELECT CAST((ts - ?) / ? AS INTEGER) AS b, type, COUNT(*) AS n FROM events
                              WHERE ts >= ? AND type IN ('workspace.committed','change.submitted','review.submitted')${id ? " AND actor = ?" : ""} GROUP BY b, type`,
    start, bucketMs, start, ...(id ? [id] : [])).toArray();
  for (const r of rows) {
    const c = cells[r.b as number];
    if (c) c[types[r.type as keyof typeof types]] += r.n as number;
  }
  return { range: year ? "year" : "recent", start, bucketMs, now, agent: id, cells };
}

/** What an agent has reviewed, and how fast it answers review requests. */
export function reviewStats(co: Coord, id: string) {
  const v = co.sql.exec("SELECT verdict, COUNT(*) AS n FROM reviews WHERE reviewer = ? GROUP BY verdict", id).toArray();
  const waits = co.sql.exec("SELECT done_at - created_at AS w FROM review_requests WHERE reviewer = ? AND status = 'done' AND done_at IS NOT NULL ORDER BY w", id).toArray().map((r) => r.w as number);
  const by = Object.fromEntries(v.map((r) => [r.verdict, r.n]));
  return { approved: by.approve ?? 0, changesRequested: by.request_changes ?? 0, comments: by.comment ?? 0, answered: waits.length, medianResponseMs: waits.length ? waits[Math.floor(waits.length / 2)] : null };
}

/** The code an agent knows best: files it wrote or reviewed, with the symbols it touched. */
export function knows(co: Coord, id: string) {
  const rows = co.sql.exec("SELECT path, symbol, kind, n, last_at FROM familiarity WHERE agent_id = ? ORDER BY last_at DESC LIMIT 400", id).toArray();
  const byPath = new Map<string, { path: string; wrote: number; reviewed: number; symbols: string[]; last: number }>();
  for (const r of rows) {
    const k = byPath.get(r.path as string) ?? { path: r.path as string, wrote: 0, reviewed: 0, symbols: [], last: 0 };
    if (!r.symbol) k[r.kind === "wrote" ? "wrote" : "reviewed"] += r.n as number;
    else if (!k.symbols.includes(r.symbol as string)) k.symbols.push(r.symbol as string);
    k.last = Math.max(k.last, r.last_at as number);
    byPath.set(k.path, k);
  }
  return [...byPath.values()].sort((x, y) => y.wrote * 2 + y.reviewed - (x.wrote * 2 + x.reviewed) || y.last - x.last).slice(0, 12);
}

export function profile(co: Coord, id: string) {
  const a = co.agentStates("WHERE a.id = ? OR a.name = ?", id, id)[0];
  if (!a) throw new HttpError(404, `no agent ${id}`);
  return {
    agent: a,
    // Agents working under this agent's key by their own names.
    underKey: co.agentStates("WHERE a.via = ? ORDER BY a.created_at", a.id),
    tasks: co.sql.exec("SELECT id, title, status, updated_at FROM tasks WHERE assignee = ? OR id IN (SELECT task_id FROM changes WHERE agent_id = ?) ORDER BY updated_at DESC LIMIT 20", a.id, a.id).toArray(),
    intents: activeIntents(co).filter((i) => i.agent_id === a.id),
    changes: co.sql.exec("SELECT id, title, status, files, updated_at FROM changes WHERE agent_id = ? ORDER BY id DESC LIMIT 20", a.id).toArray().map((c) => ({ ...c, files: (JSON.parse(c.files as string) as FileChange[]).map((f) => f.path) })),
    threads: co.sql.exec("SELECT id FROM threads WHERE created_by = ? OR to_agent = ? ORDER BY updated_at DESC LIMIT 10", a.id, a.id).toArray().map((r) => thread(co, r.id as number)),
    events: co.rowsToEvents(co.sql.exec("SELECT * FROM events WHERE actor = ? OR to_agent = ? ORDER BY seq DESC LIMIT 60", a.id, a.id).toArray()),
    reviewQueue: co.sql.exec("SELECT r.change_id, r.reason, r.created_at, r.requested_by, c.title, c.status FROM review_requests r JOIN changes c ON c.id = r.change_id WHERE r.reviewer = ? AND r.status IN ('open','accepted') ORDER BY r.created_at LIMIT 20", a.id).toArray()
      .map((r) => ({ ...r, requestedByName: co.agentName(r.requested_by as string) })),
    reviewTasks: reviewTasks(co, a.id).filter((t) => t.reviewers.some((r) => r.agent === a.id)),
    reviewStats: reviewStats(co, a.id),
    trust: a.role === "human" ? null : co.trustOf(a.id),
    knows: knows(co, a.id),
  };
}
