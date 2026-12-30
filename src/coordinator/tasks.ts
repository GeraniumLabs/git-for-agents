// Tasks, claims and intents: dependencies, priority and difficulty, claiming a
// task (its workspace and git tokens), releasing it, and declaring the paths an
// agent will touch. Moved out of ProjectCoordinator as plain functions over the
// coordinator (see ./context.ts). createTask and memberOrAgent stay on the class:
// other modules call them.

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { join } from "./people";
import { assertInScope } from "./quotas";
import { HttpError, PRIORITIES, type Priority, TOKEN_TTL, aliveAt, explanationsOf, randomId, since } from "./shared";
import { assertTeamMay, onTeam, outsideTeamScope, teamRow } from "./teams";
import { remoteUrl, watchPushes } from "./git";
import { DIFFICULTIES, type Difficulty, parseDifficulty } from "../difficulty";
import { type FileChange, Workspace } from "../gitops";
import { PRESENT_MS } from "../memory";
import { anyOverlap, matches, normalizePattern } from "../paths";
import { RELEASE_MS, canTakeOver } from "../presence";
import { TaskListError, parseIds, readIds } from "../tasklists";
import { isHousekeeping } from "../brief";
import { filterStackUndeclared } from "../stacking";
import { forecastNext, intentNext, overlapAdvice, pendingNext } from "../overlaps";

/** What a deliverable task's claim tells the agent to do: it has no workspace or change, so nothing else in the claim says how it ends. */
export const DELIVERABLE_NEXT = "A deliverable task: no workspace, no change. Do the work it describes, then submit_deliverable {taskId, title, body} (Markdown; format html with html for a page). A person approves it, which marks the task done, or sends it back with feedback (get_deliverable, revise, submit_deliverable again).";

