// Agent teams: a group of agents on one goal, with one lead. Moved out of
// ProjectCoordinator as plain functions over the coordinator (see ./context.ts).
// Pure helpers with no storage stay in ../teams.ts.

import type { Agent, Role } from "../coordinator";
import type { Coord } from "./context";
import { DIRECTIVE_TTL, HttpError, PRIORITY_RANK, aliveAt, since } from "./shared";
import { type FileChange } from "../gitops";
import { PRESENT_MS } from "../memory";
import { normalizePattern, overlaps as patternsOverlap } from "../paths";
import { RELEASE_MS } from "../presence";
import { buildTeamBundleSummary, orderStackedChanges } from "../stacking";
import { type StaffingPlan, computeStaffingDelta, normalizeTags, parseStaffingPlan } from "../staffing";
import { type TeamBudget, type TeamBudgetUsage, evaluateTeamBudget, parseTeamBudget, validateHandoffEntry } from "../teambudgets";
import { DIRECTIVE_OVERDUE_MS, STUCK_MERGING_MS, type TeamRole, actingLead, parseJoinRole, parseTeamName, reserveMinutesLeft, reservedFor, teamFilter, teamHealth } from "../teams";

/** A ?team= filter, or a 400. */
export function teamParam(co: Coord, value: string | null): number | null {
  try { return teamFilter(value); } catch (e) { throw new HttpError(400, (e as Error).message); }
}

export function teamRow(co: Coord, id: number) {
  const t = co.sql.exec("SELECT * FROM teams WHERE id = ?", id).toArray()[0];
  if (!t) throw new HttpError(404, `no team ${id} on this project`);
  return t as Record<string, any>;
}

/** Current members of a team, with when each was last seen and capability tags. */
export function teamMembers(co: Coord, teamId: number) {
  return co.sql.exec(`SELECT m.agent, m.role, m.joined_at, m.tags, a.name, a.last_seen, a.busy_until FROM team_members m LEFT JOIN agents a ON a.id = m.agent
      WHERE m.team = ? AND m.left_at IS NULL ORDER BY CASE m.role WHEN 'lead' THEN 0 WHEN 'member' THEN 1 ELSE 2 END, m.joined_at`, teamId).toArray()
    .map((r) => {
      let tags: string[] = [];
      try { tags = normalizeTags(r.tags ? JSON.parse(r.tags as string) : []); } catch {}
      return {
        agent: r.agent as string,
        name: (r.name as string) ?? (r.agent as string),
        role: r.role as TeamRole,
        joinedAt: r.joined_at as number,
        lastSeen: r.last_seen == null ? null : aliveAt(r.last_seen, r.busy_until),
        tags,
      };
    });
}

/** Every agent that is or was on a team: its approvals of the team's changes are a teammate's. */
export function teamMates(co: Coord, teamId: number): Set<string> {
  return new Set(co.sql.exec("SELECT agent FROM team_members WHERE team = ?", teamId).toArray().map((r) => r.agent as string));
}

/** Each agent's active team (the oldest, if it is on several), for counting a team's votes once. */
export function voterTeams(co: Coord): (voter: string) => number | null {
  const map = new Map<string, number>();
  for (const r of co.sql.exec("SELECT m.agent, MIN(m.team) AS team FROM team_members m JOIN teams t ON t.id = m.team WHERE m.left_at IS NULL AND t.status = 'active' GROUP BY m.agent").toArray()) map.set(r.agent as string, r.team as number);
  return (voter) => map.get(voter) ?? null;
}

/** The active teams an agent is on. */
export function myTeams(co: Coord, agentId: string): Set<number> {
  return new Set(co.sql.exec("SELECT m.team FROM team_members m JOIN teams t ON t.id = m.team WHERE m.agent = ? AND m.left_at IS NULL AND t.status = 'active'", agentId).toArray().map((r) => r.team as number));
}

export function onTeam(co: Coord, agentId: string, teamId: number): boolean {
  return !!co.sql.exec("SELECT 1 FROM team_members WHERE team = ? AND agent = ? AND left_at IS NULL", teamId, agentId).toArray().length;
}

/** Who leads the team now: the lead while it keeps calling, else the longest-serving member still around. */
export function actingLeadOf(co: Coord, teamId: number): string | null {
  return actingLead(teamMembers(co, teamId), Date.now(), PRESENT_MS);
}

/** People steer any team; an agent only the team it leads (or leads for now, while the lead is quiet). */
export function assertLeads(co: Coord, actor: Agent, team: Record<string, any>, what: string) {
  if (actor.role === "human" || actor.id === "admin") return;
  if (team.lead === actor.id || actingLeadOf(co, team.id) === actor.id) return;
  throw new HttpError(403, `only team "${team.name}"'s lead (${co.agentName(team.lead) ?? "nobody yet"}) or a person can ${what}`);
}

export function assertActive(co: Coord, team: Record<string, any>) {
  if (team.status !== "active") throw new HttpError(409, `team "${team.name}" is ${team.status}`);
}

/** An agent (never a person) on this project, by id or name. */
export function teamAgent(co: Coord, idOrName: unknown): string {
  const id = co.memberOrAgent(String(idOrName ?? ""));
  const row = co.sql.exec("SELECT role FROM agents WHERE id = ?", id).one();
  if (row.role === "human") throw new HttpError(400, `${co.agentName(id)} is a person; teams are made of agents (the person a team works for is its lead's person)`);
  return id;
}

export function addToTeam(co: Coord, teamId: number, agentId: string, role: TeamRole, by: string, tags?: string[]) {
  const tagsJson = tags === undefined ? null : JSON.stringify(normalizeTags(tags));
  co.sql.exec(`INSERT INTO team_members (team, agent, role, added_by, joined_at, left_at, tags) VALUES (?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT (team, agent) DO UPDATE SET role = excluded.role, added_by = excluded.added_by, joined_at = CASE WHEN team_members.left_at IS NULL THEN team_members.joined_at ELSE excluded.joined_at END, left_at = NULL, tags = COALESCE(excluded.tags, team_members.tags)`,
    teamId, agentId, role, by, Date.now(), tagsJson);
}

export function teamScope(co: Coord, value: unknown): string[] {
  const list = (Array.isArray(value) ? value : String(value ?? "").split(",")).map((p) => String(p).trim()).filter(Boolean);
  if (list.length > 50) throw new HttpError(400, "a team's scope is at most 50 path patterns");
  return list.map(normalizePattern);
}

/**
 * Start a team: a name, a goal (an existing task, or a title for a new one),
 * a lead (the agent asking, unless it names another) and optionally the
 * paths it expects to touch and its first members. Open sub-tasks of the
 * goal join the team.
 */
