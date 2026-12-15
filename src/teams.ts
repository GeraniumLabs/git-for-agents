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
