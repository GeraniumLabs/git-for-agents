// Per-agent scopes and quotas: which paths an agent may change, how many changes
// a day and how many check minutes, and the usage behind them. Moved out of
// ProjectCoordinator as plain functions over the coordinator (see ./context.ts).
// Plans, prices and metering with no storage stay in ../billing.ts.

import type { Agent, AgentLimits } from "../coordinator";
import type { Coord } from "./context";
import { HttpError, parseLimits } from "./shared";
import { matches, overlaps as patternsOverlap } from "../paths";

/** The key an agent works under: sub-agents and a person's own agents share their key's quotas. */
export function limitGroup(co: Coord, agentId: string): string {
  return (co.sql.exec("SELECT via FROM agents WHERE id = ?", agentId).toArray()[0]?.via as string | null) ?? agentId;
}

/**
 * An agent's limits, field by field: its own, then its key's (sub-agents,
 * a person's agents), then the join code it came in with, then the
 * project's defaults for agents. People and the admin have none.
 */
export function limitsOf(co: Coord, actor: Agent | string): AgentLimits {
  const id = typeof actor === "string" ? actor : actor.id;
  if (id === "admin") return {};
  const row = co.sql.exec("SELECT role, via, limits, joined_via FROM agents WHERE id = ?", id).toArray()[0];
  if (!row || (row.role === "human" && !row.via)) return {};
  const key = row.via ? co.sql.exec("SELECT limits, joined_via FROM agents WHERE id = ?", row.via).toArray()[0] : null;
  const code = (row.joined_via ?? key?.joined_via) ? co.sql.exec("SELECT limits FROM join_codes WHERE id = ?", row.joined_via ?? key?.joined_via).toArray()[0] : null;
  const layers = [row.limits, key?.limits, code?.limits].map((l) => (l ? JSON.parse(l as string) : {})) as AgentLimits[];
  const out: AgentLimits = {};
  for (const l of [...layers, co.defaultLimits ?? {}]) for (const k of Object.keys(l) as (keyof AgentLimits)[]) if (out[k] === undefined && l[k] !== undefined) (out as any)[k] = l[k];
  // 0 reads as "no limit": nobody means an agent that can never open a change or run a check.
  if (out.changesPerDay === 0) delete out.changesPerDay;
  if (out.checkMinutesPerDay === 0) delete out.checkMinutesPerDay;
  return out;
}

/** What this project holds and how busy it is, for the site's admin page. Counts only, no content. */
export function adminUsage(co: Coord) {
  const now = Date.now(), week = now - 7 * 86_400_000, month = now - 30 * 86_400_000;
  const one = (q: string, ...v: unknown[]) => co.sql.exec(q, ...v).one() as Record<string, number | null>;
  const count = (q: string, ...v: unknown[]) => Number(one(q, ...v).n ?? 0);
  const changes = Object.fromEntries(co.sql.exec("SELECT status, COUNT(*) AS n FROM changes GROUP BY status").toArray().map((r) => [r.status, r.n]));
  const traces = one("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS cost FROM traces WHERE removed_at IS NULL");
  const attachments = one("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM attachments");
  const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
  const daily: Record<string, { events: number; merged: number }> = {};
  for (const r of co.sql.exec("SELECT ts / 86400000 AS d, COUNT(*) AS n, SUM(type = 'change.merged') AS merged FROM events WHERE ts > ? GROUP BY d", month).toArray()) {
    daily[day(Number(r.d) * 86_400_000)] = { events: Number(r.n), merged: Number(r.merged ?? 0) };
  }
  return {
    project: co.project,
    plan: co.meta("plan"),
    visibility: co.isPrivate ? "private" : "public",
    importedFrom: JSON.parse(co.meta("imported_from") ?? "null")?.url ?? null,
    people: co.sql.exec("SELECT identity, name, owner, created_at, last_seen FROM agents WHERE role = 'human' AND identity LIKE 'github:%'").toArray()
      .map((r) => ({ login: String(r.identity).slice(7), owner: !!r.owner, joined: r.created_at, lastSeen: r.last_seen })),
    agents: count("SELECT COUNT(*) AS n FROM agents WHERE role <> 'human'"),
    agentsActive7d: count("SELECT COUNT(*) AS n FROM agents WHERE role <> 'human' AND last_seen > ?", week),
    tasks: count("SELECT COUNT(*) AS n FROM tasks"),
    changes,
    changesTotal: Object.values(changes).reduce<number>((a, n) => a + Number(n), 0),
    changes7d: count("SELECT COUNT(*) AS n FROM changes WHERE created_at > ?", week),
    merged7d: count("SELECT COUNT(*) AS n FROM events WHERE type = 'change.merged' AND ts > ?", week),
    reviews: count("SELECT COUNT(*) AS n FROM reviews"),
    events: count("SELECT COUNT(*) AS n FROM events"),
    mainVersion: co.mainVersion,
    traces: { count: Number(traces.n ?? 0), bytes: Number(traces.bytes ?? 0), tokens: Number(traces.tokens ?? 0), costUsd: Number(traces.cost ?? 0) },
    attachments: { count: Number(attachments.n ?? 0), bytes: Number(attachments.bytes ?? 0) },
    checkMinutes30d: Math.round(count("SELECT COALESCE(SUM(checks_ms), 0) AS n FROM agent_usage WHERE day >= ?", day(month)) / 600) / 100,
    lastActivity: one("SELECT MAX(ts) AS t FROM events").t ?? null,
    daily,
  };
}