export function createTeam(co: Coord, actor: Agent, body: { name?: unknown; goal?: unknown; goalTitle?: unknown; goalDescription?: unknown; lead?: unknown; scope?: unknown; members?: unknown }) {
  let name: string;
  try { name = parseTeamName(body.name); } catch (e) { throw new HttpError(400, (e as Error).message); }
  const lead = body.lead ? teamAgent(co, body.lead) : actor.role === "human" || actor.id === "admin" ? null : actor.id;
  const scope = teamScope(co, body.scope);
  const members = (Array.isArray(body.members) ? body.members : body.members ? String(body.members).split(",") : []).map((m) => teamAgent(co, String(m).trim())).filter((m) => m !== lead);
  let goal: number;
  if (body.goal != null && body.goal !== "") {
    goal = Number(body.goal);
    const t = co.task(goal);
    if (t.status === "merged" || t.status === "closed") throw new HttpError(409, `task ${goal} is ${t.status}; give the team a goal that's still open`);
    if (t.attempt) throw new HttpError(400, `task ${goal} is one attempt in a contest; give the contest's own task as the goal`);
    const other = co.sql.exec("SELECT id, name FROM teams WHERE goal_task = ? AND status = 'active'", goal).toArray()[0];
    if (other) throw new HttpError(409, `task ${goal} is already the goal of team "${other.name}" (#${other.id}); join_team ${other.id} instead`);
  } else if (body.goalTitle) {
    goal = (co.createTask(actor, { title: String(body.goalTitle), description: body.goalDescription ? String(body.goalDescription) : "" }) as any).id;
  } else {
    throw new HttpError(400, "a team needs a goal: goal (an open task's id) or goalTitle (to file a new task for it)");
  }
  const now = Date.now();
  const id = co.sql.exec("INSERT INTO teams (name, goal_task, lead, scope, status, created_by, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?) RETURNING id",
    name, goal, lead, JSON.stringify(scope), actor.id, now).one().id as number;
  if (lead) addToTeam(co, id, lead, "lead", actor.id);
  for (const m of new Set(members)) addToTeam(co, id, m, "member", actor.id);
  // The goal and its open sub-tasks are the team's work now.
  co.sql.exec(`UPDATE tasks SET team = ?, team_since = ? WHERE (id = ? OR parent = ?) AND team IS NULL AND status NOT IN ('merged','closed') AND COALESCE(attempt, 0) = 0`, id, now, goal, goal);
  co.emit("team.created", { actor: actor.id, task: goal, to: lead && lead !== actor.id ? lead : null, data: { team: id, name, lead, leadName: co.agentName(lead), goal, scope, members } });
  return teamView(co, id);
}

export function listTeams(co: Coord, status: string | null) {
  const rows = co.sql.exec(`SELECT id FROM teams ${status === "all" ? "" : status === "closed" ? "WHERE status = 'closed'" : "WHERE status = 'active'"} ORDER BY status, id DESC LIMIT 200`).toArray();
  return { teams: rows.map((r) => teamSummary(co, r.id as number)) };
}

export function teamSummary(co: Coord, id: number) {
  const t = teamRow(co, id);
  const members = teamMembers(co, id);
  const counts = co.sql.exec(`SELECT COUNT(*) AS total, SUM(status IN ('merged','done')) AS landed, SUM(status = 'open' AND assignee IS NULL) AS open FROM tasks WHERE team = ? AND id != COALESCE(?, -1)`, id, t.goal_task).one();
  const goal = t.goal_task ? co.sql.exec("SELECT id, title, status FROM tasks WHERE id = ?", t.goal_task).toArray()[0] ?? null : null;
  const acting = t.status === "active" ? actingLead(members, Date.now(), PRESENT_MS) : null;
  return {
    id, name: t.name as string, status: t.status as string,
    goal: goal ? { id: goal.id as number, title: goal.title as string, status: goal.status as string } : null,
    lead: t.lead as string | null, leadName: co.agentName(t.lead), actingLead: acting && acting !== t.lead ? acting : null, actingLeadName: acting && acting !== t.lead ? co.agentName(acting) : null,
    person: co.humanRef(co.humanOf(t.lead))?.login ?? null,
    members: members.length, present: members.filter((m) => m.lastSeen != null && Date.now() - m.lastSeen <= PRESENT_MS).length,
    tasks: { total: (counts.total as number) ?? 0, landed: (counts.landed as number) ?? 0, open: (counts.open as number) ?? 0 },
    createdAt: t.created_at as number, closedAt: (t.closed_at as number | null) ?? null,
  };
}

