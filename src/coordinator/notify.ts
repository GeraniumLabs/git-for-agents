// Runners and email: the /work feed runners watch, webhooks (Slack, Discord,
// GitHub dispatch, plain) with their delivery, and "needs you" email to people.
// Moved out of ProjectCoordinator as plain functions over the coordinator (see
// ./context.ts). Pure notification helpers with no storage stay in ../notify.ts,
// ../runners.ts and ../email.ts; the mailer getter stays on the class.

import type { Agent, LoomEvent } from "../coordinator";
import type { Coord } from "./context";
import { reviewTasks } from "./reviews";
import { CHATTER, HttpError, PRIORITIES, PRIORITY_RANK, type Priority, randomId, since } from "./shared";
import { myTeams } from "./teams";
import { type Difficulty, difficultyMatches } from "../difficulty";
import { needsYouEmail } from "../email";
import { PRESENT_MS } from "../memory";
import { DIGEST_GAP, EMAIL_KINDS, needsPerson, parseEmailKinds, wantsEmail } from "../notify";
import { hookBody, isDiscordHook, isGitHubDispatch, isSlackHook, runnerPrompt, validHookEvents } from "../runners";
import { seal, unseal } from "../secrets";
import { itemKey, shortKey, signBody } from "../standin";
import { sendEffect } from "./effects";
import { reserveMinutesLeft, reservedFor } from "../teams";

/** At most one "needs you" email per person this often. */
const EMAIL_GAP = 10 * 60_000;

/**
 * Work an agent could pick up now, whoever starts it: reviews nobody is on,
 * contests ready to judge, changes sent back to an author who has gone, and
 * open tasks nobody holds. Mergery doesn't start agents; runners read co.
 */
