// Agent teams: a named group of agents working on one goal, with one lead.
//
// A team sits between an agent and the project. It is not an org team (people)
// and not a key (credentials). Its record ties a goal task to a lead, a person
// (the lead's), a path scope and its members. Sub-tasks of the goal belong to
// the team: members see them first, and only members may claim them for a
// while after they open. Mergery never starts agents; a team only routes the
// work of agents that something else runs.
//
// The helpers here are pure, so the rules can be tested without a project.

export const TEAM_ROLES = ["lead", "member", "checker"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

/** How long a team task is held for the team's members after it opens. */
export const RESERVE_MS = 30 * 60_000;

/** How long a team directive can go unacknowledged before it is overdue. */
export const DIRECTIVE_OVERDUE_MS = 5 * 60_000;

/** How long a change can sit in queued/merging before it counts as stuck. */
export const STUCK_MERGING_MS = 15 * 60_000;

/** A team's name: 1 to 60 characters, any words. */
export function parseTeamName(value: unknown): string {
  const name = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!name) throw new Error("name is required: what the team is called, e.g. \"search rewrite\"");
  if (name.length > 60) throw new Error("a team's name is at most 60 characters");
  return name;
}

/** A role someone may join with or be given. The lead is set with its own call, not by joining. */
export function parseJoinRole(value: unknown): Exclude<TeamRole, "lead"> {
  const role = String(value ?? "member").trim().toLowerCase();
  if (role === "member" || role === "checker") return role;
  if (role === "lead") throw new Error("a team has one lead; the lead or a person hands it over with set_team_lead");
  throw new Error("role is member or checker");
}

export interface MemberPresence {
  agent: string;
  role: TeamRole;
  joinedAt: number;
  lastSeen: number | null;
}

/**
 * Who leads right now. The lead, while it keeps calling; once it has been
 * quiet for quietMs, the longest-serving member who is still around (checkers
 * last), so the team isn't stuck behind a lead that stopped. Null when nobody
 * on the team is around.
 */
export function actingLead(members: MemberPresence[], now: number, quietMs: number): string | null {
  const around = (m: MemberPresence) => m.lastSeen != null && now - m.lastSeen <= quietMs;
  const lead = members.find((m) => m.role === "lead");
  if (lead && around(lead)) return lead.agent;
  const next = members
    .filter((m) => m.role !== "lead" && around(m))
    .sort((a, b) => Number(a.role === "checker") - Number(b.role === "checker") || a.joinedAt - b.joinedAt || a.agent.localeCompare(b.agent));
  return next[0]?.agent ?? null;
}

/**
 * Is a team task still held for the team's members? Only while the team is
 * active and for RESERVE_MS after the task opened to it; after that any agent
 * may claim it, so a team that stopped can't hoard work.
 */
export function reservedFor(team: { status: string } | null, openedAt: number | null, now: number): boolean {
  if (!team || team.status !== "active" || openedAt == null) return false;
  return now - openedAt < RESERVE_MS;
}

/** Minutes left on a reservation, rounded up, for messages. */
export function reserveMinutesLeft(openedAt: number, now: number): number {
  return Math.max(1, Math.ceil((openedAt + RESERVE_MS - now) / 60_000));
}

/** A team id filter from a query string or tool argument: a number, or null for none. */
export function teamFilter(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error("team is a team's id, like 3");
  return n;
}

export type TeamHealthStatus = "healthy" | "attention" | "stalled";

export interface TeamHealthMember {
  agent: string;
  name?: string | null;
  lastSeen: number | null;
}

export interface TeamHealthTask {
  id: number;
  status: string;
  assignee: string | null;
  changeStatus?: string | null;
  blocked?: boolean;
  openQuestions?: number;
  openDisputes?: number;
}

export interface TeamHealthChange {
  id: number;
  status: string;
  updatedAt: number;
}

export interface TeamHealthDirective {
  seq: number;
  since: number;
  pendingAgents: string[];
}

export interface OverdueDirective {
  seq: number;
  pendingAgents: string[];
  ageMs: number;
}

export interface TeamHealth {
  status: TeamHealthStatus;
  activeMembers: string[];
  stalledMembers: string[];
  blockedTasks: number[];
  stuckMergingChanges: number[];
  overdueDirectives: {
    count: number;
    items: OverdueDirective[];
  };
  reasons: string[];
}

/**
 * Compute a concise health rollup for an active team from its members, tasks,
 * changes, and unacknowledged team directives.
 */