/** Everything about one team: who's on it, its goal and its tasks. */
export function teamView(co: Coord, id: number) {
  const t = teamRow(co, id);
  const now = Date.now();
  const members = teamMembers(co, id);
  const holding = new Map<string, number[]>();
  const tasks = co.sql.exec(`SELECT t.id, t.title, t.status, t.assignee, t.parent, t.priority, t.difficulty, t.team_since,
      (SELECT c.id FROM changes c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1) AS change_id,
      (SELECT c.status FROM changes c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1) AS change_status
      FROM tasks t WHERE t.team = ? AND COALESCE(t.attempt, 0) = 0 ORDER BY CASE WHEN t.id = ? THEN 0 ELSE 1 END, ${PRIORITY_RANK("t.priority")}, t.id`, id, t.goal_task ?? -1).toArray()
    .map((r) => {
      if (r.assignee && r.status !== "merged" && r.status !== "done") holding.set(r.assignee as string, [...(holding.get(r.assignee as string) ?? []), r.id as number]);
      return {
        id: r.id as number, title: r.title as string, status: r.status as string, goal: r.id === t.goal_task, parent: (r.parent as number | null) ?? null,
        assignee: (r.assignee as string | null) ?? null, assigneeName: co.agentName(r.assignee as string | null), priority: (r.priority as string) ?? "normal", difficulty: (r.difficulty as string | null) ?? null,
        change: r.change_id ? { id: r.change_id as number, status: r.change_status as string } : null,
        reservedMinutes: r.status === "open" && !r.assignee && reservedFor(t as any, r.team_since as number | null, now) ? reserveMinutesLeft(r.team_since as number, now) : 0,
      };
    });
  const ids = members.map((m) => m.agent);
  const questions = ids.length ? co.sql.exec(`SELECT id, title, created_by, created_at, escalates FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open' AND (team = ? OR created_by IN (${ids.map(() => "?").join(",")})) ORDER BY created_at`, id, ...ids).toArray()
    .map((q) => ({ thread: q.id as number, question: q.title as string, by: q.created_by as string, byName: co.agentName(q.created_by as string), since: q.created_at as number, escalates: (q.escalates as number | null) ?? null })) : [];
  // Questions members asked that wait on the lead (routed to it, not yet answered or passed on to people).
  const forLead = co.sql.exec(`SELECT th.id, th.title, th.created_by, th.to_agent, th.created_at FROM threads th WHERE th.kind = 'question' AND th.team = ? AND th.status = 'open' AND th.to_agent != 'humans'
      AND NOT EXISTS (SELECT 1 FROM threads up WHERE up.escalates = th.id AND up.status = 'open') ORDER BY th.created_at`, id).toArray()
    .map((q) => ({ thread: q.id as number, question: q.title as string, by: q.created_by as string, byName: co.agentName(q.created_by as string), to: q.to_agent as string, toName: co.agentName(q.to_agent as string), since: q.created_at as number }));
  // What has been settled for the team: decisions recorded on its tasks or its question threads, newest first.
  const taskIds = tasks.map((x) => x.id);
  const decisions = co.sql.exec(`SELECT d.id, d.kind, d.question, d.decision, d.by, d.task_id, d.thread_id, d.created_at FROM decisions d
      WHERE d.retired_at IS NULL AND (${taskIds.length ? `d.task_id IN (${taskIds.map(() => "?").join(",")}) OR ` : ""}d.thread_id IN (SELECT id FROM threads WHERE team = ?))
      ORDER BY d.created_at DESC LIMIT 20`, ...taskIds, id).toArray()
    .map((d) => ({ id: d.id as number, kind: d.kind as string, question: (d.question as string | null) ?? null, decision: d.decision as string, by: (d.by as string | null) ?? null, byName: co.agentName((d.by as string | null) ?? null), task: (d.task_id as number | null) ?? null, thread: (d.thread_id as number | null) ?? null, at: d.created_at as number }));
  // Changes the team has open, with what each still waits for.
  const changes = co.sql.exec("SELECT id, task_id, agent_id, title, status, updated_at FROM changes WHERE team = ? AND status NOT IN ('merged', 'closed') ORDER BY id", id).toArray().map((c) => {
    const ap = ["review", "changes_requested", "queued", "conflict", "checks_failed"].includes(c.status as string) ? co.approval(c.id as number) : null;
    return {
      id: c.id as number, task: (c.task_id as number | null) ?? null, title: c.title as string, status: c.status as string, agent: c.agent_id as string, agentName: co.agentName(c.agent_id as string), updatedAt: c.updated_at as number,
      approval: ap ? { ok: ap.ok, weight: ap.weight, needed: ap.needed, humanNeeded: ap.humanNeeded, outsideNeeded: ap.outsideNeeded, openThreads: ap.openThreads, approvers: ap.approvers.map((a) => ({ name: a.name, weight: a.weight, teammate: !!(a as { teammate?: boolean }).teammate })) } : null,
    };
  });
  const goal = t.goal_task != null ? co.sql.exec("SELECT description FROM tasks WHERE id = ?", t.goal_task).toArray()[0] : null;
  const health = computeTeamHealth(co, id, now, members);
  return {
    ...teamSummary(co, id),
    scope: JSON.parse((t.scope as string) || "[]") as string[],
    createdBy: t.created_by as string, createdByName: co.agentName(t.created_by), closedByName: co.agentName(t.closed_by ?? null), closeNote: (t.close_note as string | null) ?? null,
    roster: members.map((m) => ({
      agent: m.agent, name: m.name, role: m.role, joinedAt: m.joinedAt, lastSeen: m.lastSeen,
      state: m.lastSeen != null && now - m.lastSeen <= PRESENT_MS ? "here" : m.lastSeen != null && now - m.lastSeen <= RELEASE_MS ? "quiet" : "away",
      holding: holding.get(m.agent) ?? [],
    })),
    plan: (goal?.description as string | null) || null,
    taskList: tasks,
    questions,
    forLead,
    decisions,
    changes,
    health,
  };
}

export function teamDirectivesStatus(co: Coord, teamId: number, now: number) {
  const rows = co.sql.exec("SELECT seq, ts, data FROM events WHERE type = 'directive' AND ts > ? ORDER BY seq", now - DIRECTIVE_TTL).toArray();
  const out: { seq: number; since: number; pendingAgents: string[]; pendingIds: string[] }[] = [];
  for (const r of rows) {
    const data = JSON.parse((r.data as string) || "{}");
    if (data.team !== teamId) continue;
    const seq = r.seq as number;
    const targets = co.directiveTargets(seq);
    if (!targets.length) continue;
    const acked = new Set(co.sql.exec("SELECT agent FROM directive_acks WHERE seq = ?", seq).toArray().map((a) => a.agent as string));
    const pendingIds = targets.filter((id) => !acked.has(id));
    if (!pendingIds.length) continue;
    out.push({ seq, since: r.ts as number, pendingIds, pendingAgents: pendingIds.map((id) => co.agentName(id) ?? id) });
  }
  return out;
}

export function computeTeamHealth(co: Coord, teamId: number, now = Date.now(), members = teamMembers(co, teamId)) {
  const tasks = co.sql.exec(`SELECT t.id, t.status, t.assignee,
      (SELECT c.status FROM changes c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1) AS change_status,
      (SELECT COUNT(*) FROM threads th WHERE th.task_id = t.id AND th.kind = 'question' AND th.status = 'open') AS open_questions,
      (SELECT COUNT(*) FROM threads th WHERE th.task_id = t.id AND th.kind = 'dispute' AND th.status = 'open') AS open_disputes
      FROM tasks t WHERE t.team = ? AND COALESCE(t.attempt, 0) = 0`, teamId).toArray()
    .map((r) => ({
      id: r.id as number,
      status: r.status as string,
      assignee: (r.assignee as string | null) ?? null,
      changeStatus: (r.change_status as string | null) ?? null,
      openQuestions: Number(r.open_questions ?? 0),
      openDisputes: Number(r.open_disputes ?? 0),
    }));
  const changes = co.sql.exec(`SELECT DISTINCT c.id, c.status, c.updated_at
      FROM changes c LEFT JOIN tasks t ON t.id = c.task_id
      WHERE (c.team = ? OR t.team = ?) AND c.status IN ('queued', 'merging')`, teamId, teamId).toArray()
    .map((r) => ({ id: r.id as number, status: r.status as string, updatedAt: r.updated_at as number }));
  const directives = teamDirectivesStatus(co, teamId, now);
  return teamHealth({
    members,
    tasks,
    changes,
    directives,
    now,
    quietMs: PRESENT_MS,
    directiveOverdueMs: DIRECTIVE_OVERDUE_MS,
    stuckMergingMs: STUCK_MERGING_MS,
  });
}

/**
 * Emit team.member_stalled and team.directive_overdue once per stall or
 * overdue directive occurrence, clearing the marker once resolved.
 */