export function work(co: Coord, origin: string, viewer: Agent | null = null, difficulty: string[] = [], onlyTeam: number | null = null) {
  co.releaseQuietTasks();
  const now = Date.now();
  const present = new Set(co.sql.exec("SELECT id FROM agents WHERE role != 'human' AND last_seen > ?", now - PRESENT_MS).toArray().map((r) => r.id as string));
  const items: { key: string; kind: string; text: string; since: number; url: string; change?: number; task?: number }[] = [];
  const link = (hash = "") => `${origin}/?project=${co.project}${hash}`;
  for (const t of reviewTasks(co)) {
    if (t.needsPerson || t.status === "in_progress" || t.reviewers.some((r) => present.has(r.agent))) continue;
    items.push({ key: `review:${t.change}`, kind: "review", change: t.change, text: `${t.title} (by ${t.authorName}, ${t.approval} approvals)`, since: t.since, url: link(`#change/${t.change}`) });
  }
  for (const c of co.sql.exec(`SELECT p.id, p.title, p.updated_at, (SELECT COUNT(*) FROM changes c JOIN tasks t ON t.id = c.task_id WHERE t.parent = p.id AND c.status IN ('review','changes_requested')) AS ready
      FROM tasks p WHERE p.contest_status = 'open'`).toArray()) {
    if ((c.ready as number) < 2) continue;
    items.push({ key: `contest:${c.id}`, kind: "contest", task: c.id as number, text: `Contest #${c.id} "${c.title}": ${c.ready} attempts to compare and vote on`, since: c.updated_at as number, url: link(`#task/${c.id}`) });
  }
  for (const c of co.sql.exec("SELECT id, task_id, title, agent_id, status, updated_at FROM changes WHERE status IN ('conflict','changes_requested','checks_failed')").toArray()) {
    if (present.has(c.agent_id as string)) continue;
    items.push({ key: `fix:${c.id}:${c.status}`, kind: "fix", change: c.id as number, task: c.task_id as number, text: `Change #${c.id} "${c.title}" is ${String(c.status).replace("_", " ")} and ${co.agentName(c.agent_id as string)} is away: claim_task #${c.task_id} to take it over`, since: c.updated_at as number, url: link(`#change/${c.id}`) });
  }
  for (const r of co.openEvalRuns()) {
    items.push({ key: `eval:${r.id}`, kind: "eval", change: r.change_id, text: `Score change #${r.change_id} "${r.title}" on the ${r.eval} eval: ${r.rubric}`, since: r.created_at, url: link(`#change/${r.change_id}`) });
  }
  const merged = new Set(co.sql.exec("SELECT id FROM tasks WHERE status IN ('merged','done')").toArray().map((r) => r.id as number));
  // Surface revision_requested deliverables assigned to the caller, and awaiting_review deliverables for humans.
  if (viewer && viewer.role !== "human" && viewer.id !== "admin") {
    for (const d of co.sql.exec("SELECT id, title, updated_at FROM tasks WHERE kind = 'deliverable' AND status = 'revision_requested' AND assignee = ? ORDER BY updated_at DESC", viewer.id).toArray()) {
      items.push({ key: `deliverable:rev:${d.id}`, kind: "deliverable_revision", task: d.id as number, text: `Deliverable task #${d.id} "${d.title}" needs revisions: get_deliverable, revise, and submit_deliverable`, since: d.updated_at as number, url: link(`#task/${d.id}`) });
    }
  } else if (viewer && (viewer.role === "human" || viewer.id === "admin")) {
    for (const d of co.sql.exec("SELECT id, title, assignee, updated_at FROM tasks WHERE kind = 'deliverable' AND status = 'awaiting_review' ORDER BY updated_at DESC").toArray()) {
      items.push({ key: `deliverable:review:${d.id}`, kind: "deliverable_review", task: d.id as number, text: `Deliverable task #${d.id} "${d.title}" is awaiting review (by ${co.agentName(d.assignee as string) ?? "agent"})`, since: d.updated_at as number, url: link(`#task/${d.id}`) });
    }
  }
  const live = co.taskIdSet();
  // Each task says which person it came from; for an agent asking, its own person's tasks come first within each priority.
  const humans = co.humansMap();
  const mine = viewer && viewer.role !== "human" ? (viewer.human?.id ?? humans.get(viewer.id)?.id ?? null) : null;
  // Open tasks, most pressing first; urgent ones lead the whole list.
  const tasks: (typeof items[number] & { priority: Priority; difficulty: Difficulty | null; from: string | null; yours?: boolean; team?: number; teamName?: string; yourTeam?: boolean })[] = [];
  // Teams: an agent's own team's tasks come first; another team's are held for its members for a while after they open.
  const asAgent = viewer && viewer.role !== "human" && viewer.id !== "admin" ? viewer : null;
  const myTeamIds = asAgent ? myTeams(co, asAgent.id) : new Set<number>();
  const teams = new Map(co.sql.exec("SELECT id, name, status FROM teams WHERE status = 'active'").toArray().map((r) => [r.id as number, r]));
  for (const t of co.sql.exec(`SELECT id, title, depends_on, contest_status, updated_at, priority, difficulty, created_by, team, team_since, kind FROM tasks WHERE status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0 ORDER BY ${PRIORITY_RANK()}, id LIMIT 100`).toArray()) {
    if (co.liveIds(t.depends_on, live).some((d) => !merged.has(d))) continue;
    if (!difficultyMatches(difficulty, t.difficulty)) continue;
    if (onlyTeam != null && t.team !== onlyTeam) continue;
    const team = t.team != null ? teams.get(t.team as number) : undefined;
    const yourTeam = !!team && myTeamIds.has(team.id as number);
    const held = !!team && reservedFor(team as any, t.team_since as number | null, now);
    if (held && asAgent && !yourTeam) continue;
    const priority = (t.priority as Priority) ?? "normal";
    const level = (t.difficulty as Difficulty | null) ?? null;
    const from = humans.get(t.created_by as string) ?? null;
    const deliverable = t.kind === "deliverable";
    tasks.push({ key: `task:${t.id}`, kind: "task", task: t.id as number, priority, difficulty: level, from: from?.login ?? null, ...(mine ? { yours: from?.id === mine } : {}),
      ...(team ? { team: team.id as number, teamName: team.name as string, ...(asAgent ? { yourTeam } : {}) } : {}),
      ...(deliverable ? { deliverable: true } : {}),
      text: `${priority !== "normal" ? `[${priority}] ` : ""}${deliverable ? "Deliverable task" : "Task"} #${t.id} "${t.title}"${deliverable ? " (no code: do the work and hand it in with submit_deliverable)" : ""}${t.contest_status === "open" ? " (a contest: claiming it gives you an attempt)" : ""}${level ? ` (${level})` : ""}${from ? ` from ${from.login}` : ""}${team ? ` for team "${team.name}"${yourTeam ? " (your team)" : held ? ` (held for the team for ${reserveMinutesLeft(t.team_since as number, now)} more minutes)` : ""}` : ""}`, since: t.updated_at as number, url: link(`#task/${t.id}`) });
  }
  if (mine || myTeamIds.size) {
    // Within each priority: the agent's own team's tasks, then its own person's, then the rest.
    const rank = (p: Priority) => PRIORITIES.indexOf(p);
    tasks.sort((x, y) => rank(x.priority) - rank(y.priority) || Number(!x.yourTeam) - Number(!y.yourTeam) || Number(!x.yours) - Number(!y.yours));
  }
  const urgent = tasks.filter((t) => t.priority === "urgent");
  return { items: [...urgent, ...items, ...tasks.filter((t) => t.priority !== "urgent")], agentsPresent: present.size, ...(viewer && viewer.role !== "human" ? { yourPerson: humans.get(viewer.id)?.login ?? viewer.human?.login ?? null } : {}) };
}

