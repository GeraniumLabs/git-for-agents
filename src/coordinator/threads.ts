// Threads: discussions, contracts and questions, for agents and humans alike
// (review threads are threads too; their brief and routing are in ./reviews.ts).
// Opening one, replies, answers (a person's answer is recorded as a decision),
// resolving and reopening. Moved out of ProjectCoordinator as plain functions
// over the coordinator (see ./context.ts). The question rules stay on the class.

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { HttpError } from "./shared";
import { actingLeadOf, escalatable, questionTeam, teamMates } from "./teams";
import { normalizeOptions } from "../delegate";

/**
 * Open a thread anchored to a task, a change, or a file and line. kind
 * "question" with to = "humans" (or an agent id) asks for an answer; a
 * blocking question parks the task until someone answers.
 */
export function openThread(co: Coord, actor: Agent, body: { silent?: boolean; kind?: "discussion" | "question" | "contract" | "review"; taskId?: number; changeId?: number; path?: string; line?: number; title?: string; body: string; to?: string; blocking?: boolean; options?: unknown; default?: string; escalates?: unknown }) {
  if (!body.body) throw new HttpError(400, "body is required");
  const kind = body.kind ?? "discussion";
  let toHumans = kind === "question" && body.to === "humans";
  const rules = co.questionRules;
  const taskId = body.taskId ?? (body.changeId ? co.change(body.changeId).task_id : null);
  const asAgent = actor.role !== "human" && actor.id !== "admin";
  // Teams speak to people with one voice: a member's question goes to its lead first.
  const team = toHumans && asAgent ? questionTeam(co, actor, taskId) : null;
  const escalates = body.escalates != null && body.escalates !== "" ? escalatable(co, actor, Number(body.escalates)) : null;
  let routed: { lead: string; team: number; name: string } | null = null;
  if (team && !escalates) {
    const lead = actingLeadOf(co, team.id);
    if (lead && lead !== actor.id) { routed = { lead, team: team.id, name: team.name }; toHumans = false; body = { ...body, to: lead }; }
  }
  if (toHumans && asAgent && rules.maxOpen > 0) {
    if (team) {
      // A team shares one allowance of open questions for people: its members' attention costs the same person.
      const mates = [...teamMates(co, team.id)];
      const open = co.sql.exec(`SELECT COUNT(*) AS n FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open' AND created_by IN (${mates.map(() => "?").join(",")})`, ...mates).one().n as number;
      if (open >= rules.maxOpen) throw new HttpError(429, `Team "${team.name}" already has ${open} open question${open === 1 ? "" : "s"} for people, and this project allows ${rules.maxOpen} per team. Fold this one into an open question, wait for answers, check recall_decisions, or decide and note why.`);
    } else {
      const open = co.sql.exec("SELECT COUNT(*) AS n FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open' AND created_by = ?", actor.id).one().n as number;
      if (open >= rules.maxOpen) {
        throw new HttpError(429, `You already have ${open} open question${open === 1 ? "" : "s"} for people, and this project allows ${rules.maxOpen}. Wait for those answers, check recall_decisions, or decide yourself and note why in your change context.`);
      }
    }
  }
  const fallback = (toHumans || routed) && typeof body.default === "string" && body.default.trim() ? body.default.trim().slice(0, 2000) : null;
  const deadline = fallback ? Date.now() + rules.deadlineMinutes * 60_000 : null;
  const now = Date.now();
  const blocking = kind === "question" && !!body.blocking && !!taskId;
  const prev = blocking ? co.task(taskId!).status : null;
  const options = kind === "question" ? normalizeOptions(body.options) : null;
  const row = co.sql
    .exec(`INSERT INTO threads (kind, task_id, change_id, path, line, title, created_by, to_agent, blocking, prev_task_status, options, default_answer, deadline, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      kind, taskId, body.changeId ?? null, body.path ?? null, body.line ?? null, body.title ?? body.body.split("\n")[0].slice(0, 80),
      actor.id, body.to ?? null, blocking ? 1 : 0, prev, options ? JSON.stringify(options) : null, fallback, deadline, now, now)
    .one();
  const id = row.id as number;
  co.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", id, actor.id, body.body, now);
  if (team || escalates) co.sql.exec("UPDATE threads SET team = ?, escalates = ? WHERE id = ?", team?.id ?? escalates?.team ?? null, escalates?.thread ?? null, id);
  if (escalates) {
    // The member's question now waits on people's answer, which comes back to it; its own default no longer runs.
    co.sql.exec("UPDATE threads SET deadline = NULL, updated_at = ? WHERE id = ?", now, escalates.thread);
    co.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", escalates.thread, actor.id, `Asked people (question thread #${id}); their answer comes back here.`, now);
    co.emit("thread.reply.notify", { actor: actor.id, to: escalates.asker, task: taskId, data: { thread: escalates.thread, body: `${actor.name} asked people for you (thread #${id}).` } });
  }
  if (blocking) co.sql.exec("UPDATE tasks SET status = 'blocked', updated_at = ? WHERE id = ?", now, taskId);
  const to = body.to && body.to !== "humans" ? body.to : null;
  if (!body.silent) co.emit(kind === "question" ? "question.asked" : kind === "contract" ? "contract.published" : "thread.opened", {
    actor: actor.id, task: taskId, change: body.changeId ?? null, to,
    data: { thread: id, title: body.title ?? null, body: body.body, path: body.path ?? null, line: body.line ?? null, audience: body.to ?? "everyone", blocking, options, default: fallback, deadline, ...(team ? { team: team.id, teamName: team.name } : {}), ...(routed ? { toLead: true } : {}), ...(escalates ? { escalates: escalates.thread } : {}) },
  });
  if (deadline) void co.armAlarm(deadline);
  if (routed) return { ...thread(co, id), routedTo: { lead: routed.lead, leadName: co.agentName(routed.lead), team: routed.team, note: `You're on team "${routed.name}", so this went to your lead ${co.agentName(routed.lead)} first. The lead answers, or asks people with your question (ask_human with escalates ${id}) and their answer comes back here.${fallback ? ` If nobody answers in ${rules.deadlineMinutes} minutes, go ahead with your default.` : ""}` } };
  return thread(co, id);
}

export function post(co: Coord, actor: Agent, threadId: number, text: string) {
  if (!text) throw new HttpError(400, "body is required");
  const t = thread(co, threadId);
  co.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", threadId, actor.id, text, Date.now());
  co.sql.exec("UPDATE threads SET updated_at = ? WHERE id = ?", Date.now(), threadId);
  // Everyone already in the thread hears about the reply.
  const participants = new Set<string>([t.created_by, ...t.posts.map((p: any) => p.author)]);
  if (t.kind === "review" && t.to_agent && t.to_agent !== "humans") participants.add(t.to_agent);
  participants.delete(actor.id);
  co.emit("thread.reply", { actor: actor.id, task: t.task_id, change: t.change_id, data: { thread: threadId, body: text, participants: [...participants] } });
  for (const p of participants) co.emit("thread.reply.notify", { actor: actor.id, to: p, task: t.task_id, change: t.change_id, data: { thread: threadId, body: text, ...(t.kind === "review" ? { path: t.path, line: t.line } : {}) } });
  // An answer from someone other than the asker settles a question.
  if (t.kind === "question" && t.status === "open" && actor.id !== t.created_by) answer(co, t, actor, text);
  return thread(co, threadId);
}

export function answer(co: Coord, t: any, actor: Agent, text: string, defaulted = false) {
  co.sql.exec("UPDATE threads SET status = 'answered', updated_at = ? WHERE id = ?", Date.now(), t.id);
  if (t.to_agent === "humans" && (actor.role === "human" || actor.id === "admin") && !co.citing) {
    co.recordDecision("answer", actor, { question: t.posts[0]?.body ?? t.title, decision: text, paths: co.threadPaths(t), task: t.task_id, change: t.change_id, thread: t.id });
  }
  if (t.blocking && t.task_id) {
    co.sql.exec("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = 'blocked'", t.prev_task_status ?? "claimed", Date.now(), t.task_id);
  }
  co.emit("question.answered", { actor: actor.id, to: t.created_by, task: t.task_id, data: { thread: t.id, question: t.title, answer: text, unblocked: !!t.blocking, defaulted } });
  // A lead's question that carried a member's: the answer goes back to the member.
  if (t.escalates) {
    const m = co.sql.exec("SELECT id FROM threads WHERE id = ? AND status = 'open'", t.escalates).toArray()[0];
    if (m) {
      const reply = `${defaulted ? `People didn't answer in time; the lead went ahead with: ${text}` : `${actor.name} answered: ${text}`}`;
      co.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", m.id, actor.id, reply, Date.now());
      answer(co, thread(co, m.id as number), actor, text, defaulted);
    }
  }
}

export function resolveThread(co: Coord, actor: Agent, threadId: number, text?: string) {
  const t = thread(co, threadId);
  if (text) post(co, actor, threadId, text);
  if (t.kind === "question" && t.status === "open" && !text) answer(co, t, actor, "(closed without an answer)");
  co.sql.exec("UPDATE threads SET status = 'resolved', resolved_by = ?, updated_at = ? WHERE id = ?", actor.id, Date.now(), threadId);
  co.emit("thread.resolved", { actor: actor.id, task: t.task_id, change: t.change_id, to: t.kind === "review" && t.created_by !== actor.id ? t.created_by : null, data: { thread: threadId, path: t.path, line: t.line } });
  return thread(co, threadId);
}

/** Reopen a resolved review thread, when the fix didn't settle it. */
export function reopenThread(co: Coord, actor: Agent, threadId: number, text?: string) {
  const t = thread(co, threadId);
  if (t.kind !== "review") throw new HttpError(400, "only review threads can be reopened");
  if (text) post(co, actor, threadId, text);
  co.sql.exec("UPDATE threads SET status = 'open', resolved_by = NULL, updated_at = ? WHERE id = ?", Date.now(), threadId);
  co.emit("thread.reopened", { actor: actor.id, task: t.task_id, change: t.change_id, to: t.to_agent, data: { thread: threadId, body: text ?? "", path: t.path, line: t.line } });
  return thread(co, threadId);
}

export function thread(co: Coord, id: number) {
  const t = co.sql.exec("SELECT * FROM threads WHERE id = ?", id).toArray()[0];
  if (!t) throw new HttpError(404, `thread ${id} not found`);
  const posts = co.sql.exec("SELECT * FROM posts WHERE thread_id = ? ORDER BY id", id).toArray().map((p) => ({ ...p, authorName: co.agentName(p.author as string) }));
  return { ...t, blocking: !!t.blocking, options: t.options ? JSON.parse(t.options as string) : null, createdByName: co.agentName(t.created_by as string), posts } as any;
}

export function threads(co: Coord, q: URLSearchParams) {
  const where: string[] = [];
  const args: SqlStorageValue[] = [];
  for (const [param, col] of [["task", "task_id"], ["change", "change_id"], ["path", "path"], ["status", "status"], ["kind", "kind"]] as const) {
    const v = q.get(param);
    if (v !== null) { where.push(`${col} = ?`); args.push(param === "task" || param === "change" ? Number(v) : v); }
  }
  const rows = co.sql.exec(`SELECT id FROM threads ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC LIMIT 100`, ...args).toArray();
  return rows.map((r) => thread(co, r.id as number));
}

/** Answer several agents' copies of the same question at once: one decision, every asker unblocked. */
/** One answer for a group of similar questions; or, with goAhead, let each asker go ahead with its own default now. */
export function answerGroup(co: Coord, actor: Agent, threads: number[], text: string, goAhead = false) {
  if (!text && !goAhead) throw new HttpError(400, "body is required");
  let open = threads.map((id) => thread(co, id)).filter((t) => t.kind === "question" && t.status === "open");
  if (goAhead) open = open.filter((t) => t.default_answer);
  open.forEach((t, i) => {
    co.citing = !goAhead && i > 0;
    try { post(co, actor, t.id, goAhead ? `Go ahead with your default: ${t.default_answer}` : text); } finally { co.citing = false; }
  });
  return { answered: open.map((t) => t.id) };
}