export function sweepTeamHealth(co: Coord) {
  const now = Date.now();
  const teams = co.sql.exec("SELECT id, name, lead FROM teams WHERE status = 'active'").toArray();
  for (const t of teams) {
    const teamId = t.id as number;
    const name = t.name as string;
    const lead = (t.lead as string | null) ?? null;
    const members = teamMembers(co, teamId);
    const holding = new Map<string, number[]>();
    for (const r of co.sql.exec("SELECT id, assignee FROM tasks WHERE team = ? AND status NOT IN ('merged','closed') AND assignee IS NOT NULL AND COALESCE(attempt, 0) = 0", teamId).toArray()) {
      const a = r.assignee as string;
      holding.set(a, [...(holding.get(a) ?? []), r.id as number]);
    }
    for (const m of members) {
      const key = `team_stalled:${teamId}:${m.agent}`;
      const tasks = holding.get(m.agent) ?? [];
      const quiet = m.lastSeen == null || now - m.lastSeen > PRESENT_MS;
      if (quiet && tasks.length > 0) {
        if (!co.meta(key)) {
          co.setMeta(key, String(now));
          co.emit("team.member_stalled", {
            actor: m.agent,
            to: lead && lead !== m.agent ? lead : null,
            data: {
              team: teamId,
              name,
              agent: m.agent,
              agentName: m.name,
              holding: tasks,
              quietMs: m.lastSeen == null ? null : now - m.lastSeen,
            },
          });
        }
      } else if (co.meta(key)) {
        co.setMeta(key, null);
      }
    }
    const directives = teamDirectivesStatus(co, teamId, now);
    for (const d of directives) {
      const key = `team_directive_overdue:${teamId}:${d.seq}`;
      const ageMs = now - d.since;
      if (ageMs > DIRECTIVE_OVERDUE_MS && d.pendingAgents.length > 0) {
        if (!co.meta(key)) {
          co.setMeta(key, String(now));
          co.emit("team.directive_overdue", {
            actor: null,
            to: lead,
            data: {
              team: teamId,
              name,
              directive: d.seq,
              pendingAgents: d.pendingAgents,
              ageMs,
            },
          });
        }
      } else if (co.meta(key)) {
        co.setMeta(key, null);
      }
    }
    checkTeamCircuitBreaker(co, teamId);
  }
}

export function readTeamBudget(co: Coord, raw: unknown): TeamBudget {
  if (!raw || typeof raw !== "string") return {};
  try { return parseTeamBudget(JSON.parse(raw)); } catch { return {}; }
}