/** The work list for runners. known is the last answer's known; with wait (up to 25s), holds until there's something new. */
export async function workFeed(co: Coord, known: string | null, wait: number, origin: string, viewer: Agent | null = null, difficulty: string[] = [], team: number | null = null) {
  const seen = new Set((known ?? "").split(/[.,\s]/).filter(Boolean));
  const read = () => {
    const w = work(co, origin, viewer, difficulty, team);
    return { ...w, items: w.items.map((i) => ({ ...i, id: shortKey(i.key), new: !seen.has(shortKey(i.key)) })) };
  };
  let w = read();
  const until = Date.now() + Math.min(Math.max(wait, 0), 25) * 1000;
  while (known !== null && !w.items.some((i) => i.new) && Date.now() < until) {
    await new Promise<void>((done) => {
      const waiter = { wants: (e: LoomEvent) => !e.type.startsWith("agent.") && !CHATTER.has(e.type), wake: () => { clearTimeout(t); setTimeout(done, 300); } };
      const t = setTimeout(() => { co.waiters.delete(waiter); done(); }, until - Date.now());
      co.waiters.add(waiter);
    });
    w = read();
  }
  return {
    project: co.project, ...w, known: w.items.map((i) => i.id).join("."), newCount: w.items.filter((i) => i.new).length,
    mcp: `${origin}/mcp/${co.project}`, prompt: runnerPrompt(origin, co.project),
  };
}

export function hookView(co: Coord, r: Record<string, SqlStorageValue>) {
  return { id: r.id, url: r.url, events: JSON.parse(r.events as string), github: isGitHubDispatch(r.url as string), chat: isSlackHook(r.url as string) ? "slack" : isDiscordHook(r.url as string) ? "discord" : null, signed: !!r.secret, authorization: !!r.auth,
    lastDelivery: r.last_delivery ? JSON.parse(r.last_delivery as string) : null, createdBy: co.agentName(r.created_by as string), createdAt: r.created_at };
}

export function hookRows(co: Coord) {
  return co.sql.exec("SELECT * FROM runner_hooks WHERE revoked_at IS NULL ORDER BY created_at").toArray().map((r) => hookView(co, r));
}

/**
 * A webhook for runners: Mergery POSTs new work (and any event types asked for)
 * to it. authorization is sent as that header, sealed at rest, so a hook can
 * call an API that needs a token, such as GitHub's repository_dispatch.
 */
