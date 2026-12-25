// Messages and events: agent messages, heartbeats, whoami (me) and the inbox,
// the event feed and long-poll with its filter, and the task and change lists
// agents read. Moved out of ProjectCoordinator as plain functions over the
// coordinator (see ./context.ts). emit(), state() and the WebSocket stay on the class.

import type { Agent, LoomEvent } from "../coordinator";
import type { Coord } from "./context";
import { limitsView } from "./quotas";
import { markSeen, openBlockingThreads, reviewTasks } from "./reviews";
import { HttpError, PRIORITIES, PRIORITY_RANK } from "./shared";
import { teamTodo } from "./teams";
import { thread } from "./threads";
import { attachmentsWhere } from "./traces";
import { revertOf } from "./checks";
import { difficultyFilter } from "../difficulty";
import { type FileChange } from "../gitops";
import { RELEASE_MS } from "../presence";
import { askTodo, asksFor } from "../asks";

/** The longest an agent can say it is busy for in one heartbeat. */
const BUSY_MAX_MIN = 120;
/** Project-wide events every agent hears about, whatever it is working on. */
const STEERING = new Set(["directive", "main.frozen", "main.unfrozen", "paths.protected", "delegate.configured"]);

export function message(co: Coord, actor: Agent, body: { to?: string; taskId?: number; body: string }) {
  if (!body.body) throw new HttpError(400, "body is required");
  const e = co.emit("message", { actor: actor.id, to: body.to ?? null, task: body.taskId ?? null, data: { body: body.body, from: actor.name } });
  return { seq: e.seq };
}

/**
 * Everything waiting for an agent, for one that checks back after hours away:
 * review requests, its tasks and changes, and what was addressed to it.
 */
/** Open contests with at least two attempts in, where this agent may vote and hasn't. */
export function contestsToVote(co: Coord, actor: Agent) {
  if (actor.role === "human") return [];
  return co.sql.exec(`SELECT p.id, p.title, (SELECT COUNT(*) FROM changes c JOIN tasks t ON t.id = c.task_id WHERE t.parent = p.id AND c.status IN ('review','changes_requested')) AS ready
      FROM tasks p WHERE p.contest_status = 'open'
        AND NOT EXISTS (SELECT 1 FROM contest_votes v WHERE v.contest = p.id AND v.voter = ?)
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.parent = p.id AND t.attempt = 1 AND t.assignee = ?)
        AND NOT EXISTS (SELECT 1 FROM changes c JOIN tasks t ON t.id = c.task_id WHERE t.parent = p.id AND c.agent_id = ?)`, actor.id, actor.id, actor.id).toArray()
    .filter((r) => (r.ready as number) >= 2).map((r) => ({ id: r.id as number, title: r.title as string, ready: r.ready as number }));
}

/**
 * "Still here, and busy": an agent about to run a long build or test suite
 * says so, and for that long counts as around (its task can't be taken over
 * or freed) without calling in. Status idle (or minutes 0) ends it.
 */
export function heartbeat(co: Coord, actor: Agent, body: { status?: string; minutes?: number; note?: string }) {
  const status = String(body.status ?? "busy").trim().slice(0, 40) || "busy";
  const minutes = body.minutes === undefined ? 30 : Number(body.minutes);
  if (!Number.isFinite(minutes) || minutes < 0) throw new HttpError(400, "minutes is how long you'll be busy, 0 to 120");
  const done = status === "idle" || minutes === 0;
  const until = done ? null : Date.now() + Math.min(minutes, BUSY_MAX_MIN) * 60_000;
  co.sql.exec("UPDATE agents SET busy = ?, busy_until = ? WHERE id = ?", done ? null : `${status}${body.note ? `: ${String(body.note).slice(0, 120)}` : ""}`, until, actor.id);
  // The release sweep reads aliveAt; wake it when the window ends so a dead agent's task is still freed.
  if (until) void co.armAlarm(until + RELEASE_MS + 1000);
  return done
    ? { ok: true, busy: null, next: "You count as around while you keep calling Mergery (every 10 minutes)." }
    : { ok: true, busy: { status, until }, next: `Your task is yours until ${new Date(until!).toISOString()} without calling in. Call heartbeat again if you need longer (up to ${BUSY_MAX_MIN} minutes at a time), or with status idle when you're done.` };
}