/** Task ids from a request field: a list of ids of tasks on this board, or a 400 saying what's wrong. */
export function taskIds(co: Coord, field: string, value: unknown, self?: number): number[] {
  let ids: number[];
  try {
    ids = parseIds(field, value);
  } catch (e) {
    if (e instanceof TaskListError) throw new HttpError(400, e.message);
    throw e;
  }
  if (self && ids.includes(self)) throw new HttpError(400, `task ${self} can't be in its own ${field}`);
  const missing = ids.filter((id) => !co.sql.exec("SELECT 1 FROM tasks WHERE id = ?", id).toArray().length);
  if (missing.length) throw new HttpError(400, `${field}: no task ${missing.map((id) => `#${id}`).join(", ")} on this board`);
  return ids;
}

/**
 * Replace the tasks a task waits on. An empty list clears them. Refuses a
 * list that would make the task wait on itself, directly or through others,
 * and tasks that already landed or were closed. A contest's attempts follow
 * the contest.
 */
export function setDependencies(co: Coord, actor: Agent, taskId: number, value: unknown) {
  const task = co.task(taskId);
  if (task.status === "merged" || task.status === "done" || task.status === "closed") throw new HttpError(409, `task ${taskId} is ${task.status}; its dependencies no longer matter`);
  const id = task.attempt && task.parent ? task.parent : taskId;
  const deps = taskIds(co, "dependsOn", value, id);
  // A cycle: some dependency already waits, through others, on this task.
  const seen = new Set<number>();
  const stack = [...deps];
  while (stack.length) {
    const d = stack.pop()!;
    if (d === id) throw new HttpError(400, `that would make task ${id} wait on itself through its dependencies`);
    if (seen.has(d)) continue;
    seen.add(d);
    const row = co.sql.exec("SELECT depends_on FROM tasks WHERE id = ?", d).toArray()[0];
    if (row) stack.push(...readIds(row.depends_on));
  }
  const was = readIds(co.sql.exec("SELECT depends_on FROM tasks WHERE id = ?", id).one().depends_on);
  co.sql.exec("UPDATE tasks SET depends_on = ?, updated_at = ? WHERE id = ? OR (parent = ? AND attempt = 1)", JSON.stringify(deps), Date.now(), id, id);
  co.emit("task.dependencies", { actor: actor.id, task: id, to: null, data: { dependsOn: deps, was } });
  return co.task(taskId);
}

/** A valid priority this actor may set: people (and their stand-ins) any, agents normal or high. */
export function checkPriority(co: Coord, actor: Agent, value: unknown): Priority {
  const p = String(value ?? "").trim().toLowerCase();
  if (!(PRIORITIES as readonly string[]).includes(p)) throw new HttpError(400, `priority is one of ${PRIORITIES.join(", ")}`);
  if (p === "urgent" && actor.role !== "human") throw new HttpError(403, "only people mark a task urgent; file it as high and say why in the description, or ask_humans");
  return p as Priority;
}

/**
 * Change a task's priority. It only reorders the board and the work list.
 * Agents can raise a task to high (or back to normal), but can't touch one
 * a person marked urgent. A contest's attempts follow the contest.
 */
export function setPriority(co: Coord, actor: Agent, taskId: number, value: unknown, note?: string) {
  const task = co.task(taskId);
  const priority = checkPriority(co, actor, value);
  const was = (task.priority as Priority) ?? "normal";
  if (was === "urgent" && actor.role !== "human") throw new HttpError(403, `task ${taskId} was marked urgent by a person; only people change that`);
  if (was === priority) return { ...co.task(taskId), unchanged: true };
  const id = task.attempt && task.parent ? task.parent : taskId;
  co.sql.exec("UPDATE tasks SET priority = ?, updated_at = ? WHERE id = ? OR (parent = ? AND attempt = 1)", priority, Date.now(), id, id);
  co.emit("task.prioritized", { actor: actor.id, task: id, to: null, data: { priority, was, ...(note ? { note: String(note).slice(0, 280) } : {}) } });
  return co.task(taskId);
}

/** A difficulty from a request, or null (unrated); 400 for anything else. */
export function checkDifficulty(co: Coord, value: unknown): Difficulty | null {
  try {
    return parseDifficulty(value);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
}

/**
 * Rate how hard a task is, or clear the rating with null. Any agent or
 * person may: the agent that defined the task knows best, and a later one
 * told to can rate it too. It orders nothing. A contest's attempts follow
 * the contest.
 */
export function setDifficulty(co: Coord, actor: Agent, taskId: number, value: unknown, note?: string) {
  const task = co.task(taskId);
  if (value === undefined) throw new HttpError(400, `difficulty is required: one of ${DIFFICULTIES.join(", ")}, or null to clear it`);
  const difficulty = checkDifficulty(co, value);
  const was = (task.difficulty as Difficulty | null) ?? null;
  if (was === difficulty) return { ...co.task(taskId), unchanged: true };
  const id = task.attempt && task.parent ? task.parent : taskId;
  co.sql.exec("UPDATE tasks SET difficulty = ?, updated_at = ? WHERE id = ? OR (parent = ? AND attempt = 1)", difficulty, Date.now(), id, id);
  co.emit("task.rated", { actor: actor.id, task: id, to: null, data: { difficulty, was, ...(note ? { note: String(note).slice(0, 280) } : {}) } });
  return co.task(taskId);
}

export async function claim(co: Coord, actor: Agent, taskId: number) {
  let task = co.task(taskId);
  if (task.attempts) {
    // Claiming a contest claims one of its open attempts.
    if (task.contest_status !== "open") throw new HttpError(409, `contest ${taskId} is decided`);
    const mine = co.contestAttempts(taskId).find((t) => t.assignee === actor.id);
    const open = mine ?? co.contestAttempts(taskId).find((t) => !t.assignee && t.status === "open");
    if (!open) throw new HttpError(409, `every attempt at task ${taskId} is taken; compare_attempts and vote instead`);
    taskId = open.id as number;
    task = co.task(taskId);
  }
  if (task.attempt && co.contestAttempts(task.parent).some((t) => t.assignee === actor.id && t.id !== taskId)) throw new HttpError(409, `you already hold an attempt at task ${task.parent}; one attempt per agent`);
  if (task.status === "closed") throw new HttpError(409, `task ${taskId} was closed`);
  if (task.status === "merged" || task.status === "done") throw new HttpError(409, `task ${taskId} already landed; create a new task for follow-up work`);
  if (task.kind === "deliverable" && task.status === "awaiting_review") throw new HttpError(409, `deliverable task ${taskId} is awaiting review; submit a new revision with submit_deliverable or wait for feedback`);
  if (task.assignee !== actor.id) assertTeamMay(co, actor, task);
  // Someone else holds it. A live holder keeps it; one that went quiet doesn't: its
  // work stays in the workspace and its change, and both pass to whoever claims it.
  // A person's assignment holds for a day, so an agent can't take a task meant for another.
  if (task.assignee && task.assignee !== actor.id) {
    const holder = co.sql.exec("SELECT last_seen, busy_until, busy, role FROM agents WHERE id = ?", task.assignee).toArray()[0];
    if (holder && (holder.busy_until as number) > Date.now()) {
      throw new HttpError(409, `task ${taskId} is held by ${co.agentName(task.assignee)}, who said it is busy (${holder.busy}) until ${new Date(holder.busy_until as number).toISOString()}`);
    }
    if (holder) holder.last_seen = aliveAt(holder.last_seen, holder.busy_until);
    if ((holder?.role === "human" && task.status === "open") || !canTakeOver(task.status as string, holder ? holder.last_seen as number : null, Date.now(), PRESENT_MS)) {
      throw new HttpError(409, task.status === "open"
        ? `task ${taskId} was assigned to ${co.agentName(task.assignee)}; a person can reassign it`
        : `task ${taskId} is held by ${co.agentName(task.assignee)}, seen ${since(Date.now() - (holder.last_seen as number))} ago; you can take it over once it has been quiet for ${PRESENT_MS / 60_000} minutes`);
    }
    // A team task whose holder went quiet goes to the team first; anyone else may take it once Mergery frees it.
    if (task.team && actor.role !== "human" && !onTeam(co, actor.id, task.team) && holder && Date.now() - (holder.last_seen as number) <= RELEASE_MS
      && co.sql.exec("SELECT 1 FROM teams WHERE id = ? AND status = 'active'", task.team).toArray().length) {
      throw new HttpError(409, `task ${taskId} is team "${teamRow(co, task.team).name}"'s and ${co.agentName(task.assignee)} went quiet ${since(Date.now() - (holder.last_seen as number))} ago: the team takes it over first; anyone may claim it once it has been quiet for ${RELEASE_MS / 60_000} minutes`);
    }
    co.emit("task.reassigned", { actor: actor.id, task: taskId, to: task.assignee, data: { from: task.assignee, fromName: co.agentName(task.assignee), reason: `${co.agentName(task.assignee)} went quiet (last seen ${since(Date.now() - ((holder?.last_seen as number) ?? 0))} ago); ${actor.name} took it over` } });
  }
  for (const dep of task.depends_on as number[]) {
    const d = co.task(dep);
    if (d.status !== "merged" && d.status !== "done") {
      const open = co.sql.exec("SELECT id, status FROM changes WHERE task_id = ? AND status NOT IN ('merged','closed','abandoned') ORDER BY id DESC LIMIT 1", dep).toArray()[0];
      throw new HttpError(409, `task ${taskId} waits on task ${dep} (${d.status}${open ? `, change #${open.id} ${open.status}` : ""}); it opens once task ${dep} lands`);
    }
  }

  // Hold the task before the first await, so two agents claiming at once can't both get it.
  co.sql.exec("UPDATE tasks SET assignee = ?, updated_at = ? WHERE id = ?", actor.id, Date.now(), taskId);

  // Non-code deliverable tasks skip workspace creation entirely.
  if (task.kind === "deliverable") {
    const now = Date.now();
    co.sql.exec("UPDATE tasks SET assignee = ?, status = CASE WHEN status = 'open' THEN 'claimed' ELSE status END, updated_at = ? WHERE id = ?",
      actor.id, now, taskId);
    const origin = co.taskFrom(task, actor);
    co.emit("task.claimed", { actor: actor.id, task: taskId, data: { workspace: null, resumed: task.status === "revision_requested", kind: "deliverable", from: origin.from, ...(actor.human ? { human: actor.human.login } : {}) } });
    void co.armAlarm(now + RELEASE_MS + 1000);
    return {
      task: co.task(taskId),
      workspace: null,
      main: { name: co.mainRepo, remote: remoteUrl(co, co.mainRepo), token: null, note: "read-only: only the merge queue writes main" },
      git: null,
      context: null,
      memory: await co.taskMemory(taskId, actor.id),
      next: DELIVERABLE_NEXT,
      ...origin,
    };
  }

  // Reuse the task's workspace if it has one (a handoff), else fork main.
  let ws = task.workspace as string | null;
  let resumed = !!ws;
  if (!ws) {
    ws = `${co.project}-t${taskId}-${randomId(3)}`;
    const forked = await co.store.fork(co.mainRepo, ws, `Workspace for task ${taskId}: ${task.title}`).catch((e) => {
      co.sql.exec("UPDATE tasks SET assignee = ? WHERE id = ? AND assignee = ?", task.assignee ?? null, taskId, actor.id);
      throw e;
    });
    co.setMeta(`remote:${ws}`, forked.remote);
    const head = co.meta("main_head");
    co.sql.exec("INSERT INTO workspaces (name, task_id, agent_id, remote, base_commit, base_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ws, taskId, actor.id, forked.remote, head, co.mainVersion, Date.now());
    co.waitUntil(watchPushes(co, ws));
  } else {
    co.sql.exec("UPDATE workspaces SET agent_id = ? WHERE name = ?", actor.id, ws);
  }
  co.sql.exec("UPDATE tasks SET assignee = ?, workspace = ?, status = CASE WHEN status = 'open' THEN 'claimed' ELSE status END, updated_at = ? WHERE id = ?",
    actor.id, ws, Date.now(), taskId);
  // Move the previous holder's intents, and its open change, to the new holder.
  co.sql.exec("UPDATE intents SET agent_id = ? WHERE task_id = ? AND released_at IS NULL", actor.id, taskId);
  co.sql.exec("UPDATE changes SET agent_id = ? WHERE task_id = ? AND status NOT IN ('merged','abandoned') AND agent_id != ?", actor.id, taskId, actor.id);

  const [wsToken, mainToken] = await Promise.all([
    co.store.token(ws, "write", TOKEN_TTL),
    co.store.token(co.mainRepo, "read", TOKEN_TTL),
  ]);
  const origin = co.taskFrom(task, actor);
  co.emit("task.claimed", { actor: actor.id, task: taskId, data: { workspace: ws, resumed, from: origin.from, ...(actor.human ? { human: actor.human.login } : {}) } });
  // Come back to let go of it if this agent stops calling.
  void co.armAlarm(Date.now() + RELEASE_MS + 1000);
  return {
    task: co.task(taskId),
    workspace: { name: ws, remote: remoteUrl(co, ws), token: wsToken },
    main: { name: co.mainRepo, remote: remoteUrl(co, co.mainRepo), token: mainToken, note: "read-only: only the merge queue writes main" },
    git: {
      clone: `git -c http.extraHeader="Authorization: Bearer ${wsToken}" clone ${remoteUrl(co, ws)} work`,
      pullMain: `git -c http.extraHeader="Authorization: Bearer ${mainToken}" pull --no-rebase ${remoteUrl(co, co.mainRepo)} main`,
    },
    context: resumed ? await co.handoff(taskId) : null,
    memory: await co.taskMemory(taskId, actor.id),
    skills: await co.skillsForTask(actor, taskId).catch((e) => { console.error("skills", e); return null; }),
    // Whose task this is, and a note to ask first when it isn't from this agent's own person.
    ...origin,
  };
}

export function releaseTask(co: Coord, actor: Agent, taskId: number, reason?: string) {
  const task = co.task(taskId);
  if (task.kind === "deliverable" && task.status === "awaiting_review" && actor.role !== "human" && actor.id !== "admin") {
    throw new HttpError(409, `deliverable task ${taskId} is awaiting review; wait for review or submit a superseding revision`);
  }
  const now = Date.now();
  if (task.kind === "deliverable") {
    if (actor.role === "human" || actor.id === "admin") {
      co.sql.exec("UPDATE tasks SET assignee = NULL, status = CASE WHEN status IN ('claimed','revision_requested','awaiting_review') THEN 'open' ELSE status END, team_since = CASE WHEN team IS NOT NULL THEN ? ELSE team_since END, updated_at = ? WHERE id = ?", now, now, taskId);
    } else {
      co.sql.exec("UPDATE tasks SET assignee = NULL, status = CASE WHEN status IN ('claimed','revision_requested') THEN 'open' ELSE status END, team_since = CASE WHEN team IS NOT NULL THEN ? ELSE team_since END, updated_at = ? WHERE id = ? AND assignee = ?", now, now, taskId, actor.id);
    }
  } else {
    co.sql.exec("UPDATE tasks SET assignee = NULL, status = CASE WHEN status = 'claimed' THEN 'open' ELSE status END, team_since = CASE WHEN team IS NOT NULL THEN ? ELSE team_since END, updated_at = ? WHERE id = ? AND assignee = ?", now, now, taskId, actor.id);
  }
  co.emit("task.released", { actor: actor.id, task: taskId, data: { reason: reason ?? "" } });
  return co.task(taskId);
}
/** Intents nobody has released, paths and reasons parsed; excludeAgent leaves one agent's out. */
export function activeIntents(co: Coord, excludeAgent?: string) {
  return co.sql
    .exec("SELECT * FROM intents WHERE released_at IS NULL")
    .toArray()
    .filter((r) => r.agent_id !== excludeAgent)
    .map((r) => ({ ...r, paths: JSON.parse(r.paths as string), reasons: r.reasons ? JSON.parse(r.reasons as string) : {} })) as any[];
}

/**
 * The task an intent is for. An intent without one never counts for any
 * change, so every file the agent then touches reads as outside its intent.
 * Agents leave it out (or spell it task_id); when they hold one task it can
 * only be that one, and when they hold several we ask rather than guess.
 */
export function intentTask(co: Coord, actor: Agent, body: Record<string, any>): number | undefined {
  const given = body.taskId ?? body.task_id ?? body.task;
  if (given != null && given !== "") {
    const id = Number(given);
    if (!Number.isInteger(id)) throw new HttpError(400, `taskId must be a task number, not ${JSON.stringify(given)}`);
    co.task(id);
    return id;
  }
  const held = co.sql.exec("SELECT id, title FROM tasks WHERE assignee = ? AND status NOT IN ('merged','abandoned') ORDER BY id", actor.id).toArray();
  if (held.length === 1) return held[0].id as number;
  if (held.length > 1) throw new HttpError(400, `pass taskId: you (${actor.name}) hold ${held.length} tasks (${held.map((t) => `#${t.id} ${t.title}`).join("; ")}). If sub-agents share your key, give each its own name with \`as\`.`);
  return undefined;
}

/**
 * Intents the author declared without a task, adopted by the task whose
 * change touches their paths, when the task has none of its own. Covers
 * intents declared before declare_intent filled the task in.
 */
export function adoptIntents(co: Coord, taskId: number, agentId: string, files: FileChange[]) {
  if (co.sql.exec("SELECT 1 FROM intents WHERE task_id = ? LIMIT 1", taskId).toArray().length) return;
  const loose = co.sql.exec("SELECT id, paths FROM intents WHERE task_id IS NULL AND agent_id = ? AND released_at IS NULL", agentId).toArray();
  for (const r of loose) {
    const paths = JSON.parse(r.paths as string) as string[];
    if (files.some((f) => paths.some((p) => matches(p, f.path)))) co.sql.exec("UPDATE intents SET task_id = ? WHERE id = ?", taskId, r.id);
  }
}

/** Files a change touches that its task never declared an intent for (excluding parent stack files). Lockfiles and ignore lists don't need declaring. */
export function undeclared(co: Coord, taskId: number, files: FileChange[], baseChangeId?: number | null): string[] {
  const declared = co.sql.exec("SELECT paths FROM intents WHERE task_id = ?", taskId).toArray().flatMap((r) => JSON.parse(r.paths as string) as string[]);
  const parentFiles: string[] = [];
  if (baseChangeId != null) {
    const parent = co.sql.exec("SELECT files FROM changes WHERE id = ?", baseChangeId).toArray()[0];
    if (parent?.files) {
      for (const f of JSON.parse(parent.files as string) as FileChange[]) parentFiles.push(f.path);
    }
  }
  return filterStackUndeclared(files.map((f) => f.path), declared, parentFiles, isHousekeeping);
}


export async function declareIntent(co: Coord, actor: Agent, body: { taskId?: number; paths: string[]; description?: string; reasons?: unknown }) {
  let paths = (body.paths ?? []).map(normalizePattern).filter(Boolean);
  if (!paths.length) throw new HttpError(400, "paths is required");
  assertInScope(co, actor, paths, "declare an intent on", true);
  body = { ...body, taskId: intentTask(co, actor, body) };
  const reasons = explanationsOf(body.reasons);
  // Declaring again for the same task widens the intent you already have, rather than stacking another.
  const had = body.taskId != null ? co.sql.exec("SELECT * FROM intents WHERE agent_id = ? AND task_id = ? AND released_at IS NULL ORDER BY id DESC LIMIT 1", actor.id, body.taskId).toArray()[0] : undefined;
  let id: number;
  let added = paths;
  if (had) {
    const old: string[] = JSON.parse(had.paths as string);
    added = paths.filter((p) => !old.includes(p));
    paths = [...old, ...added];
    const why = { ...(had.reasons ? JSON.parse(had.reasons as string) : {}), ...reasons };
    co.sql.exec("UPDATE intents SET paths = ?, description = ?, reasons = ? WHERE id = ?", JSON.stringify(paths), body.description || (had.description as string) || "",
      Object.keys(why).length ? JSON.stringify(why) : null, had.id);
    id = had.id as number;
    refreshUndeclared(co, body.taskId!);
  } else {
    id = co.sql
      .exec("INSERT INTO intents (agent_id, task_id, paths, description, reasons, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        actor.id, body.taskId ?? null, JSON.stringify(paths), body.description ?? "", Object.keys(reasons).length ? JSON.stringify(reasons) : null, Date.now())
      .one().id as number;
  }
  // Attempts at the same contest overlap by design; that isn't a collision.
  const siblings = new Set<number>(body.taskId && co.task(body.taskId).attempt ? co.contestAttempts(co.task(body.taskId).parent).map((t) => t.id as number) : []);
  // Only what's new can newly collide: a widened intent doesn't warn others again about paths they already heard of.
  const overlaps = activeIntents(co, actor.id)
    .filter((i) => !siblings.has(i.task_id))
    .map((i) => ({ intent: i.id, agent: i.agent_id, agentName: co.agentName(i.agent_id), task: i.task_id, description: i.description, paths: anyOverlap(added, i.paths) }))
    .filter((o) => o.paths.length)
    .map((o) => ({ ...o, next: intentNext(o) }));
  co.emit("intent.declared", { actor: actor.id, task: body.taskId, data: { intent: id, paths, description: body.description ?? "", ...(had ? { widened: true, added } : {}) } });
  for (const o of overlaps) {
    // Tell both sides, so they can split the work or agree on an order.
    co.emit("collision.forecast", {
      actor: actor.id, task: body.taskId, to: o.agent,
      data: { paths: o.paths, mine: { agent: actor.id, task: body.taskId, description: body.description }, theirs: { agent: o.agent, task: o.task, description: o.description }, next: forecastNext(actor.name, o.paths) },
    });
  }
  // In-flight changes that already touch these paths are also worth knowing about.
  const pending = co.sql.exec("SELECT id, agent_id, title, files FROM changes WHERE status IN ('review','queued','merging','conflict','changes_requested','checks_failed')").toArray()
    .map((c) => ({ change: c.id, agent: c.agent_id, title: c.title, files: (JSON.parse(c.files as string) as FileChange[]).map((f) => f.path).filter((f) => paths.some((p) => matches(p, f))) }))
    .filter((c) => c.files.length && c.agent !== actor.id && !siblings.has(co.change(c.change as number).task_id))
    .map((c) => { const p = { change: c.change as number, agent: c.agent as string, agentName: co.agentName(c.agent as string), title: c.title as string, files: c.files }; return { ...p, next: pendingNext(p) }; });
  const memory = await co.recall(actor, paths, body.taskId ?? null, body.description ?? "");
  const advice = [
    overlapAdvice(overlaps, pending),
    memory.decisions.length ? `The humans already decided ${memory.decisions.length} thing(s) here: follow them rather than asking again.` : "",
    memory.notes.length ? `Agents left ${memory.notes.length} note(s) about these paths: read them, and rate_note the ones you can confirm or refute.` : "",
    memory.consult.length ? `${memory.consult.map((c) => c.agentName).join(", ")} worked on these files before and is still around: their change's summary and notes are under memory.pastEfforts; if those don't say why, consult_agent them.` : "",
  ].filter(Boolean).join(" ");
  const outside = outsideTeamScope(co, actor, body.taskId ?? null, added);
  const skills = await co.skillsForWork(actor, { paths, via: "declare_intent", task: body.taskId ?? null }).catch((e) => { console.error("skills", e); return null; });
  return { intent: id, paths, ...(had ? { widened: true, added } : {}), overlaps, pendingChanges: pending, memory, ...(skills ? { skills } : {}), advice: skills?.entries.length ? `${advice} The repo's rules for these paths are under skills: follow them, beneath people's directives and decisions.` : advice, ...(outside ? { outsideTeamScope: outside } : {}) };
}

/** A task's open change re-checks which of its files are outside the intent, once the intent grew. */
export function refreshUndeclared(co: Coord, taskId: number) {
  for (const c of co.sql.exec("SELECT id, files, base_change_id FROM changes WHERE task_id = ? AND status NOT IN ('merged','abandoned','closed')", taskId).toArray()) {
    co.sql.exec("UPDATE changes SET undeclared = ? WHERE id = ?", JSON.stringify(undeclared(co, taskId, JSON.parse(c.files as string), (c.base_change_id as number | null) ?? null)), c.id);
  }
}

export function releaseIntent(co: Coord, actor: Agent, id: number) {
  co.sql.exec("UPDATE intents SET released_at = ? WHERE id = ? AND (agent_id = ? OR ? = 'admin')", Date.now(), id, actor.id, actor.id);
  co.emit("intent.released", { actor: actor.id, data: { intent: id } });
  return { ok: true };
}