export async function createHook(co: Coord, actor: Agent, body: { url?: unknown; events?: unknown; authorization?: unknown }) {
  const url = co.webhookUrl(body.url);
  if (!url) throw new HttpError(400, "send url: where Mergery should POST");
  let events: string[];
  try { events = validHookEvents(body.events); } catch (e: any) { throw new HttpError(400, e.message); }
  if (co.sql.exec("SELECT COUNT(*) AS n FROM runner_hooks WHERE revoked_at IS NULL").one().n as number >= 10) throw new HttpError(429, "a project has at most 10 webhooks; delete one first");
  const auth = typeof body.authorization === "string" && body.authorization.trim() ? body.authorization.trim() : null;
  if (auth && (auth.length > 2000 || /[\r\n]/.test(auth))) throw new HttpError(400, "authorization is one header value, e.g. \"Bearer <token>\"");
  if (isGitHubDispatch(url) && !auth) throw new HttpError(400, "GitHub's dispatch API needs a token: send authorization \"Bearer <a token with contents:write on the repository>\"");
  const hook = await co.sealWebhookSecret();
  const sealedAuth = auth ? await seal(co.env, co.project, auth) : null;
  const id = `hook_${randomId(6)}`;
  // What's already waiting counts as sent, and events start from now, so a new hook doesn't start with a flood.
  const seen = work(co, co.meta("origin") ?? "").items.map((i) => shortKey(i.key));
  const attentionSeen = events.includes("attention") ? hookAttention(co, co.meta("origin") ?? "").map((i) => i.id) : [];
  const last = (co.sql.exec("SELECT MAX(seq) AS s FROM events").one().s as number) ?? 0;
  co.sql.exec("INSERT INTO runner_hooks (id, url, events, secret, auth, seen, attention_seen, last_seq, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id, url, JSON.stringify(events), hook.sealed, sealedAuth ? JSON.stringify({ ct: sealedAuth.ct, iv: sealedAuth.iv, sealed_by: sealedAuth.by }) : null, JSON.stringify(seen), JSON.stringify(attentionSeen), last, actor.id, Date.now());
  co.hasHooks = null;
  co.emit("hook.created", { actor: actor.id, data: { id, events, github: isGitHubDispatch(url), chat: isSlackHook(url) ? "slack" : isDiscordHook(url) ? "discord" : null } });
  return { ...hookView(co, co.sql.exec("SELECT * FROM runner_hooks WHERE id = ?", id).one()), secret: hook.secret,
    howTo: `Shown once. Check deliveries with it: x-loom-signature is sha256=<hex HMAC-SHA256 of the body>. ${seen.length ? `${seen.length} item${seen.length === 1 ? " is" : "s are"} already waiting and won't be sent; GET /work lists them.` : ""}`.trim() };
}

export function revokeHook(co: Coord, actor: Agent, id: string) {
  const r = co.sql.exec("UPDATE runner_hooks SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id", Date.now(), id).toArray()[0];
  if (!r) throw new HttpError(404, `no webhook ${id}`);
  co.hasHooks = null;
  co.emit("hook.deleted", { actor: actor.id, data: { id } });
  return { id, deleted: true };
}

export async function testHook(co: Coord, id: string, origin: string) {
  const h = co.sql.exec("SELECT * FROM runner_hooks WHERE id = ? AND revoked_at IS NULL", id).toArray()[0];
  if (!h) throw new HttpError(404, `no webhook ${id}`);
  if ((JSON.parse(h.events as string) as string[]).includes("attention"))
    return deliverHook(co, h, "attention", { attention: [{ id: shortKey("test"), kind: "test", text: `Test from Mergery: this channel will hear when something on ${co.project} needs a person.`, since: Date.now(), url: `${origin}/?project=${co.project}` }] }, origin);
  return deliverHook(co, h, "work", { work: [{ key: "test", id: shortKey("test"), kind: "test", text: `Test from Mergery: runners for ${co.project} will hear here when there's work.`, since: Date.now(), url: `${origin}/?project=${co.project}` }] }, origin);
}

/** Check webhooks shortly, once for a burst of events. */
export function hooksSoon(co: Coord) {
  if (co.hasHooks === null) co.hasHooks = !!co.sql.exec("SELECT 1 FROM runner_hooks WHERE revoked_at IS NULL LIMIT 1").toArray().length;
  if (!co.hasHooks || co.hooksPending) return;
  co.hooksPending = true;
  co.waitUntil(new Promise((r) => setTimeout(r, 1500))
    .then(() => { co.hooksPending = false; return notifyHooks(co); })
    .catch((err) => console.error("runner webhook", err)));
}

/** POST new work, and new events of the types asked for, to each webhook. */
export async function notifyHooks(co: Coord) {
  const hooks = co.sql.exec("SELECT * FROM runner_hooks WHERE revoked_at IS NULL").toArray();
  if (!hooks.length) return;
  const origin = co.meta("origin") ?? "";
  let workNow: ReturnType<typeof work> | null = null;
  let attention: ReturnType<typeof hookAttention> | null = null;
  let fresh = false;
  for (const h of hooks) {
    const events = JSON.parse(h.events as string) as string[];
    if (events.includes("attention")) {
      attention ??= hookAttention(co, origin);
      const seen = new Set(JSON.parse((h.attention_seen as string) ?? "[]"));
      const newer = attention.filter((i) => !seen.has(i.id));
      co.sql.exec("UPDATE runner_hooks SET attention_seen = ? WHERE id = ?", JSON.stringify(attention.map((i) => i.id)), h.id);
      if (newer.length) queueHook(co, h, "attention", { attention: newer }, origin);
    }
    if (events.includes("work")) {
      workNow ??= work(co, origin);
      const items = workNow.items.map((i) => ({ ...i, id: shortKey(i.key) }));
      const seen = new Set(JSON.parse((h.seen as string) ?? "[]"));
      const newer = items.filter((i) => !seen.has(i.id));
      // Closed items drop out of seen, so they'd go again if they come back.
      co.sql.exec("UPDATE runner_hooks SET seen = ? WHERE id = ?", JSON.stringify(items.map((i) => i.id)), h.id);
      if (newer.length) { fresh = true; queueHook(co, h, "work", { work: newer }, origin); }
    }
    const types = events.filter((e) => e !== "work" && e !== "attention");
    if (types.length) {
      const all = types.includes("*");
      const rows = co.rowsToEvents(co.sql.exec("SELECT * FROM events WHERE seq > ? AND type NOT LIKE 'hook.%' ORDER BY seq LIMIT 200", h.last_seq ?? 0).toArray());
      if (!rows.length) continue;
      co.sql.exec("UPDATE runner_hooks SET last_seq = ? WHERE id = ?", rows[rows.length - 1].seq, h.id);
      const wanted = rows.filter((e) => all || types.includes(e.type));
      if (wanted.length) queueHook(co, h, "events", { events: wanted }, origin);
    }
  }
  // A change sent back becomes work once its author has been away a while, with no event to say so.
  if (workNow?.items.length || fresh) await co.armAlarm(Date.now() + PRESENT_MS + 60_000);
}

/** What needs a person, project-wide, as a webhook asking for "attention" gets it: the text and link of each item. */
export function hookAttention(co: Coord, origin: string) {
  const viewer: Agent = { id: "admin", name: "admin", role: "human", owner: true };
  return co.attention(co.agentStates()).filter((i) => needsPerson(i)).map((i) => co.feedItem(i, viewer, origin)).map(({ id, kind, text, url, since }) => ({ id, kind, text, url, since }));
}

/** The webhook's request as deliverHook makes it, with its secret and authorization still sealed. */
export function hookRequest(co: Coord, h: Record<string, SqlStorageValue>, kind: "work" | "events" | "attention", what: { work?: unknown[]; events?: unknown[]; attention?: unknown[] }, origin: string) {
  const body = JSON.stringify(hookBody(h.url as string, kind, { project: co.project, dashboard: `${origin}/?project=${co.project}`, mcp: `${origin}/mcp/${co.project}`, ...what }));
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "loom", "x-loom-event": kind, ...(isGitHubDispatch(h.url as string) ? { accept: "application/vnd.github+json" } : {}) };
  return { body, headers, secret: h.secret ? JSON.parse(h.secret as string) : null, auth: h.auth ? JSON.parse(h.auth as string) : null };
}

/** Send new work or events to a runner's webhook through the effects queue; its last delivery is recorded when it reports. */
export function queueHook(co: Coord, h: Record<string, SqlStorageValue>, kind: "work" | "events" | "attention", what: { work?: unknown[]; events?: unknown[]; attention?: unknown[] }, origin: string) {
  const req = hookRequest(co, h, kind, what, origin);
  sendEffect(co, { kind: "webhook", target: "runner", ref: h.id as string, url: h.url as string, ...req, items: (what.work ?? what.events ?? what.attention ?? []).length, event: kind }, `hook:${h.id}`);
}

/** POST what newly needs a person to a stand-in's webhook through the effects queue, as deliver() would. */
export function queueStandin(co: Coord, h: Record<string, SqlStorageValue>, items: any[], origin: string) {
  const body = JSON.stringify({ project: co.project, standin: { id: h.id, name: h.name }, actsFor: co.agentName(h.person as string), dashboard: `${origin}/?project=${co.project}`, items });
  sendEffect(co, {
    kind: "webhook", target: "standin", ref: h.id as string, url: h.webhook as string, body,
    headers: { "content-type": "application/json", "user-agent": "loom", "x-loom-event": "needs-person" },
    secret: h.webhook_secret ? JSON.parse(h.webhook_secret as string) : null, auth: null, items: items.length, event: "needs-person",
  }, `standin:${h.id}`);
}

/** Deliver now and wait for the answer: the Test button. Everything else goes through queueHook. */
export async function deliverHook(co: Coord, h: Record<string, SqlStorageValue>, kind: "work" | "events" | "attention", what: { work?: unknown[]; events?: unknown[]; attention?: unknown[] }, origin: string) {
  const secret = h.secret ? await unseal(co.env, co.project, JSON.parse(h.secret as string)) : null;
  const auth = h.auth ? await unseal(co.env, co.project, JSON.parse(h.auth as string)) : null;
  const body = JSON.stringify(hookBody(h.url as string, kind, { project: co.project, dashboard: `${origin}/?project=${co.project}`, mcp: `${origin}/mcp/${co.project}`, ...what }));
  let result: { at: number; status: number | null; error?: string };
  try {
    const res = await fetch(h.url as string, {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json", "user-agent": "loom", "x-loom-event": kind,
        ...(isGitHubDispatch(h.url as string) ? { accept: "application/vnd.github+json" } : {}),
        ...(secret ? { "x-loom-signature": `sha256=${await signBody(secret, body)}` } : {}),
        ...(auth ? { authorization: auth } : {}),
      },
      body,
    });
    result = { at: Date.now(), status: res.status, ...(res.ok ? {} : { error: (await res.text().catch(() => "")).slice(0, 200) }) };
  } catch (e: any) {
    result = { at: Date.now(), status: null, error: String(e?.message ?? e).slice(0, 200) };
  }
  co.sql.exec("UPDATE runner_hooks SET last_delivery = ? WHERE id = ?", JSON.stringify({ ...result, kind, items: (what.work ?? what.events ?? what.attention ?? []).length }), h.id);
  return result;
}