export function teamHealth(input: {
  members: TeamHealthMember[];
  tasks: TeamHealthTask[];
  changes?: TeamHealthChange[];
  directives?: TeamHealthDirective[];
  now: number;
  quietMs: number;
  directiveOverdueMs?: number;
  stuckMergingMs?: number;
}): TeamHealth {
  const {
    members,
    tasks,
    changes = [],
    directives = [],
    now,
    quietMs,
    directiveOverdueMs = DIRECTIVE_OVERDUE_MS,
    stuckMergingMs = STUCK_MERGING_MS,
  } = input;

  const openHeldBy = new Set<string>();
  const blockedTasks: number[] = [];
  for (const t of tasks) {
    if (t.status === "merged" || t.status === "closed") continue;
    if (t.assignee) openHeldBy.add(t.assignee);
    const isBlocked =
      !!t.blocked ||
      t.status === "blocked" ||
      t.status === "changes_requested" ||
      t.status === "revision" ||
      t.changeStatus === "changes_requested" ||
      t.changeStatus === "revision" ||
      (t.openQuestions ?? 0) > 0 ||
      (t.openDisputes ?? 0) > 0;
    if (isBlocked) blockedTasks.push(t.id);
  }

  const activeMembers: string[] = [];
  const stalledMembers: string[] = [];
  for (const m of members) {
    const label = m.name?.trim() || m.agent;
    const isQuiet = m.lastSeen == null || now - m.lastSeen > quietMs;
    if (!isQuiet) {
      activeMembers.push(label);
    } else if (openHeldBy.has(m.agent)) {
      stalledMembers.push(label);
    }
  }

  const stuckMergingChanges = changes
    .filter((c) => (c.status === "merging" || c.status === "queued") && now - c.updatedAt > stuckMergingMs)
    .map((c) => c.id);

  const overdueItems: OverdueDirective[] = directives
    .filter((d) => d.pendingAgents.length > 0 && now - d.since > directiveOverdueMs)
    .map((d) => ({
      seq: d.seq,
      pendingAgents: [...d.pendingAgents],
      ageMs: Math.max(0, now - d.since),
    }));

  const reasons: string[] = [];
  if (stalledMembers.length) {
    reasons.push(`${stalledMembers.length} stalled member${stalledMembers.length === 1 ? "" : "s"}: ${stalledMembers.join(", ")}`);
  }
  if (stuckMergingChanges.length) {
    reasons.push(`${stuckMergingChanges.length} stuck change${stuckMergingChanges.length === 1 ? "" : "s"}: ${stuckMergingChanges.map((id) => `#${id}`).join(", ")}`);
  }
  if (blockedTasks.length) {
    reasons.push(`${blockedTasks.length} blocked task${blockedTasks.length === 1 ? "" : "s"}: ${blockedTasks.map((id) => `#${id}`).join(", ")}`);
  }
  if (overdueItems.length) {
    reasons.push(`${overdueItems.length} overdue directive${overdueItems.length === 1 ? "" : "s"}: ${overdueItems.map((d) => `#${d.seq}`).join(", ")}`);
  }

  const status: TeamHealthStatus =
    stalledMembers.length > 0 || stuckMergingChanges.length > 0
      ? "stalled"
      : blockedTasks.length > 0 || overdueItems.length > 0
        ? "attention"
        : "healthy";

  return {
    status,
    activeMembers,
    stalledMembers,
    blockedTasks,
    stuckMergingChanges,
    overdueDirectives: {
      count: overdueItems.length,
      items: overdueItems,
    },
    reasons,
  };
}

/** What a teammate's approval of a team change counts for, against its track-record weight. */
export const TEAMMATE_WEIGHT = 0.5;

export interface Approver { agent: string; human: boolean; weight: number }

/**
 * Approvals of a team's change. Teammates share a lead, a plan and often a
 * model, so they agree for the same reasons: an agent on the change's team
 * counts for half, and a change that needs review needs at least one approval
 * from outside the team (another agent, the review agent, or a person).
 */
export function teamApproval<A extends Approver>(approvers: A[], mates: Set<string>, needed: number) {
  const out = approvers.map((a) => {
    const teammate = !a.human && mates.has(a.agent);
    return { ...a, teammate, weight: teammate ? Math.round(a.weight * TEAMMATE_WEIGHT * 100) / 100 : a.weight };
  });
  const outsideNeeded = needed > 0 && mates.size > 0 && !out.some((a) => !a.teammate);
  return { approvers: out, outsideNeeded };
}

/**
 * Contest votes with each team's votes counted once between them: an agent on
 * a team where k agents voted counts for 1/k of its weight. Agents on no team
 * count in full.
 */
export function teamVoteWeights<V extends { voter: string; weight: number }>(votes: V[], teamOf: (voter: string) => number | null): V[] {
  const voters = new Map<number, number>();
  for (const v of votes) { const t = teamOf(v.voter); if (t != null) voters.set(t, (voters.get(t) ?? 0) + 1); }
  return votes.map((v) => {
    const t = teamOf(v.voter);
    const k = t != null ? voters.get(t) ?? 1 : 1;
    return k > 1 ? { ...v, weight: Math.round((v.weight / k) * 100) / 100 } : v;
  });
}