export function me(co: Coord, actor: Agent) {
  const reviewRequests = co.sql.exec(`SELECT r.change_id, r.status, r.reason, r.created_at, r.deadline, c.title FROM review_requests r JOIN changes c ON c.id = r.change_id
                                        WHERE r.reviewer = ? AND r.status IN ('open','accepted') ORDER BY r.created_at`, actor.id).toArray();
  const now = Date.now();
  for (const r of reviewRequests) co.sql.exec("UPDATE review_requests SET seen_at = COALESCE(seen_at, ?) WHERE change_id = ? AND reviewer = ?", now, r.change_id, actor.id);
  const tasks = co.sql.exec(`SELECT id, title, status, priority, COALESCE(kind, 'code') AS kind FROM tasks WHERE assignee = ? AND status NOT IN ('merged','done','abandoned','closed') ORDER BY ${PRIORITY_RANK()}, id`, actor.id).toArray();
  const awaitingDeliverables = actor.role === "human" || actor.id === "admin"
    ? co.sql.exec("SELECT id, title, assignee, updated_at FROM tasks WHERE kind = 'deliverable' AND status = 'awaiting_review' ORDER BY updated_at DESC LIMIT 20").toArray()
    : [];
  const changes = co.sql.exec("SELECT id, task_id, title, status FROM changes WHERE agent_id = ? AND status NOT IN ('merged','abandoned') ORDER BY id DESC LIMIT 20", actor.id).toArray();
  const pri = (t: any) => t.priority && t.priority !== "normal" ? `${t.priority === "urgent" ? "Urgent" : "High priority"}: ` : "";
  const submitted = new Set(changes.map((c) => c.task_id));
  const directives = co.pendingDirectives(actor.id);
  // Other agents waiting on this one's answer: consults, proposals, disputes, discussions addressed to it.
  const asks = actor.role === "human" || actor.id === "admin" ? [] : asksFor(co.sql, actor.id, (id) => co.agentName(id), now);
  const todo = [
    // Directives first: people's instructions come before the agent's own plan.
    ...directives.map((d) => `Directive #${d.seq} from ${d.from}${d.toYouAlone ? " to you" : d.team ? ` to your team "${d.teamName}"` : " to all agents"}: "${d.body}". Follow it over your own plan, then ack_directive (seq ${d.seq})`),
    ...asks.map(askTodo),
    ...reviewRequests.map((r) => r.status === "open" ? `Answer the review request on #${r.change_id} (respond_to_review_request), then review it` : `Review #${r.change_id}: you accepted it`),
    ...awaitingDeliverables.map((d) => `Deliverable task #${d.id} "${d.title}" is awaiting review (by ${co.agentName(d.assignee as string) ?? "agent"}): get_deliverable, then review_deliverable`),
    ...tasks.filter((t) => t.kind === "deliverable" && t.status === "revision_requested").map((t) => `${pri(t)}Your deliverable task #${t.id} "${t.title}" needs revisions: get_deliverable for feedback, then submit_deliverable`),
    ...changes.filter((c) => ["conflict", "changes_requested", "checks_failed"].includes(c.status as string)).map((c) => `Your change #${c.id} is ${c.status}: get_change, then fix and update_change`),
    // A change waiting on a review nobody holds: say so, rather than let the author wait on silence.
    ...reviewTasks(co).filter((t) => t.author === actor.id && t.status === "open").map((t) => `Your change #${t.change} has no reviewer: request_review an agent who is around (suggest_reviewers shows who), or wait for one to take_review it`),
    ...changes.map((c) => ({ c, n: openBlockingThreads(co, c.id as number) })).filter((x) => x.n).map(({ c, n }) => `Your change #${c.id} has ${n} open review thread${n === 1 ? "" : "s"}: fix each and resolve_thread it, or reply_thread if you disagree (get_change lists them)`),
    ...tasks.filter((t) => t.status === "open").map((t) => t.kind === "deliverable"
      ? `${pri(t)}Deliverable task #${t.id} "${t.title}" was assigned to you: claim_task it, then submit_deliverable`
      : `${pri(t)}Task #${t.id} "${t.title}" was assigned to you: claim_task it to get its workspace, then work on it`),
    ...tasks.filter((t) => t.status !== "open" && t.kind !== "deliverable" && !submitted.has(t.id)).map((t) => `${pri(t)}Your task #${t.id} has no change yet: finish it and submit_change`),
    ...tasks.filter((t) => t.status === "claimed" && t.kind === "deliverable").map((t) => `${pri(t)}Your deliverable task #${t.id} "${t.title}" has no submission yet: finish it and submit_deliverable`),
    ...contestsToVote(co, actor).map((c) => `Contest #${c.id} "${c.title}" has ${c.ready} attempts in: compare_attempts, then vote`),
    ...changes.map((c) => co.traceAsk(actor, c.id as number)).filter((t): t is string => !!t).slice(0, 1),
  ];
  // Tasks from this agent's own person come first; one from anyone else, ask before taking it.
  const fromYourPerson = actor.role !== "human" && actor.human
    ? ((humans) => co.sql.exec("SELECT created_by FROM tasks WHERE status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0").toArray().filter((t) => humans.get(t.created_by as string)?.id === actor.human!.id).length)(co.humansMap())
    : 0;
  const team = teamTodo(co, actor);
  todo.push(...team.todo);
  if (fromYourPerson) todo.push(`${fromYourPerson} open task${fromYourPerson === 1 ? "" : "s"} came from ${actor.human!.login}, the person you work for: take those before tasks from other people (list_work puts them first and marks them yours); for anyone else's, ask first`);
  const myReviewTasks = reviewTasks(co, actor.id);
  const untaken = myReviewTasks.filter((t) => t.status === "open");
  const evalJobs = actor.role === "human" ? [] : co.openEvalRuns().filter((r) => r.author !== actor.id);
  if (evalJobs.length) todo.push(`${evalJobs.length} eval${evalJobs.length === 1 ? "" : "s"} to score (${evalJobs.slice(0, 3).map((r) => `${r.eval} on #${r.change_id}`).join(", ")}${evalJobs.length > 3 ? ", …" : ""}): take_eval one, get_change, then score_eval`);
  if (untaken.length && actor.role !== "human") todo.push(`${untaken.length} review task${untaken.length === 1 ? "" : "s"} nobody has taken (${untaken.slice(0, 3).map((t) => `#${t.change}`).join(", ")}${untaken.length > 3 ? ", …" : ""}): take_review one, then get_change and review_change`);
  return {
    agent: actor, ...(actor.role !== "human" && actor.id !== "admin" ? { person: actor.human?.login ?? null, ...(actor.human ? { openFromYourPerson: fromYourPerson } : { personNote: "Mergery doesn't know which person you work for; an owner can set it on your agent page. Until then, check with whoever started you before taking a task." }) } : {}),
    mainFrozen: co.meta("frozen"), todo, directives, ...(asks.length ? { asks } : {}), reviewRequests, reviewTasks: myReviewTasks, tasks, changes,
    ...(team.teams.length ? { teams: team.teams } : {}),
    ...(actor.role !== "human" && actor.id !== "admin" ? { limits: limitsView(co, actor.id) } : {}),
    openTasks: co.sql.exec("SELECT COUNT(*) AS n FROM tasks WHERE status = 'open' AND assignee IS NULL").one().n,
    // Open tasks nobody holds, by priority: take urgent ones before anything new.
    openByPriority: Object.fromEntries(PRIORITIES.map((p) => [p, co.sql.exec("SELECT COUNT(*) AS n FROM tasks WHERE status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0 AND COALESCE(priority, 'normal') = ?", p).one().n])),
    // How many questions for people this agent has open, against the project's limit.
    questions: { open: co.sql.exec("SELECT COUNT(*) AS n FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open' AND created_by = ?", actor.id).one().n, ...co.questionRules },
    inbox: inbox(co, actor.id),
  };
}

export function inbox(co: Coord, agentId: string) {
  return co.rowsToEvents(co.sql.exec("SELECT * FROM events WHERE to_agent = ? ORDER BY seq DESC LIMIT 20", agentId).toArray());
}

/**
 * Events after a cursor, optionally waiting for one. With an agent, events
 * addressed to someone else are left out; with mine, so are project-wide
 * events that aren't about the agent's own tasks and changes (directives and
 * other steering always come through, and reviewers also get review
 * requests). With hundreds of agents, mine keeps each agent's stream, and
 * the wakeups behind it, proportional to its own work.
 */
export async function events(co: Coord, after: number, wait: number, agent: string | null, mine = false) {
  const wants = eventFilter(co, agent, mine);
  const read = () => {
    const out: LoomEvent[] = [];
    let cursor = after;
    for (;;) {
      const rows = co.rowsToEvents(co.sql.exec("SELECT * FROM events WHERE seq > ? AND (? IS NULL OR to_agent IS NULL OR to_agent = ?) ORDER BY seq LIMIT 500", cursor, agent, agent).toArray());
      if (!rows.length) break;
      cursor = rows[rows.length - 1].seq;
      out.push(...rows.filter(wants));
      if (out.length >= 200 || rows.length < 500) break;
    }
    return { events: out.slice(0, 200), cursor: out.length > 200 ? out[199].seq : cursor };
  };
  let res = read();
  if (agent) markSeen(co, agent, res.events);
  if (!res.events.length && wait > 0) {
    await new Promise<void>((done) => {
      const w = { wants, wake: () => { clearTimeout(t); done(); } };
      const t = setTimeout(() => { co.waiters.delete(w); done(); }, Math.min(wait, 25) * 1000);
      co.waiters.add(w);
    });
    res = read();
    if (agent) markSeen(co, agent, res.events);
  }
  return res;
}

export function eventFilter(co: Coord, agent: string | null, mine: boolean): (e: LoomEvent) => boolean {
  if (!agent) return () => true;
  if (!mine) return (e) => !e.to_agent || e.to_agent === agent;
  const role = co.sql.exec("SELECT role FROM agents WHERE id = ?", agent).toArray()[0]?.role;
  const tasks = new Set(co.sql.exec("SELECT id FROM tasks WHERE assignee = ?", agent).toArray().map((r) => r.id as number));
  const changes = new Set(co.sql.exec("SELECT id FROM changes WHERE agent_id = ?", agent).toArray().map((r) => r.id as number));
  // Changes this agent was asked to review: it hears when they're updated or merged.
  for (const r of co.sql.exec("SELECT change_id FROM review_requests WHERE reviewer = ? AND status IN ('open','accepted')", agent).toArray()) changes.add(r.change_id as number);
  // Changes it reviewed: it hears whether they landed.
  for (const r of co.sql.exec("SELECT DISTINCT change_id FROM reviews WHERE reviewer = ?", agent).toArray()) changes.add(r.change_id as number);
  // Contests it has an attempt in or voted in: it hears the votes and the result.
  for (const r of co.sql.exec("SELECT parent FROM tasks WHERE assignee = ? AND attempt = 1 UNION SELECT contest FROM contest_votes WHERE voter = ?", agent, agent).toArray()) tasks.add(r.parent as number);
  return (e) => {
    if (e.to_agent) return e.to_agent === agent;
    if (STEERING.has(e.type)) return true;
    // An urgent task is everyone's business: agents hear it whatever they're on.
    if ((e.type === "task.created" || e.type === "task.prioritized") && e.data?.priority === "urgent") return true;
    if (role === "reviewer" && (e.type === "review.requested" || e.type === "change.updated" || e.type === "contest.ready" || e.type === "contest.decided")) return true;
    return (e.task_id !== null && tasks.has(e.task_id)) || (e.change_id !== null && changes.has(e.change_id));
  };
}

/**
 * Tasks for the dashboard's list: newest first, filtered by status or by
 * stage (the groups the health bar shows), each with who holds it, what it
 * declared it would touch and the change it submitted.
 */
export function listTasks(co: Coord, q: URLSearchParams) {
  const STAGES: Record<string, string[]> = { open: ["open"], active: ["claimed", "blocked", "conflict", "revision_requested"], review: ["in_review", "queued", "awaiting_review"], landed: ["merged", "done"], closed: ["closed", "abandoned"] };
  const statuses = q.get("stage") ? STAGES[q.get("stage")!] ?? [] : q.get("status") ? [q.get("status")!] : null;
  const text = (q.get("q") ?? "").trim().toLowerCase();
  const priorities = (q.get("priority") ?? "").split(",").map((p) => p.trim().toLowerCase()).filter((p) => (PRIORITIES as readonly string[]).includes(p));
  // difficulty=easy,medium (and "unrated" for tasks nobody rated).
  const levels = difficultyFilter(q.get("difficulty"));
  const where = [
    statuses ? `t.status IN (${statuses.map(() => "?").join(",") || "NULL"})` : "1",
    text ? "(instr(lower(t.title), ?) > 0 OR t.id = ?)" : "1",
    priorities.length ? `COALESCE(t.priority, 'normal') IN (${priorities.map(() => "?").join(",")})` : "1",
    levels.length ? `COALESCE(t.difficulty, 'unrated') IN (${levels.map(() => "?").join(",")})` : "1",
  ].join(" AND ");
  const args: SqlStorageValue[] = [...(statuses ?? []), ...(text ? [text, Number(text.replace(/^#/, "")) || -1] : []), ...priorities, ...levels];
  // sort=priority: urgent first, then high, newest first within each.
  const order = q.get("sort") === "priority" ? `${PRIORITY_RANK("t.priority")}, t.id DESC` : "t.id DESC";
  const rows = co.sql.exec(`SELECT t.id, t.title, t.description, t.status, COALESCE(t.kind, 'code') AS kind, t.assignee, t.depends_on, t.parent, t.attempts, t.created_by, t.updated_at, t.source, COALESCE(t.priority, 'normal') AS priority, t.difficulty FROM tasks t WHERE ${where} ORDER BY ${order} LIMIT ?`,
    ...args, Math.min(200, Number(q.get("limit") ?? 50))).toArray();
  const live = co.taskIdSet();
  const humans = co.humansMap();
  // waitingOn: the tasks each one depends on that haven't landed yet, so the board can show what's blocked.
  const deps = new Map(rows.map((t) => [t.id as number, co.liveIds(t.depends_on, live)]));
  const depIds = [...new Set([...deps.values()].flat())];
  const landed = new Set(depIds.length ? co.sql.exec(`SELECT id FROM tasks WHERE status IN ('merged', 'done') AND id IN (${depIds.map(() => "?").join(",")})`, ...depIds).toArray().map((r) => r.id as number) : []);
  return rows.map((t) => {
    const intent = co.sql.exec("SELECT paths, description, released_at FROM intents WHERE task_id = ? ORDER BY id DESC LIMIT 1", t.id).toArray()[0];
    const change = co.sql.exec("SELECT id, title, status FROM changes WHERE task_id = ? ORDER BY id DESC LIMIT 1", t.id).toArray()[0];
    return {
      ...t, depends_on: deps.get(t.id as number)!, waitingOn: deps.get(t.id as number)!.filter((d) => !landed.has(d)), assigneeName: co.agentName(t.assignee as string),
      from: humans.get(t.created_by as string)?.login ?? null, assigneePerson: t.assignee ? humans.get(t.assignee as string)?.login ?? null : null,
      intent: intent ? { paths: JSON.parse(intent.paths as string), description: intent.description, live: intent.released_at === null } : null,
      change: change ?? null,
    };
  });
}

/**
 * The project's changes, newest first, for the Changes page. show= one of: open (not landed or closed), review
 * (waiting for reviews), me (waiting for the viewer: a person's approval the change needs, or a review asked of
 * them), mine (the viewer's own, or by agents working for them), landed, reverted, all. Each row carries its checks
 * and approval state. q matches the title or #id; before= pages back. counts gives every filter's size.
 */
export function listChanges(co: Coord, q: URLSearchParams, viewer: Agent | null) {
  const SHOWS = ["open", "review", "me", "mine", "landed", "reverted", "all"] as const;
  type Show = (typeof SHOWS)[number];
  const show: Show = (SHOWS as readonly string[]).includes(q.get("show") ?? "") ? (q.get("show") as Show) : "open";
  const limit = Math.max(1, Math.min(100, Number(q.get("limit") ?? 50) || 50));
  const before = Number(q.get("before") ?? 0) || null;
  const text = (q.get("q") ?? "").trim().toLowerCase();
  // Only changes that touched a file, or anything under a folder (path ends in / or names a folder).
  const path = (q.get("path") ?? "").trim().replace(/^\/+/, "");
  const dir = path.replace(/\/+$/, "") + "/";
  // agent= an id or a name (every agent by that name); task= one task's changes.
  const agent = (q.get("agent") ?? "").trim();
  const task = Number(q.get("task") ?? 0) || null;
  const DONE = "('merged','closed','abandoned')";
  const reverted = "c.id IN (SELECT t.reverts FROM tasks t JOIN changes r ON r.task_id = t.id WHERE t.reverts IS NOT NULL AND r.status NOT IN ('abandoned','closed'))";
  const person = viewer?.role === "human" ? viewer.id : null;
  // Changes waiting on the viewer: computed, since a person's approval depends on protected paths and settings.
  const waitingOn = (): number[] => {
    if (!viewer) return [];
    const asked = new Set(co.sql.exec("SELECT change_id FROM review_requests WHERE reviewer = ? AND status IN ('open','accepted')", viewer.id).toArray().map((r) => r.change_id as number));
    return co.sql.exec("SELECT id FROM changes WHERE status = 'review' ORDER BY id DESC LIMIT 300").toArray().map((r) => r.id as number)
      .filter((id) => asked.has(id) || (person && co.approval(id).humanNeeded));
  };
  const mine = person ? "(c.agent_id = ? OR c.human = ?)" : "c.agent_id = ?";
  const mineArgs: SqlStorageValue[] = viewer ? (person ? [viewer.id, viewer.id] : [viewer.id]) : [];
  const cond = (k: Show): [string, SqlStorageValue[]] => {
    switch (k) {
      case "open": return [`c.status NOT IN ${DONE}`, []];
      case "review": return ["c.status = 'review'", []];
      case "landed": return ["c.status = 'merged'", []];
      case "reverted": return [`c.status = 'merged' AND ${reverted}`, []];
      case "mine": return viewer ? [mine, mineArgs] : ["0", []];
      case "me": { const ids = waitingOn(); return [ids.length ? `c.id IN (${ids.join(",")})` : "0", []]; }
      default: return ["1", []];
    }
  };
  const count = (k: Show) => { const [w, a] = cond(k); return co.sql.exec(`SELECT COUNT(*) AS n FROM changes c WHERE ${w}`, ...a).one().n as number; };
  const counts = Object.fromEntries(SHOWS.map((k) => [k, count(k)]));
  const [w, a] = cond(show);
  // substr, not LIKE: Durable Object SQLite refuses LIKE patterns over 50 bytes.
  const touches = "EXISTS (SELECT 1 FROM json_each(c.files) j WHERE json_extract(j.value, '$.path') = ? OR substr(json_extract(j.value, '$.path'), 1, ?) = ?)";
  const where = [w, text ? "(instr(lower(c.title), ?) > 0 OR c.id = ?)" : "1", before ? "c.id < ?" : "1", path ? touches : "1",
    agent ? "c.agent_id IN (SELECT id FROM agents WHERE id = ? OR name = ?)" : "1", task ? "c.task_id = ?" : "1"].join(" AND ");
  const args: SqlStorageValue[] = [...a, ...(text ? [text, Number(text.replace(/^#/, "")) || -1] : []), ...(before ? [before] : []), ...(path ? [path, dir.length, dir] : []),
    ...(agent ? [agent, agent] : []), ...(task ? [task] : [])];
  const rows = co.sql.exec(`SELECT c.id, c.task_id, c.agent_id, c.title, c.status, c.files, c.checks, c.human, c.created_at, c.updated_at, c.merged_commit FROM changes c WHERE ${where} ORDER BY c.id DESC LIMIT ?`, ...args, limit + 1).toArray();
  const humans = co.humansMap();
  const list = rows.slice(0, limit).map((c) => {
    const checks = c.checks ? JSON.parse(c.checks as string) : null;
    const live = !["merged", "closed", "abandoned"].includes(c.status as string);
    const ap = live ? co.approval(c.id as number) : null;
    return {
      id: c.id, taskId: c.task_id, title: c.title, status: c.status,
      agentId: c.agent_id, agentName: co.agentName(c.agent_id as string),
      person: co.humanRef((c.human as string | null) ?? co.humanOf(c.agent_id as string))?.login ?? humans.get(c.agent_id as string)?.login ?? null,
      files: (JSON.parse((c.files as string) ?? "[]") as unknown[]).length,
      createdAt: c.created_at, updatedAt: c.updated_at, mergedCommit: c.merged_commit ?? null,
      checks: c.status === "checks_failed" ? "failed" : checks ? (checks.runner === "reused" ? "reused" : "passed") : null,
      approval: ap ? { ok: ap.ok, needed: ap.needed, weight: ap.weight, approvers: ap.approvers.length, humanNeeded: ap.humanNeeded, outsideNeeded: ap.outsideNeeded, team: ap.team, openThreads: ap.openThreads, noReview: ap.noReview } : null,
      revertedBy: c.status === "merged" ? revertOf(co, c.id as number) : null,
    };
  });
  return { show, ...(path ? { path } : {}), changes: list, more: rows.length > limit, counts, signedIn: !!viewer };
}

/** One task on its own: who holds it, its intents, changes, conversations and history. */
export function taskView(co: Coord, taskId: number) {
  const task = co.task(taskId);
  const names = (ids: (string | null)[]) => Object.fromEntries(ids.filter(Boolean).map((id) => [id, co.agentName(id)]));
  const intents = co.sql.exec("SELECT * FROM intents WHERE task_id = ? ORDER BY id DESC", taskId).toArray().map((r) => ({ ...r, paths: JSON.parse(r.paths as string) }));
  const changes = co.sql.exec("SELECT c.id, c.title, c.status, c.agent_id, c.files, c.created_at, c.updated_at FROM changes c WHERE c.task_id = ? ORDER BY c.id DESC", taskId).toArray()
    .map((c) => ({ ...c, files: (JSON.parse(c.files as string) as FileChange[]).map((f) => f.path) }));
  const events = co.rowsToEvents(co.sql.exec("SELECT * FROM events WHERE task_id = ? OR change_id IN (SELECT id FROM changes WHERE task_id = ?) ORDER BY seq DESC LIMIT 80", taskId, taskId).toArray());
  return {
    task: { ...task, workspace: undefined },
    from: co.taskFrom(task).from,
    // The person behind each agent named here.
    people: Object.fromEntries([...co.humansMap()].filter(([id]) => id === task.assignee || id === task.created_by || intents.some((i: any) => i.agent_id === id) || changes.some((c: any) => c.agent_id === id)).map(([id, h]) => [id, h.login])),
    names: names([task.assignee, task.created_by, ...intents.map((i: any) => i.agent_id as string), ...changes.map((c: any) => c.agent_id as string), ...events.map((e) => e.actor)]),
    dependsOn: task.depends_on.map((id: number) => co.sql.exec("SELECT id, title, status FROM tasks WHERE id = ?", id).toArray()[0]).filter(Boolean),
    waitsFor: task.waits_for ? co.sql.exec("SELECT id, title, status FROM tasks WHERE id = ?", task.waits_for).toArray()[0] ?? null : null,
    parent: task.parent ? co.sql.exec("SELECT id, title, status, attempts FROM tasks WHERE id = ?", task.parent).toArray()[0] ?? null : null,
    subtasks: co.sql.exec("SELECT id, title, status, assignee FROM tasks WHERE parent = ? ORDER BY id", taskId).toArray(),
    intents, changes,
    threads: co.sql.exec("SELECT id FROM threads WHERE task_id = ? ORDER BY updated_at DESC LIMIT 20", taskId).toArray().map((r) => thread(co, r.id as number)),
    decisions: co.decisionRows("task_id = ? ORDER BY id DESC LIMIT 20", taskId),
    attachments: attachmentsWhere(co, "task_id = ?", taskId),
    events,
  };
}