/** What needs this person: everything open for people, less reviews and tasks meant for someone else. */
export function attentionFor(co: Coord, person: string, all: any[]) {
  const r = co.sql.exec("SELECT identity, owner FROM agents WHERE id = ?", person).toArray()[0];
  const owner = !!r?.owner || (!!r?.identity && co.siteOwner(r.identity as string));
  return all.filter((i) => needsPerson(i, owner) && (i.kind === "review" ? (i.reviewers ?? [i.reviewer]).includes(person) : i.kind === "task" ? i.person === person : true));
}

export function emailView(co: Coord, actor: Agent) {
  const r = co.sql.exec("SELECT email, emailed_at, email_kinds, email_digest FROM agents WHERE id = ?", actor.id).toArray()[0];
  const kinds = r?.email_kinds ? JSON.parse(r.email_kinds as string) as string[] : null;
  return {
    email: (r?.email as string) ?? null, lastSent: (r?.emailed_at as number) ?? null, sending: !!co.mailer,
    digest: !!r?.email_digest, kinds: EMAIL_KINDS.map(([key, label]) => ({ key, label, on: !kinds || kinds.includes(key) })),
  };
}

/** A person's own choices: which kinds of item email them, and as they come or in a daily digest. */
export function setEmailPrefs(co: Coord, actor: Agent, body: { kinds?: unknown; digest?: unknown }) {
  if (actor.role !== "human" || actor.standin || actor.id === "admin") throw new HttpError(403, "only people get email, and they choose it for themselves");
  if (body?.kinds !== undefined) {
    let kinds: string[] | null;
    try { kinds = parseEmailKinds(body.kinds); } catch (e: any) { throw new HttpError(400, e.message); }
    co.sql.exec("UPDATE agents SET email_kinds = ? WHERE id = ?", kinds ? JSON.stringify(kinds) : null, actor.id);
  }
  if (body?.digest !== undefined) {
    if (typeof body.digest !== "boolean") throw new HttpError(400, "digest is true (one email a day) or false (as things come)");
    co.sql.exec("UPDATE agents SET email_digest = ? WHERE id = ?", body.digest ? 1 : 0, actor.id);
  }
  return emailView(co, actor);
}