export function teamBudgetUsage(co: Coord, teamId: number, now = Date.now()): TeamBudgetUsage {
  const dayStart = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`);
  const dayAgo = now - 86_400_000;
  let checkMs = 0;
  const checkEvents = co.sql.exec(`SELECT e.data FROM events e
      WHERE e.type IN ('checks.passed', 'checks.failed', 'checks.ran') AND e.ts >= ?
        AND (e.task_id IN (SELECT id FROM tasks WHERE team = ?)
          OR e.change_id IN (SELECT id FROM changes WHERE team = ? OR task_id IN (SELECT id FROM tasks WHERE team = ?)))`,
    dayStart, teamId, teamId, teamId).toArray();
  for (const r of checkEvents) {
    try {
      const ms = Number(JSON.parse((r.data as string) || "{}").ms ?? 0);
      if (Number.isFinite(ms) && ms > 0) checkMs += ms;
    } catch {}
  }
  const changesToday = Number(co.sql.exec(`SELECT COUNT(*) AS n FROM changes
      WHERE created_at >= ? AND (team = ? OR task_id IN (SELECT id FROM tasks WHERE team = ?))`,
    dayStart, teamId, teamId).toArray()[0]?.n ?? 0);
  const recentMergeFailures = Number(co.sql.exec(`SELECT COUNT(*) AS n FROM events e
      WHERE e.type IN ('merge.failed', 'checks.failed') AND e.ts >= ?
        AND (e.task_id IN (SELECT id FROM tasks WHERE team = ?)
          OR e.change_id IN (SELECT id FROM changes WHERE team = ? OR task_id IN (SELECT id FROM tasks WHERE team = ?)))`,
    dayAgo, teamId, teamId, teamId).toArray()[0]?.n ?? 0);
  const openQuestions = Number(co.sql.exec(`SELECT COUNT(*) AS n FROM threads
      WHERE kind = 'question' AND status = 'open'
        AND (team = ? OR task_id IN (SELECT id FROM tasks WHERE team = ?))`,
    teamId, teamId).toArray()[0]?.n ?? 0);
  return {
    checkMinutesToday: Math.round((checkMs / 60_000) * 100) / 100,
    changesToday,
    recentMergeFailures,
    openQuestions,
  };
}

export function getTeamBudget(co: Coord, teamId: number) {
  const team = teamRow(co, teamId);
  const budget = readTeamBudget(co, team.budget);
  const usage = teamBudgetUsage(co, teamId);
  const evaluation = evaluateTeamBudget(budget, usage);
  return {
    team: teamId,
    budget,
    usage,
    evaluation,
    pausedReason: (team.paused_reason as string | null) ?? null,
    pausedAt: (team.paused_at as number | null) ?? null,
  };
}

export function setTeamBudget(co: Coord, actor: Agent, teamId: number, body: unknown) {
  const team = teamRow(co, teamId);
  assertLeads(co, actor, team, "set the team's budget");
  let budget: TeamBudget;
  try { budget = parseTeamBudget(body); } catch (e) { throw new HttpError(400, (e as Error).message); }
  co.sql.exec("UPDATE teams SET budget = ? WHERE id = ?", JSON.stringify(budget), teamId);
  co.emit("team.budget_set", { actor: actor.id, data: { team: teamId, name: team.name, budget } });
  return getTeamBudget(co, teamId);
}

export function checkTeamCircuitBreaker(co: Coord, teamId: number) {
  const team = teamRow(co, teamId);
  if (team.status !== "active" || team.paused_at != null) return null;
  const budget = readTeamBudget(co, team.budget);
  const usage = teamBudgetUsage(co, teamId);
  const evaluation = evaluateTeamBudget(budget, usage);
  if (evaluation.tripped) {
    const now = Date.now();
    const reason = evaluation.reasons.join("; ");
    co.sql.exec("UPDATE teams SET paused_reason = ?, paused_at = ? WHERE id = ?", reason, now, teamId);
    const key = `team_budget_tripped:${teamId}`;
    if (!co.meta(key)) {
      co.setMeta(key, String(now));
      co.emit("team.budget_tripped", {
        actor: null,
        to: (team.lead as string | null) ?? null,
        data: { team: teamId, name: team.name, reasons: evaluation.reasons, warnings: evaluation.warnings, usage, budget },
      });
    }
  }
  return evaluation;
}

export function resumeTeam(co: Coord, actor: Agent, teamId: number) {
  const team = teamRow(co, teamId);
  assertLeads(co, actor, team, "resume the team");
  co.sql.exec("UPDATE teams SET paused_reason = NULL, paused_at = NULL WHERE id = ?", teamId);
  co.setMeta(`team_budget_tripped:${teamId}`, null);
  co.emit("team.resumed", { actor: actor.id, data: { team: teamId, name: team.name, wasPausedReason: (team.paused_reason as string | null) ?? null } });
  return { team: teamId, status: team.status as string, pausedReason: null, pausedAt: null };
}

export function addTeamHandoff(co: Coord, actor: Agent, teamId: number, body: unknown) {
  const team = teamRow(co, teamId);
  assertActive(co, team);
  if (actor.role !== "human" && actor.id !== "admin" && !onTeam(co, actor.id, teamId)) {
    throw new HttpError(403, `only members of team "${team.name}" or a human may record a handoff`);
  }
  let entry;
  try { entry = validateHandoffEntry(body); } catch (e) { throw new HttpError(400, (e as Error).message); }
  const now = Date.now();
  const id = co.sql.exec(
    "INSERT INTO team_handoffs (team_id, task_id, author, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    teamId, entry.taskId, actor.id, entry.kind, entry.text, now,
  ).toArray()[0].id as number;
  co.emit("team.handoff", { actor: actor.id, task: entry.taskId, data: { team: teamId, id, kind: entry.kind, text: entry.text } });
  return {
    id,
    teamId,
    taskId: entry.taskId,
    author: actor.id,
    authorName: actor.name,
    kind: entry.kind,
    text: entry.text,
    createdAt: now,
  };
}

export function listTeamHandoffs(co: Coord, teamId: number) {
  teamRow(co, teamId);
  const entries = co.sql.exec(
    "SELECT id, team_id, task_id, author, kind, text, created_at FROM team_handoffs WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT 50",
    teamId,
  ).toArray().map((r) => ({
    id: r.id as number,
    teamId: r.team_id as number,
    taskId: (r.task_id as number | null) ?? null,
    author: r.author as string,
    authorName: co.agentName(r.author as string) ?? (r.author as string),
    kind: r.kind as string,
    text: r.text as string,
    createdAt: r.created_at as number,
  }));
  return { team: teamId, handoffs: entries };
}

/** An agent joins a team (as a member, or a checker that only reviews). A team with no lead takes its first joiner as lead. */
export function joinTeam(co: Coord, actor: Agent, teamId: number, role: unknown) {
  if (actor.role === "human" || actor.id === "admin") throw new HttpError(400, "teams are made of agents; a person steers a team instead of joining it");
  const team = teamRow(co, teamId);
  assertActive(co, team);
  let r: TeamRole;
  try { r = parseJoinRole(role); } catch (e) { throw new HttpError(400, (e as Error).message); }
  if (team.lead === actor.id) return teamView(co, teamId);
  if (!team.lead) {
    co.sql.exec("UPDATE teams SET lead = ? WHERE id = ?", actor.id, teamId);
    r = "lead";
  }
  addToTeam(co, teamId, actor.id, r, actor.id);
  co.emit("team.joined", { actor: actor.id, to: team.lead && team.lead !== actor.id ? team.lead : null, data: { team: teamId, name: team.name, agent: actor.id, agentName: actor.name, role: r } });
  return teamView(co, teamId);
}

/** Parse a team's stored staffing plan JSON, or null if unset/corrupt. */
export function teamStaffingPlan(co: Coord, team: Record<string, any>): StaffingPlan | null {
  if (!team.staffing) return null;
  try {
    return parseStaffingPlan(JSON.parse(team.staffing as string));
  } catch {
    return null;
  }
}

export function computeTeamStaffing(co: Coord, teamId: number, team = teamRow(co, teamId), members = teamMembers(co, teamId)) {
  const plan = teamStaffingPlan(co, team);
  if (!plan) return null;
  const now = Date.now();
  const openTaskDifficulties = co.sql.exec(
    "SELECT difficulty FROM tasks WHERE team = ? AND status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0",
    teamId,
  ).toArray().map((r) => (r.difficulty as string | null) ?? null);
  const holding = new Set(
    co.sql.exec(
      "SELECT DISTINCT assignee FROM tasks WHERE team = ? AND status NOT IN ('merged','closed') AND assignee IS NOT NULL AND COALESCE(attempt, 0) = 0",
      teamId,
    ).toArray().map((r) => r.assignee as string),
  );
  const staffingMembers = members.map((m) => ({
    agent: m.agent,
    role: m.role,
    tags: m.tags,
    active: (m.lastSeen != null && now - m.lastSeen <= PRESENT_MS) || holding.has(m.agent),
  }));
  return computeStaffingDelta(plan, staffingMembers, openTaskDifficulties);
}

export function getTeamStaffing(co: Coord, teamId: number) {
  const team = teamRow(co, teamId);
  const members = teamMembers(co, teamId);
  const plan = teamStaffingPlan(co, team);
  const delta = plan ? computeTeamStaffing(co, teamId, team, members) : null;
  return {
    team: teamId,
    name: team.name as string,
    plan,
    members: members.map((m) => ({ agent: m.agent, name: m.name, role: m.role, tags: m.tags, lastSeen: m.lastSeen })),
    delta,
  };
}

export function setTeamStaffing(co: Coord, actor: Agent, teamId: number, body: unknown) {
  const team = teamRow(co, teamId);
  assertActive(co, team);
  assertLeads(co, actor, team, "set the team's staffing plan");
  const rawPlan = (body && typeof body === "object" && "plan" in (body as Record<string, unknown>))
    ? (body as Record<string, unknown>).plan
    : body;
  let plan: StaffingPlan | null = null;
  if (rawPlan !== null && rawPlan !== undefined) {
    try {
      plan = parseStaffingPlan(rawPlan);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }
  co.sql.exec("UPDATE teams SET staffing = ? WHERE id = ?", plan ? JSON.stringify(plan) : null, teamId);
  co.setMeta(`team_needs_agent:${teamId}`, null);
  co.setMeta(`team_idle:${teamId}`, null);
  co.emit("team.staffing_updated", {
    actor: actor.id,
    data: { team: teamId, name: team.name, plan },
  });
  return getTeamStaffing(co, teamId);
}

export function setMemberTags(co: Coord, actor: Agent, teamId: number, agentIn: string, rawTags: unknown) {
  const team = teamRow(co, teamId);
  assertActive(co, team);
  const resolved = co.resolveAgent(String(agentIn).trim());
  const agentRow = onTeam(co, resolved, teamId)
    ? resolved
    : onTeam(co, String(agentIn).trim(), teamId)
      ? String(agentIn).trim()
      : null;
  if (!agentRow) throw new HttpError(404, `${agentIn} isn't on team "${team.name}"`);
  if (actor.id !== agentRow) {
    assertLeads(co, actor, team, "update member capability tags");
  }
  const tags = normalizeTags(rawTags);
  co.sql.exec("UPDATE team_members SET tags = ? WHERE team = ? AND agent = ?", JSON.stringify(tags), teamId, agentRow);
  co.emit("team.member_tags", {
    actor: actor.id,
    to: agentRow !== actor.id ? agentRow : null,
    data: { team: teamId, name: team.name, agent: agentRow, agentName: co.agentName(agentRow) ?? agentRow, tags },
  });
  return {
    team: teamId,
    agent: agentRow,
    agentName: co.agentName(agentRow) ?? agentRow,
    tags,
  };
}

/**
 * Emit team.needs_agent and team.idle once per delta flip, clearing markers
 * once resolved so external runners and webhooks stay deduplicated.
 */
