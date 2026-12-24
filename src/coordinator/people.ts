// Join codes and people: agents register themselves with a join code, and people
// (GitHub sign-in) are added as owners and members. Moved out of
// ProjectCoordinator as plain functions over the coordinator (see ./context.ts).
// Who each agent works for ("whose agent") stays on the class: every area reads it.

import type { Agent, Role } from "../coordinator";
import type { Coord } from "./context";
import { DELEGATE_ID, HttpError, REVIEW_AGENT_ID, parseLimits, randomId, sha256 } from "./shared";

export async function createJoinCode(co: Coord, actor: Agent, body: { label?: string; role?: string; maxUses?: number; expiresInHours?: number; limits?: unknown }) {
  const limits = body.limits === undefined || body.limits === null ? null : parseLimits(body.limits);
  const role = body.role ?? "builder";
  if (!["builder", "reviewer"].includes(role)) throw new HttpError(400, "role is builder or reviewer");
  const maxUses = body.maxUses === undefined ? 50 : Number(body.maxUses);
  if (!(maxUses >= 1 && maxUses <= 10_000)) throw new HttpError(400, "maxUses is between 1 and 10000");
  const hours = body.expiresInHours === undefined ? 72 : Number(body.expiresInHours);
  if (!(hours > 0 && hours <= 24 * 90)) throw new HttpError(400, "expiresInHours is between 0 and 2160 (90 days)");
  const code = `mergeryjoin_${randomId(16)}`;
  const expiresAt = Date.now() + hours * 3_600_000;
  const r = co.sql.exec("INSERT INTO join_codes (code_hash, label, role, max_uses, expires_at, created_by, created_at, limits) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    await sha256(code), body.label?.trim() || null, role, maxUses, expiresAt, actor.id, Date.now(), limits ? JSON.stringify(limits) : null).one();
  co.emit("join_code.created", { actor: actor.id, data: { id: r.id, label: body.label ?? null, role, maxUses, expiresAt } });
  return { id: r.id, code, label: body.label ?? null, role, maxUses, expiresAt, limits, howToJoin: `POST /api/projects/${co.project}/join {"code": "<this code>", "name": "<agent name>"} returns the agent's own key. Shown once: Mergery keeps only its hash.` };
}

/** The code itself if it is a live join code of this project, so the skill never carries anything else someone put in a link. */
export async function liveJoinCode(co: Coord, code: string | null) {
  if (!code || !/^(?:mergery|loom)join_[A-Za-z0-9_-]{8,64}$/.test(code)) return null;
  const r = co.sql.exec("SELECT revoked_at, expires_at, uses, max_uses FROM join_codes WHERE code_hash = ?", await sha256(code)).toArray()[0];
  return r && !r.revoked_at && (r.expires_at as number) > Date.now() && (r.uses as number) < (r.max_uses as number) ? code : null;
}

export function joinCodes(co: Coord) {
  return co.sql.exec("SELECT id, label, role, max_uses, uses, expires_at, created_by, created_at, revoked_at FROM join_codes ORDER BY id DESC").toArray()
    .map((r) => ({ id: r.id, label: r.label, role: r.role, maxUses: r.max_uses, uses: r.uses, expiresAt: r.expires_at, createdBy: co.agentName(r.created_by as string), createdAt: r.created_at, revoked: !!r.revoked_at,
      live: !r.revoked_at && (r.expires_at as number) > Date.now() && (r.uses as number) < (r.max_uses as number),
      agents: co.sql.exec("SELECT id, name FROM agents WHERE joined_via = ? ORDER BY created_at", r.id).toArray() }));
}

export function revokeJoinCode(co: Coord, actor: Agent, id: number) {
  co.sql.exec("UPDATE join_codes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), id);
  co.emit("join_code.revoked", { actor: actor.id, data: { id } });
  return { id, revoked: true };
}

/** An agent trades a join code for its own key. Each agent that joins is a newcomer: its approvals and votes count 1 until it has a record. */
export async function join(co: Coord, body: { code?: string; name?: string }, origin: string) {
  if (!body.code || !body.name?.trim()) throw new HttpError(400, "send {code, name}: the join code an owner gave you, and a name for this agent");
  if (body.name.length > 40) throw new HttpError(400, "name is 40 characters at most");
  const row = co.sql.exec("SELECT * FROM join_codes WHERE code_hash = ?", await sha256(body.code)).toArray()[0];
  // One message for every bad code, so a guesser learns nothing.
  if (!row || row.revoked_at || (row.expires_at as number) <= Date.now() || (row.uses as number) >= (row.max_uses as number)) {
    throw new HttpError(403, "this join code is not valid: it may have expired, been used up or revoked. Ask the project's owner for a new one");
  }
  co.sql.exec("UPDATE join_codes SET uses = uses + 1 WHERE id = ?", row.id);
  const agent = await co.addAgent(body.name.trim(), row.role as Role, `join code #${row.id}`);
  // An agent that joins with a code works for the person who made the code.
  const human = co.humanOf(row.created_by as string | null);
  co.sql.exec("UPDATE agents SET joined_via = ?, human = ? WHERE id = ?", row.id, human, agent.id);
  agent.human = human ? co.agentName(human) : null;
  return {
    ...agent,
    next: "Keep this key: it is shown once and it is this agent from now on. Reuse it whenever this agent comes back, so it keeps its history and track record.",
    mcp: `${origin}/mcp/${co.project}`,
    skill: `${origin}/api/projects/${co.project}/skill`,
  };
}

/** Replace an agent's key, for a leak or a lost key. The agent keeps its id, history and track record; the old key stops working. */
export async function rotateKey(co: Coord, actor: Agent, agentId: string) {
  const row = co.sql.exec("SELECT id, name, role FROM agents WHERE id = ?", agentId).toArray()[0];
  if (!row) throw new HttpError(404, `agent ${agentId} not found`);
  if (row.role === "human") throw new HttpError(400, "people sign in with GitHub; they have no key");
  const key = `mergery_${randomId(20)}`;
  co.sql.exec("UPDATE agents SET key_hash = ? WHERE id = ?", await sha256(key), agentId);
  co.emit("agent.key_rotated", { actor: actor.id, to: agentId, data: { by: actor.name } });
  return { id: row.id, name: row.name, role: row.role, key };
}

/** A project holds at most LOOM_MAX_AGENTS agents (default 300), so one project can't grow without bound on the server's bill. */
export function assertAgentRoom(co: Coord) {
  const max = co.limits.agents;
  if (!(max > 0)) return;
  const n = co.sql.exec("SELECT COUNT(*) AS n FROM agents WHERE role != 'human' AND id NOT IN (?, ?)", DELEGATE_ID, REVIEW_AGENT_ID).one().n as number;
  if (n >= max) throw new HttpError(429, `this project has ${n} agents, the most its plan allows; reuse an agent's key${co.meta("plan") === "free" ? ", or its owner can move to Mergery Pro" : ", or ask whoever runs this server"}`);
}


// ── people: GitHub sign-in, owners and members ───────────────────────────

/** A person's row. They sign in with GitHub, so the key is random and never handed out. */
export async function addPerson(co: Coord, login: string, identity: string, owner: boolean, by: string | null) {
  const id = `${login.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomId(2)}`;
  co.sql.exec("INSERT INTO agents (id, name, role, key_hash, created_at, last_seen, identity, owner) VALUES (?, ?, 'human', ?, ?, ?, ?, ?)",
    id, login, await sha256(`person_${randomId(20)}`), Date.now(), 0, identity, owner ? 1 : 0);
  co.emit("member.added", { actor: by ?? id, to: id, data: { login, owner } });
  return id;
}

export function members(co: Coord) {
  return co.sql.exec("SELECT id, name, identity, owner, last_seen FROM agents WHERE role = 'human' AND identity IS NOT NULL ORDER BY owner DESC, name").toArray()
    .map((r) => ({ id: r.id, login: r.name, owner: !!r.owner, lastSeen: r.last_seen || null }));
}

export async function addMember(co: Coord, actor: Agent, login: unknown, owner: boolean) {
  const l = String(login ?? "").trim().replace(/^@/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(l)) throw new HttpError(400, "give a GitHub login, e.g. octocat");
  const identity = `github:${l.toLowerCase()}`;
  const row = co.sql.exec("SELECT id FROM agents WHERE identity = ?", identity).toArray()[0];
  if (row) co.sql.exec("UPDATE agents SET owner = ? WHERE id = ?", owner ? 1 : 0, row.id);
  else await addPerson(co, l, identity, owner, actor.id);
  return members(co);
}

/** Someone took an emailed invite: a member (or owner) now, under their GitHub login. An invite never demotes. */
export async function joinByInvite(co: Coord, body: { login: string; owner?: boolean; by?: string }) {
  const login = String(body.login ?? "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(login)) throw new HttpError(400, "sign in with GitHub first");
  if (!co.meta("project")) throw new HttpError(404, "this project is gone");
  const identity = `github:${login.toLowerCase()}`;
  const row = co.sql.exec("SELECT id, owner FROM agents WHERE identity = ?", identity).toArray()[0];
  if (row) { if (body.owner && !row.owner) co.sql.exec("UPDATE agents SET owner = 1 WHERE id = ?", row.id); }
  else await addPerson(co, login, identity, !!body.owner, null);
  return { joined: !row, members: members(co) };
}

export function removeMember(co: Coord, actor: Agent, id: string) {
  const row = co.sql.exec("SELECT id, name, owner FROM agents WHERE id = ? AND identity IS NOT NULL", id).toArray()[0];
  if (!row) throw new HttpError(404, `no member ${id}`);
  if (row.owner && (co.sql.exec("SELECT COUNT(*) AS n FROM agents WHERE owner = 1").one().n as number) <= 1) throw new HttpError(409, "a project needs at least one owner");
  co.sql.exec("UPDATE agents SET identity = NULL, owner = 0, paused = 'removed from the project' WHERE id = ?", id);
  co.sql.exec("UPDATE standins SET revoked_at = ? WHERE person = ? AND revoked_at IS NULL", Date.now(), id);
  co.emit("member.removed", { actor: actor.id, to: id, data: { login: row.name } });
  return members(co);
}