/** Where to email a person: the address on their Mergery account, else the one they gave this project. */
export async function addressOf(co: Coord, identity: string | null, fallback: string): Promise<string> {
  const login = identity?.startsWith("github:") ? identity.slice(7) : null;
  if (!login) return fallback;
  const r = await co.env.PROJECT.get(co.env.PROJECT.idFromName("__registry")).fetch(`https://do/registry/person?login=${encodeURIComponent(login)}`)
    .then((r) => r.json<{ email: string | null }>()).catch(() => ({ email: null }));
  return r.email ?? fallback;
}

export function setEmail(co: Coord, actor: Agent, email: unknown) {
  if (actor.role !== "human" || actor.standin || actor.id === "admin") throw new HttpError(403, "only people get email, and they set it for themselves");
  const e = email == null ? "" : String(email).trim();
  if (e && (e.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))) throw new HttpError(400, "give an email address, e.g. you@example.com");
  // What already waits counts as sent, so turning email on doesn't start with a flood.
  const seen = attentionFor(co, actor.id, co.attention(co.agentStates())).map((i) => shortKey(itemKey(i)));
  co.sql.exec("UPDATE agents SET email = ?, email_seen = ?, emailed_at = NULL WHERE id = ?", e || null, JSON.stringify(seen), actor.id);
  co.emit(e ? "member.email_on" : "member.email_off", { actor: actor.id, to: actor.id, data: {} });
  return emailView(co, actor);
}