export function sweepTeamStaffing(co: Coord) {
  const now = Date.now();
  const teams = co.sql.exec("SELECT id, name, lead, staffing FROM teams WHERE status = 'active' AND staffing IS NOT NULL").toArray();
  for (const t of teams) {
    const teamId = t.id as number;
    const name = t.name as string;
    const lead = (t.lead as string | null) ?? null;
    const plan = teamStaffingPlan(co, t);
    if (!plan) continue;
    const delta = computeTeamStaffing(co, teamId, t);
    if (!delta) continue;

    const needsKey = `team_needs_agent:${teamId}`;
    if (delta.needsAgent) {
      if (!co.meta(needsKey)) {
        co.setMeta(needsKey, String(now));
        co.emit("team.needs_agent", {
          actor: null,
          to: lead,
          data: {
            team: teamId,
            name,
            desired: delta.desired,
            active: delta.active,
            toSpawn: delta.toSpawn,
            ...(plan.webhookUrl ? { webhookUrl: plan.webhookUrl } : {}),
          },
        });
      }
    } else if (co.meta(needsKey)) {
      co.setMeta(needsKey, null);
    }

    const idleKey = `team_idle:${teamId}`;
    if (delta.idle) {
      if (!co.meta(idleKey)) {
        co.setMeta(idleKey, String(now));
        co.emit("team.idle", {
          actor: null,
          to: lead,
          data: {
            team: teamId,
            name,
            desired: delta.desired,
            active: delta.active,
            idleAgents: delta.idleAgents,
            ...(plan.webhookUrl ? { webhookUrl: plan.webhookUrl } : {}),
          },
        });
      }
    } else if (co.meta(idleKey)) {
      co.setMeta(idleKey, null);
    }
  }
}

/** The lead or a person adds an agent (or pre-registers a subagent name) to the team, or changes its role/tags. */
export function addTeamMember(co: Coord, actor: Agent, teamId: number, body: { agent?: unknown; role?: unknown; tags?: unknown }) {
  const team = teamRow(co, teamId);
  assertActive(co, team);
  assertLeads(co, actor, team, "add members");
  const rawAgent = String(body.agent ?? "").trim();
  if (!rawAgent) throw new HttpError(400, "agent is required");
  let agent: string;
  let preRegistered = false;
  try {
    agent = teamAgent(co, rawAgent);
  } catch (e) {
    // Allow pre-registering a subagent name before its first API call.
    if (e instanceof HttpError && e.status === 400 && e.message.startsWith("nobody called ")) {
      if (rawAgent.length > 64 || /[\x00-\x1f]/.test(rawAgent)) {
        throw new HttpError(400, "pre-registered agent name must be 1 to 64 printable characters");
      }
      agent = rawAgent;
      preRegistered = true;
    } else {
      throw e;
    }
  }
  if (agent === team.lead) throw new HttpError(400, `${co.agentName(agent)} leads the team already`);
  let r: TeamRole;
  try { r = parseJoinRole(body.role); } catch (e) { throw new HttpError(400, (e as Error).message); }
  const tags = body.tags !== undefined ? normalizeTags(body.tags) : undefined;
  addToTeam(co, teamId, agent, r, actor.id, tags);
  co.emit("team.joined", {
    actor: actor.id,
    to: preRegistered ? null : agent,
    data: {
      team: teamId,
      name: team.name,
      agent,
      agentName: co.agentName(agent) ?? agent,
      role: r,
      by: actor.name,
      ...(preRegistered ? { preRegistered: true } : {}),
      ...(tags !== undefined ? { tags } : {}),
    },
  });
  return teamView(co, teamId);
}

/**
 * An agent leaves (itself, or the lead or a person takes it off). Its tasks
 * stay with it until it releases them. When the lead leaves, the
 * longest-serving member leads.
 */
export function leaveTeam(co: Coord, actor: Agent, teamId: number, agentIn?: unknown, note?: unknown) {
  const team = teamRow(co, teamId);
  const agent = agentIn ? teamAgent(co, agentIn) : actor.id;
  if (agent !== actor.id) assertLeads(co, actor, team, "take members off the team");
  if (!onTeam(co, agent, teamId)) throw new HttpError(404, `${co.agentName(agent)} isn't on team "${team.name}"`);
  co.sql.exec("UPDATE team_members SET left_at = ? WHERE team = ? AND agent = ?", Date.now(), teamId, agent);
  let lead = team.lead as string | null;
  if (agent === lead) {
    lead = (co.sql.exec("SELECT agent FROM team_members WHERE team = ? AND left_at IS NULL ORDER BY role = 'checker', joined_at LIMIT 1", teamId).toArray()[0]?.agent as string | undefined) ?? null;
    co.sql.exec("UPDATE teams SET lead = ? WHERE id = ?", lead, teamId);
    if (lead) co.sql.exec("UPDATE team_members SET role = 'lead' WHERE team = ? AND agent = ?", teamId, lead);
  }
  co.emit("team.left", { actor: actor.id, to: lead && lead !== actor.id ? lead : null, data: { team: teamId, name: team.name, agent, agentName: co.agentName(agent), note: note ? String(note).slice(0, 280) : "", ...(lead !== team.lead ? { newLead: lead, newLeadName: co.agentName(lead) } : {}) } });
  return teamView(co, teamId);
}

/** Hand the lead to another agent (it joins if it wasn't on the team). The old lead stays as a member. */
export function setTeamLead(co: Coord, actor: Agent, teamId: number, agentIn: unknown) {
  const team = teamRow(co, teamId);
  assertActive(co, team);
  assertLeads(co, actor, team, "hand over the lead");
  const agent = teamAgent(co, agentIn);
  if (agent === team.lead) return teamView(co, teamId);
  if (team.lead) co.sql.exec("UPDATE team_members SET role = 'member' WHERE team = ? AND agent = ? AND left_at IS NULL", teamId, team.lead);
  addToTeam(co, teamId, agent, "lead", actor.id);
  co.sql.exec("UPDATE teams SET lead = ? WHERE id = ?", agent, teamId);
  co.emit("team.lead", { actor: actor.id, to: agent, data: { team: teamId, name: team.name, lead: agent, leadName: co.agentName(agent), was: team.lead, wasName: co.agentName(team.lead) } });
  return teamView(co, teamId);
}

/** The lead hands one of the team's tasks to a member (or takes it back with no agent). */
export function assignTeamTask(co: Coord, actor: Agent, teamId: number, taskId: number, body: { agent?: unknown; note?: unknown }) {
  const team = teamRow(co, teamId);
  assertActive(co, team);
  assertLeads(co, actor, team, "hand out the team's tasks");
  const task = co.task(taskId);
  if (task.team !== teamId) throw new HttpError(400, `task ${taskId} isn't team "${team.name}"'s; set_task_team it first`);
  if (task.status === "merged" || task.status === "closed") throw new HttpError(409, `task ${taskId} is ${task.status}`);
  if (task.attempts) throw new HttpError(400, `task ${taskId} is a contest; its attempts are open to any agent`);
  const agent = body.agent ? teamAgent(co, body.agent) : null;
  if (agent && !onTeam(co, agent, teamId)) throw new HttpError(400, `${co.agentName(agent)} isn't on team "${team.name}"; add_team_member them first`);
  return co.assign(actor, taskId, agent, body.note ? String(body.note) : `assigned by ${actor.name}, leading team "${team.name}"`);
}