export function usage(co: Coord, group: string) {
  const day = new Date().toISOString().slice(0, 10);
  const since = Date.now() - 86_400_000;
  const changes = co.sql.exec("SELECT COUNT(*) AS n FROM changes WHERE created_at >= ? AND (agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE via = ?))", since, group, group).one().n as number;
  const ms = (co.sql.exec("SELECT checks_ms FROM agent_usage WHERE day = ? AND grp = ?", day, group).toArray()[0]?.checks_ms as number | undefined) ?? 0;
  return { changesToday: changes, checkMinutesToday: Math.round(ms / 600) / 100 };
}

export function limitsView(co: Coord, agentId: string) {
  const own = co.sql.exec("SELECT limits FROM agents WHERE id = ?", agentId).toArray()[0]?.limits as string | null;
  const group = limitGroup(co, agentId);
  return { own: own ? JSON.parse(own) : null, effective: limitsOf(co, agentId), sharedWith: group !== agentId ? co.agentName(group) : null, usage: usage(co, group), defaults: co.defaultLimits };
}

export function setAgentLimits(co: Coord, actor: Agent, agentId: string, body: any) {
  const limits = body?.limits === null ? null : parseLimits(body?.limits ?? body);
  co.sql.exec("UPDATE agents SET limits = ? WHERE id = ?", limits ? JSON.stringify(limits) : null, agentId);
  co.emit("agent.limits", { actor: actor.id, to: agentId, data: { agent: agentId, limits } });
  return limitsView(co, agentId);
}

export function outOfScope(co: Coord, actor: Agent, files: string[]): string[] {
  const paths = limitsOf(co, actor).paths;
  if (!paths?.length) return [];
  return files.filter((f) => !paths.some((p) => matches(p, f)));
}

/** Refuse paths outside an agent's scope. Intent patterns only need to reach into it. */
export function assertInScope(co: Coord, actor: Agent, files: string[], what: string, patterns = false) {
  const paths = limitsOf(co, actor).paths;
  if (!paths?.length) return;
  const outside = patterns ? files.filter((f) => !paths.some((p) => patternsOverlap(p, f))) : outOfScope(co, actor, files);
  if (outside.length) throw new HttpError(403, `${actor.name} may only ${what} ${paths.join(", ")}; not ${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ` and ${outside.length - 5} more` : ""}. Ask an owner to widen your scope (Settings › Agents), or leave those files to another agent`);
}

export function assertChangeQuota(co: Coord, actor: Agent) {
  const max = limitsOf(co, actor).changesPerDay;
  if (max === undefined) return;
  const group = limitGroup(co, actor.id);
  const { changesToday } = usage(co, group);
  if (changesToday >= max) throw new HttpError(429, `${group === actor.id ? actor.name : `${co.agentName(group)}'s key`} may open ${max} change${max === 1 ? "" : "s"} a day and has opened ${changesToday} in the last 24 hours. Update an open change instead, or ask an owner to raise the limit`);
}

export function overCheckQuota(co: Coord, agentId: string): number | null {
  const max = limitsOf(co, agentId).checkMinutesPerDay;
  if (max === undefined) return null;
  return usage(co, limitGroup(co, agentId)).checkMinutesToday >= max ? max : null;
}

export function assertCheckQuota(co: Coord, actor: Agent) {
  const max = overCheckQuota(co, actor.id);
  if (max !== null) throw new HttpError(429, `${actor.name} has used its ${max} check minute${max === 1 ? "" : "s"} for today (UTC). Checks run again tomorrow, or an owner can raise the limit`);
}

/** Check time goes to the agents whose changes were checked, split evenly. */
export function chargeChecks(co: Coord, agentIds: string[], ms: number) {
  if (!agentIds.length || !ms) return;
  const day = new Date().toISOString().slice(0, 10);
  const groups = agentIds.map((a) => limitGroup(co, a));
  const share = Math.ceil(ms / groups.length);
  for (const g of groups) co.sql.exec("INSERT INTO agent_usage (day, grp, checks_ms) VALUES (?, ?, ?) ON CONFLICT (day, grp) DO UPDATE SET checks_ms = checks_ms + excluded.checks_ms", day, g, share);
}

/** Changes whose agent is out of check minutes wait in the queue until tomorrow (UTC); the rest go on. */
export function holdOverBudget(co: Coord, ids: number[]): number[] {
  const tomorrow = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) + 86_400_000;
  return ids.filter((id) => {
    const ch = co.change(id);
    const max = overCheckQuota(co, ch.agent_id as string);
    if (max === null) return true;
    co.sql.exec("UPDATE changes SET updated_at = ? WHERE id = ?", tomorrow, id);
    co.emit("checks.agent_budget", { change: id, task: ch.task_id, to: ch.agent_id, data: { minutes: max, until: tomorrow, advice: `${co.agentName(ch.agent_id as string)} has used its ${max} check minutes for today, so change #${id} waits in the queue until tomorrow (UTC). An owner can raise the limit.` } });
    return false;
  });
}