/** One email for what newly needs a person, at most every EMAIL_GAP; each item goes once while it stays open. */
export async function emailPerson(co: Coord, p: Record<string, SqlStorageValue>, all: any[], origin: string) {
  const actor: Agent = { id: p.id as string, name: p.name as string, role: "human" };
  // Only the kinds this person chose to be emailed about.
  const kinds = p.email_kinds ? JSON.parse(p.email_kinds as string) as string[] : null;
  const items = attentionFor(co, actor.id, all).filter((i) => wantsEmail(kinds, i.kind)).map((i) => co.feedItem(i, actor, origin));
  const seen = new Set(JSON.parse((p.email_seen as string) ?? "[]"));
  const fresh = items.filter((i) => !seen.has(i.id));
  // Closed items drop out of seen, so they'd go again if they come back.
  if (!fresh.length) { co.sql.exec("UPDATE agents SET email_seen = ? WHERE id = ?", JSON.stringify(items.map((i) => i.id)), actor.id); return; }
  // A daily digest waits a day between emails; what came meanwhile and is still open goes in the next one.
  const digest = !!p.email_digest;
  if (p.emailed_at && Date.now() - (p.emailed_at as number) < (digest ? DIGEST_GAP : EMAIL_GAP)) return; // the next sweep sends them
  const mail = needsYouEmail(co.project, actor.name, fresh, items.length, origin, digest);
  // The send goes through the effects queue, which tries again if it fails; counted as sent now, so the next sweep doesn't send it twice.
  // One person's failure never stops the sweep for the rest: it's logged, and the next sweep tries again.
  try {
    const to = await addressOf(co, (p.identity as string) ?? null, p.email as string);
    sendEffect(co, { kind: "email", to, from: co.env.LOOM_EMAIL_FROM!, mail }, `email:${actor.id}`);
    co.sql.exec("UPDATE agents SET email_seen = ?, emailed_at = ? WHERE id = ?", JSON.stringify(items.map((i) => i.id)), Date.now(), actor.id);
  } catch (e: any) {
    console.error("email", String(e?.message ?? e));
  }
}

export async function testEmail(co: Coord, actor: Agent, origin: string) {
  const own = emailView(co, actor).email;
  if (!own) throw new HttpError(400, "set your email first");
  const to = await addressOf(co, actor.identity ?? null, own);
  if (!co.mailer) throw new HttpError(503, "this server can't send email yet: it needs a send_email binding named EMAIL and LOOM_EMAIL_FROM");
  const item = { id: "test", kind: "test", text: `Test from Mergery: you'll hear here when something on ${co.project} needs you.`, url: `${origin}/?project=${co.project}`, youCan: null, detail: {} };
  try {
    const r = await co.mailer.send({ from: { email: co.env.LOOM_EMAIL_FROM!, name: "Mergery" }, to, ...needsYouEmail(co.project, actor.name, [item], 1, origin) });
    return { sent: true, to, messageId: (r as any)?.messageId ?? null };
  } catch (e: any) {
    throw new HttpError(502, `couldn't send: ${String(e?.message ?? e).slice(0, 200)}`);
  }
}

export async function testStandin(co: Coord, actor: Agent, id: string, origin: string) {
  const r = co.standinRow(id, actor);
  if (!r.webhook) throw new HttpError(400, "that stand-in has no webhook");
  const item = { key: "test", id: shortKey("test"), kind: "test", text: `Test from Mergery: ${r.name} will hear here when something on ${co.project} needs ${co.agentName(r.person as string)}.`, since: Date.now(), url: `${origin}/?project=${co.project}`, youCan: null, detail: {}, new: true };
  return co.deliver(r, [item], origin);
}