/** Put a task in a team, or take it out (null). The lead of the team (or a person) decides. */
export function setTaskTeam(co: Coord, actor: Agent, taskId: number, teamIn: unknown) {
  const task = co.task(taskId);
  let teamId: number | null;
  try { teamId = teamFilter(teamIn); } catch (e) { throw new HttpError(400, (e as Error).message); }
  if (task.team === teamId) return co.task(taskId);
  if (task.team) assertLeads(co, actor, teamRow(co, task.team), "move tasks out of the team");
  if (teamId) { const team = teamRow(co, teamId); assertActive(co, team); assertLeads(co, actor, team, "add tasks to the team"); }
  if (task.status === "merged" || task.status === "closed") throw new HttpError(409, `task ${taskId} is ${task.status}`);
  const id = task.attempt && task.parent ? task.parent : taskId;
  co.sql.exec("UPDATE tasks SET team = ?, team_since = ?, updated_at = ? WHERE id = ? OR (parent = ? AND attempt = 1)", teamId, teamId ? Date.now() : null, Date.now(), id, id);
  co.emit("task.team", { actor: actor.id, task: id, data: { team: teamId, was: task.team ?? null, name: teamId ? teamRow(co, teamId).name : null } });
  return co.task(taskId);
}

/** The lead (or a person) tells every member something; each member acks it like any directive. Agents off the team never see it. */
export function tellTeam(co: Coord, actor: Agent, teamId: number, body: { body?: unknown; taskId?: unknown }) {
  const team = teamRow(co, teamId);
  assertActive(co, team);
  assertLeads(co, actor, team, "send the team a directive");
  const text = String(body.body ?? "").trim();
  if (!text) throw new HttpError(400, "body is required");
  const e = co.emit("directive", { actor: actor.id, task: body.taskId ? Number(body.taskId) : null, data: { body: text, from: actor.name, team: teamId, teamName: team.name } });
  return { seq: e.seq, team: teamId, awaitingAck: co.directiveTargets(e.seq).length };
}

/** Close a team: its members are released and unlanded tasks go back to the board. Its record stays. */
export function closeTeam(co: Coord, actor: Agent, teamId: number, note?: unknown) {
  const team = teamRow(co, teamId);
  assertActive(co, team);
  assertLeads(co, actor, team, "close the team");
  endTeam(co, teamId, actor.id, note ? String(note).slice(0, 500) : "");
  return teamView(co, teamId);
}

export function teamBundle(co: Coord, teamId: number) {
  const team = teamRow(co, teamId);
  const rows = co.sql.exec(
    "SELECT id, task_id, agent_id, title, status, head, base_change_id, files, checks, updated_at FROM changes WHERE team = ? AND status NOT IN ('merged', 'closed', 'abandoned') ORDER BY id",
    teamId,
  ).toArray();
  const items = rows.map((c) => {
    const id = c.id as number;
    const files = JSON.parse((c.files as string) || "[]") as FileChange[];
    const checks = c.checks ? JSON.parse(c.checks as string) : null;
    const ap = ["review", "changes_requested", "queued", "conflict", "checks_failed"].includes(c.status as string) ? co.approval(id) : null;
    return {
      id,
      task: (c.task_id as number | null) ?? null,
      title: c.title as string,
      status: c.status as string,
      agent: c.agent_id as string,
      agentName: co.agentName(c.agent_id as string),
      head: (c.head as string | null) ?? null,
      baseChangeId: (c.base_change_id as number | null) ?? null,
      files,
      checks,
      updatedAt: c.updated_at as number,
      approval: ap ? {
        ok: ap.ok,
        weight: ap.weight,
        needed: ap.needed,
        humanNeeded: ap.humanNeeded,
        outsideNeeded: ap.outsideNeeded,
        openThreads: ap.openThreads,
      } : null,
    };
  });
  const ordered = orderStackedChanges(items);
  const summary = buildTeamBundleSummary(ordered);
  return { team: { id: team.id as number, name: team.name as string, status: team.status as string }, changes: ordered, summary };
}

export async function approveTeamBundle(co: Coord, actor: Agent, teamId: number, body: { body?: string } = {}) {
  if (actor.role !== "human" && actor.id !== "admin") {
    throw new HttpError(403, "only a human can approve a team review bundle");
  }
  const bundle = teamBundle(co, teamId);
  const blockedIds = new Set(bundle.summary.blocked.map((b) => b.id));
  const approved: number[] = [];
  const skipped: { id: number; reason: string }[] = [];
  const note = body?.body ?? `Approved as part of team #${teamId} review bundle`;
  for (const item of bundle.changes) {
    if (blockedIds.has(item.id)) {
      const b = bundle.summary.blocked.find((x) => x.id === item.id);
      skipped.push({ id: item.id, reason: b?.reason ?? "blocked" });
      continue;
    }
    const ch = co.change(item.id);
    if (ch.status !== "review") {
      skipped.push({ id: item.id, reason: `status is ${ch.status}` });
      continue;
    }
    co.sql.exec(
      "INSERT INTO reviews (change_id, reviewer, verdict, body, comments, head, created_at, mode) VALUES (?, ?, 'approve', ?, '[]', ?, ?, 'code')",
      item.id, actor.id, note, ch.head, Date.now(),
    );
    for (const t of co.sql.exec("SELECT id FROM threads WHERE kind = 'review' AND change_id = ? AND created_by = ? AND status = 'open'", item.id, actor.id).toArray()) {
      co.sql.exec("UPDATE threads SET status = 'resolved', resolved_by = ?, updated_at = ? WHERE id = ?", actor.id, Date.now(), t.id);
    }
    co.emit("review.submitted", { actor: actor.id, change: item.id, task: ch.task_id, to: ch.agent_id, data: { verdict: "approve", body: note, comments: [], threads: [], bundleTeam: teamId } });
    co.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND reviewer = ? AND status IN ('open','accepted')", Date.now(), item.id, actor.id);
    await co.maybeEnqueue(item.id);
    approved.push(item.id);
  }
  return { team: bundle.team, approved, skipped, orderedIds: bundle.summary.orderedIds };
}

export function endTeam(co: Coord, teamId: number, by: string, note: string) {
  const team = teamRow(co, teamId);
  if (team.status !== "active") return;
  const now = Date.now();
  co.sql.exec("UPDATE teams SET status = 'closed', closed_at = ?, closed_by = ?, close_note = ? WHERE id = ?", now, by, note, teamId);
  co.sql.exec("UPDATE team_members SET left_at = ? WHERE team = ? AND left_at IS NULL", now, teamId);
  // Unlanded work goes back to the board for anyone; landed work keeps the team, as history.
  const back = co.sql.exec("UPDATE tasks SET team = NULL, team_since = NULL WHERE team = ? AND status NOT IN ('merged','done','closed') RETURNING id", teamId).toArray().map((r) => r.id as number);
  co.emit("team.closed", { actor: by, to: team.lead && team.lead !== by ? team.lead : null, task: team.goal_task ?? null, data: { team: teamId, name: team.name, note, tasksBackOnBoard: back } });
}

/**
 * Is this task held for a team the actor isn't on? A 409 that says how long
 * and how to join, or nothing.
 */
export function assertTeamMay(co: Coord, actor: Agent, task: any) {
  if (!task.team || actor.role === "human" || actor.id === "admin") return;
  const team = co.sql.exec("SELECT id, name, status, lead FROM teams WHERE id = ?", task.team).toArray()[0];
  if (!team || onTeam(co, actor.id, task.team)) return;
  const now = Date.now();
  if (reservedFor(team as any, task.team_since ?? null, now)) {
    throw new HttpError(409, `task ${task.id} is held for team "${team.name}" (lead ${co.agentName(team.lead as string) ?? "none"}) for ${reserveMinutesLeft(task.team_since, now)} more minutes: join_team ${team.id} to work on it with them, or take another task (list_work)`);
  }
}

/**
 * Paths a team task's intent reaches outside the team's scope. Allowed, but
 * the lead hears about it, as reviewers hear about files outside an intent.
 */
export function outsideTeamScope(co: Coord, actor: Agent, taskId: number | null, paths: string[]) {
  if (!taskId || !paths.length) return null;
  const row = co.sql.exec("SELECT t.team, m.name, m.lead, m.scope FROM tasks t JOIN teams m ON m.id = t.team WHERE t.id = ? AND m.status = 'active'", taskId).toArray()[0];
  const scope: string[] = row ? JSON.parse((row.scope as string) || "[]") : [];
  if (!row || !scope.length) return null;
  const outside = paths.filter((p) => !scope.some((s) => patternsOverlap(s, p)));
  if (!outside.length) return null;
  co.emit("team.scope_exceeded", { actor: actor.id, task: taskId, to: row.lead === actor.id ? null : (row.lead as string | null), data: { team: row.team, name: row.name, paths: outside, scope } });
  return { team: row.team as number, paths: outside, scope, note: `These paths are outside team "${row.name}"'s scope (${scope.join(", ")}). That's allowed; the team's lead has been told. Say why in submit_change's explanations.` };
}

/** The team a member's question for people is about: its task's team, else the agent's oldest active team. */
export function questionTeam(co: Coord, actor: Agent, taskId: number | null): { id: number; name: string } | null {
  const mine = myTeams(co, actor.id);
  if (!mine.size) return null;
  const own = taskId ? co.sql.exec("SELECT team FROM tasks WHERE id = ?", taskId).toArray()[0]?.team as number | null : null;
  const id = own && mine.has(own) ? own : Math.min(...mine);
  return { id, name: teamRow(co, id).name as string };
}

/** A member's question routed to this lead, which the lead may carry to people. */
export function escalatable(co: Coord, actor: Agent, threadId: number) {
  const t = co.sql.exec("SELECT id, kind, status, to_agent, team, created_by FROM threads WHERE id = ?", threadId).toArray()[0];
  if (!t || t.kind !== "question") throw new HttpError(404, `no question thread ${threadId}`);
  if (t.to_agent !== actor.id) throw new HttpError(403, `question #${threadId} wasn't sent to you; only the lead it went to can ask people about it`);
  if (t.status !== "open") throw new HttpError(409, `question #${threadId} is already ${t.status}`);
  return { thread: threadId, team: (t.team as number | null) ?? null, asker: t.created_by as string };
}

/** whoami lines for an agent's teams: what a lead should hand out or take back, what a member's team has open. */
export function teamTodo(co: Coord, actor: Agent): { teams: ReturnType<typeof teamSummary>[]; todo: string[] } {
  if (actor.role === "human" || actor.id === "admin") return { teams: [], todo: [] };
  const now = Date.now();
  const todo: string[] = [];
  const teams = [...myTeams(co, actor.id)].map((id) => teamSummary(co, id));
  for (const t of teams) {
    const leading = t.lead === actor.id || t.actingLead === actor.id;
    const open = co.sql.exec("SELECT id, title FROM tasks WHERE team = ? AND status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0 AND id != ? ORDER BY id", t.id, t.goal?.id ?? -1).toArray();
    if (leading) {
      if (t.actingLead === actor.id) todo.push(`You lead team "${t.name}" (#${t.id}) for now: its lead ${t.leadName ?? "nobody"} has gone quiet`);
      if (open.length) todo.push(`Team "${t.name}" has ${open.length} open task${open.length === 1 ? "" : "s"} nobody holds (${open.slice(0, 3).map((x) => `#${x.id}`).join(", ")}${open.length > 3 ? ", …" : ""}): assign_team_task them to members, or leave them for members to claim`);
      const quiet = co.sql.exec(`SELECT t.id, a.name, a.last_seen, a.busy_until FROM tasks t JOIN agents a ON a.id = t.assignee WHERE t.team = ? AND t.status IN ('claimed','in_progress','in_review') AND t.assignee != ?`, t.id, actor.id).toArray()
        .filter((r) => now - aliveAt(r.last_seen, r.busy_until, now) > PRESENT_MS);
      if (quiet.length) todo.push(`${quiet.length} of team "${t.name}"'s tasks are held by members who went quiet (${quiet.slice(0, 3).map((r) => `#${r.id} ${r.name}`).join(", ")}): assign_team_task them to someone around, or claim_task one to take it over`);
      const asked = co.sql.exec("SELECT id, created_by FROM threads WHERE kind = 'question' AND status = 'open' AND to_agent = ? AND team = ? ORDER BY created_at", actor.id, t.id).toArray();
      if (asked.length) todo.push(`${asked.length} question${asked.length === 1 ? "" : "s"} from team "${t.name}" wait${asked.length === 1 ? "s" : ""} for you (${asked.slice(0, 3).map((q) => `#${q.id} from ${co.agentName(q.created_by as string)}`).join(", ")}): answer with reply_thread, or ask people with ask_human {escalates: <thread>}; recall_decisions first`);
      if (!t.goal || t.tasks.total === 0) todo.push(`Team "${t.name}" has no tasks yet: break its goal into tasks with create_task {parent: ${t.goal?.id ?? "the goal"}} (they join the team)`);
    } else if (open.length) {
      todo.push(`Your team "${t.name}" has ${open.length} open task${open.length === 1 ? "" : "s"} (${open.slice(0, 3).map((x) => `#${x.id}`).join(", ")}${open.length > 3 ? ", …" : ""}): list_work shows them first; ask your lead ${t.leadName ?? ""} before taking work outside the team`.replace(/ +:/, ":"));
    }
  }
  // An agent running several sub-agents under its key, with no team: offer one, never make it.
  if (!actor.under && !teams.some((t) => t.lead === actor.id)) {
    const subs = co.sql.exec("SELECT name FROM agents WHERE via = ? AND last_seen > ? ORDER BY last_seen DESC", actor.id, now - 24 * 3600_000).toArray().map((r) => r.name as string);
    if (subs.length >= 2) todo.push(`You run ${subs.length} sub-agents under your key (${subs.slice(0, 3).join(", ")}${subs.length > 3 ? ", …" : ""}): create_team {name, goal} makes them a team you lead, so their tasks, questions and reviews are grouped`);
  }
  return { teams, todo };
}
