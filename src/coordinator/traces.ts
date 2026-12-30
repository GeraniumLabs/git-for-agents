// Session traces, OpenTelemetry streams and attachments: what an agent saw,
// thought and did, kept with its change, and the files agents post. Moved out of
// ProjectCoordinator as plain functions over the coordinator (see ./context.ts).
// Parsing, redaction and OTLP shapes with no storage stay in ../traces.ts.

import type { Agent } from "../coordinator";
import { profile } from "./activity";
import type { Coord } from "./context";
import { HttpError, LIVE_TRACE, TRACE_LOG_PLACES, json, randomId, sha256 } from "./shared";
import { AttachmentError, bytesOf, checkSize, cleanName, sha256 as digestOf, kindOf, serveHeaders, typeOf } from "../attachments";
import { type FileChange } from "../gitops";
import { KEY_KINDS, type KeyKind } from "../secrets";
import { MAX_TRACE_BYTES, PARSER_VERSION, STEP_FORMAT, needsReread, rereadLog, type Step, TRACE_SOURCES, type TraceSource, checkPattern, detectSource, dropThoughts, gunzip, gzip, intentOf, intentToOtlp, mentionsOf, otelSetup, otlpLogLines, parseTrace, redact, sessionUrlOf, sha256Hex, statedIntent, toOtlp, traceKeys } from "../traces";

/** attach_trace's upload links: an hour, a few dozen uploads. */
const TRACE_LINK_MS = 3600_000;
const TRACE_LINK_USES = 50;

export function setTraceSettings(co: Coord, body: { thoughts?: boolean; agentsCanRead?: boolean; redact?: string[]; askAll?: boolean; public?: boolean }) {
  const cfg = co.traceSettings;
  if (body.public !== undefined) cfg.public = !!body.public;
  if (body.thoughts !== undefined) cfg.thoughts = !!body.thoughts;
  if (body.askAll !== undefined) cfg.askAll = !!body.askAll;
  if (body.agentsCanRead !== undefined) cfg.agentsCanRead = !!body.agentsCanRead;
  if (body.redact !== undefined) {
    if (!Array.isArray(body.redact) || body.redact.length > 50) throw new HttpError(400, "traces.redact is a list of up to 50 regular expressions");
    for (const p of body.redact) { const bad = checkPattern(p); if (bad) throw new HttpError(400, bad); }
    cfg.redact = body.redact;
  }
  co.setMeta("trace_settings", JSON.stringify(cfg));
}


export function canReadTraces(co: Coord, actor: Agent): boolean {
  if (actor.role === "human") return !actor.standin;
  return co.traceSettings.agentsCanRead;
}

export function assertCanReadTraces(co: Coord, actor: Agent) {
  if (canReadTraces(co, actor)) return;
  throw new HttpError(403, actor.role === "human" ? "a stand-in key can't read traces" : "only the project's people can read traces; an owner can let agents read them in Settings");
}

export function traceCount(co: Coord, changeId: number): number {
  return co.sql.exec(`SELECT COUNT(*) AS n FROM traces WHERE ${LIVE_TRACE} AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?))`, changeId, changeId).one().n as number;
}

export function traceView(co: Coord, r: any) {
  return {
    id: r.id, agent: r.agent_id, agentName: co.agentName(r.agent_id), source: r.source, sessionId: r.session_id, runner: r.runner, sessionUrl: r.session_url ?? null,
    task: r.task_id, change: r.change_id, changes: JSON.parse(r.links ?? "[]"), models: JSON.parse(r.models ?? "[]"),
    startedAt: r.started_at, endedAt: r.ended_at, steps: r.step_count, loomCalls: r.loom_calls, tokensIn: r.tokens_in, tokensOut: r.tokens_out, costUsd: r.cost_usd,
    size: r.size, stored: r.stored, redactions: r.redactions, redactionKinds: JSON.parse(r.redaction_kinds ?? "{}"), thoughts: !!r.thoughts,
    createdAt: r.created_at, updatedAt: r.updated_at, expiresAt: r.expires_at,
    sha256: r.sha256 ?? null, originalSha256: r.original_sha256 ?? null, version: r.version ?? 1, supersededBy: r.superseded_by ?? null,
    removed: r.removed_at ? { at: r.removed_at, by: r.removed_by, byName: r.removed_by ? co.agentName(r.removed_by) : null, reason: r.removed_reason } : null,
    url: `/api/projects/${co.project}/traces/${r.id}/raw`,
  };
}

export function traceRow(co: Coord, id: number) {
  const r = co.sql.exec("SELECT * FROM traces WHERE id = ?", id).toArray()[0];
  if (!r) throw new HttpError(404, `no trace ${id}`);
  return r as any;
}

export async function listTraces(co: Coord, q: URLSearchParams) {
  await flushOtlpFor(co);
  await pruneTraces(co);
  await rereadSome(co);
  const limit = Math.min(Number(q.get("limit") ?? 100) || 100, 500);
  const change = q.get("change"), task = q.get("task"), agent = q.get("agent");
  // Earlier versions and removed traces stay on record; ?history=1 lists them too.
  const live = q.get("history") === "1" ? "1 = 1" : LIVE_TRACE;
  let rows;
  if (change) rows = co.sql.exec(`SELECT * FROM traces WHERE ${live} AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?)) ORDER BY id DESC LIMIT ?`, Number(change), Number(change), limit);
  else if (task) rows = co.sql.exec(`SELECT * FROM traces WHERE ${live} AND task_id = ? ORDER BY id DESC LIMIT ?`, Number(task), limit);
  else if (agent && !q.has("model") && !q.has("person") && !q.has("unlinked") && !q.has("before")) rows = co.sql.exec(`SELECT * FROM traces WHERE ${live} AND agent_id = ? ORDER BY id DESC LIMIT ?`, profile(co, agent).agent.id, limit);
  else return listSessions(co, q, live, limit);
  const used = storedTraceBytes(co);
  return { traces: rows.toArray().map((r) => traceView(co, r)), used, limits: co.traceLimits };
}

/**
 * The project's sessions, for the Sessions page: every trace, also those no change links to (an abandoned attempt,
 * a research session, one that hit a refusal), filtered by agent, model, the person the agent works for, and
 * "not linked to a change". Pages with ?before=<id>. Facets list who and what there is to filter by.
 */
export function listSessions(co: Coord, q: URLSearchParams, live: string, limit: number) {
  const where = [live], args: unknown[] = [];
  const humans = co.humansMap();
  if (q.get("agent")) { where.push("agent_id = ?"); args.push(profile(co, q.get("agent")!).agent.id); }
  if (q.get("model")) { where.push("EXISTS (SELECT 1 FROM json_each(traces.models) WHERE value = ?)"); args.push(q.get("model")); }
  if (q.get("person")) {
    const ids = [...humans].filter(([, h]) => h.login === q.get("person")).map(([id]) => id);
    if (!ids.length) where.push("0");
    else { where.push(`agent_id IN (${ids.map(() => "?").join(",")})`); args.push(...ids); }
  }
  if (q.get("unlinked") === "1") where.push("change_id IS NULL AND (links IS NULL OR links = '[]')");
  if (Number(q.get("before"))) { where.push("id < ?"); args.push(Number(q.get("before"))); }
  const rows = co.sql.exec(`SELECT * FROM traces WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...args, limit + 1).toArray();
  const more = rows.length > limit;
  const traces = rows.slice(0, limit).map((r: any) => ({ ...traceView(co, r), person: humans.get(r.agent_id)?.login ?? null, taskTitle: r.task_id ? co.sql.exec("SELECT title FROM tasks WHERE id = ?", r.task_id).toArray()[0]?.title ?? null : null }));
  // What there is to filter by, across every live session.
  const all = co.sql.exec(`SELECT agent_id, models, change_id, links FROM traces WHERE ${LIVE_TRACE}`).toArray();
  const agents = new Map<string, number>(), models = new Map<string, number>(), people = new Map<string, number>();
  let unlinked = 0;
  for (const r of all) {
    agents.set(r.agent_id as string, (agents.get(r.agent_id as string) ?? 0) + 1);
    for (const m of JSON.parse((r.models as string) ?? "[]") as string[]) models.set(m, (models.get(m) ?? 0) + 1);
    const h = humans.get(r.agent_id as string)?.login;
    if (h) people.set(h, (people.get(h) ?? 0) + 1);
    if (r.change_id == null && (!r.links || r.links === "[]")) unlinked++;
  }
  const facet = (m: Map<string, number>, label?: (k: string) => string) => [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ value: k, ...(label ? { label: label(k) } : {}), count: n }));
  return {
    traces, more, total: all.length,
    facets: { agents: facet(agents, (id) => co.agentName(id) ?? id), models: facet(models), people: facet(people), unlinked },
    used: storedTraceBytes(co), limits: co.traceLimits,
  };
}

export function storedTraceBytes(co: Coord): number {
  return co.sql.exec("SELECT COALESCE(SUM(stored), 0) AS n FROM traces").one().n as number;
}

/** A trace's steps, read from R2 (they're never kept in the coordinator). */
export async function traceSteps(co: Coord, id: number): Promise<Step[]> {
  const reread = await rereadTrace(co, id);
  if (reread) return reread;
  const obj = await co.context.get(traceKeys(co.project, id).steps);
  if (!obj) return [];
  return JSON.parse(await gunzip(new Uint8Array(await obj.arrayBuffer())));
}

export async function traceDetail(co: Coord, id: number, q: URLSearchParams) {
  traceRow(co, id);
  await rereadTrace(co, id);
  const r = traceRow(co, id);
  const after = Number(q.get("after") ?? 0) || 0;
  const limit = Math.min(Number(q.get("limit") ?? 200) || 200, 1000);
  const kinds = q.get("kind")?.split(",").filter(Boolean);
  const all = (await traceSteps(co, id)).filter((s) => s.seq > after && (!kinds?.length || kinds.includes(s.kind)));
  const steps = all.slice(0, limit).map((s) => ({ ...s, tool: s.tool ?? null, loomCall: s.loomCall ?? null, model: s.model ?? null, error: !!s.error }));
  return { ...traceView(co, r), stepList: steps, more: all.length > limit ? steps[steps.length - 1].seq : null };
}

/**
 * Steps are read from a log once, when it's uploaded. A log a parser couldn't read then (a format it learned
 * later, a fix since) would keep 0 steps for good, and its change an Intent view with nothing traced in it. So a
 * trace with 0 steps from an older parser is read again from its stored log: its steps, models, tokens and times
 * are replaced if this parser finds steps, and the row is stamped either way so it's read again only after the
 * next parser change. The log and its fingerprints don't change; only what Mergery read from it does.
 * Returns the new steps, or null when there was nothing to do.
 */
export async function rereadTrace(co: Coord, id: number): Promise<Step[] | null> {
  const r = co.sql.exec("SELECT * FROM traces WHERE id = ?", id).toArray()[0] as any;
  if (!needsReread(r)) return null;
  co.sql.exec("UPDATE traces SET parser = ? WHERE id = ?", PARSER_VERSION, id);
  const keys = traceKeys(co.project, id);
  const obj = await co.context.get(keys.log);
  if (!obj) return null;
  const text = await gunzip(new Uint8Array(await obj.arrayBuffer()));
  const parsed = rereadLog(text, r.source, !!r.thoughts);
  if (!parsed) return null;
  const stepsGz = await gzip(JSON.stringify(parsed.steps));
  await co.context.put(keys.steps, stepsGz, { httpMetadata: { contentType: "application/gzip" } });
  const models = parsed.models.length ? parsed.models : JSON.parse(r.models ?? "[]");
  const linkedBefore = r.change_id !== null || (r.links && r.links !== "[]");
  // A trace no change claimed was linked by its times, which it didn't have before: link it now.
  const links = linkedBefore ? JSON.parse(r.links ?? "[]") as number[] : changesDuring(co, r.agent_id, parsed.startedAt, parsed.endedAt);
  const changeId = linkedBefore ? r.change_id : links.length ? links[links.length - 1] : null;
  const taskId = linkedBefore ? r.task_id : changeId !== null ? co.change(changeId).task_id as number : r.task_id;
  co.sql.exec(`UPDATE traces SET source = ?, models = ?, started_at = ?, ended_at = ?, step_count = ?, loom_calls = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?,
    links = ?, change_id = ?, task_id = ?, stored = ? WHERE id = ?`,
    parsed.source, JSON.stringify(models), parsed.startedAt, parsed.endedAt, parsed.steps.length, parsed.steps.filter((x) => x.loomCall && x.kind === "tool_call").length,
    parsed.tokensIn, parsed.tokensOut, parsed.costUsd, JSON.stringify(links), changeId, taskId, obj.size + stepsGz.byteLength, id);
  return parsed.steps;
}

/** A few stale traces per read of the list, so its step counts come right without one call reading every log. */
export async function rereadSome(co: Coord, n = 3) {
  const ids = co.sql.exec(`SELECT id FROM traces WHERE ${LIVE_TRACE} AND (step_count IS NULL OR step_count = 0) AND COALESCE(parser, 0) < ? ORDER BY id DESC LIMIT ?`, PARSER_VERSION, n).toArray().map((x) => x.id as number);
  for (const id of ids) await rereadTrace(co, id);
}

/** The changes an agent had open during a session: the ones it touched between the session's first and last step. */
export function changesDuring(co: Coord, agentId: string, from: number | null, to: number | null, person?: string): number[] {
  if (from === null || to === null) return [];
  const slack = 10 * 60_000;
  // A person's trace key may name their agent differently from how the agent's
  // MCP client named itself, so it links to the changes of any of their own agents.
  const who = person ? "(agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE via = ?))" : "agent_id = ?";
  return co.sql.exec(`SELECT id FROM changes WHERE ${who} AND created_at <= ? AND updated_at >= ? ORDER BY id`, ...(person ? [agentId, person] : [agentId]), to + slack, from - slack).toArray().map((r) => r.id as number);
}

/**
 * Store an agent's session log: secrets out first (the unredacted text is
 * never written), then the log to R2 and its steps to the index. A second
 * upload of the same session by the same agent becomes a new version (hooks
 * upload the whole file each time; append adds to the last version). Earlier
 * versions are kept, so what a reviewer saw can't be swapped out later. Each
 * version is fingerprinted: the log as stored, and the log as received.
 */
/** A short-lived link an agent sends its session log file to with curl, so it never has to paste the log into a tool call.
 *  It uploads as that agent and nothing else, for an hour, and is the only way an agent signed in over OAuth (no key) can send a file. */
export async function traceUploadLink(co: Coord, actor: Agent, body: any, url: URL) {
  if (actor.id === "admin") throw new HttpError(400, "an upload link uploads as an agent; the admin token can POST /traces itself");
  const params: Record<string, string> = {};
  for (const k of ["session", "change", "task", "source", "model"] as const) {
    const v = body?.[k];
    if (v !== undefined && v !== null && v !== "") params[k] = String(v).slice(0, 200);
  }
  try { const s = sessionUrlOf(body?.sessionUrl); if (s) params.sessionUrl = s; } catch (e) { throw new HttpError(400, (e as Error).message); }
  if (params.source && !TRACE_SOURCES.includes(params.source as TraceSource)) throw new HttpError(400, `source is one of ${TRACE_SOURCES.join(", ")}`);
  if (params.change && !Number.isFinite(Number(params.change))) throw new HttpError(400, "change is a change id");
  if (params.task && !Number.isFinite(Number(params.task))) throw new HttpError(400, "task is a task id");
  const now = Date.now();
  co.sql.exec("DELETE FROM trace_upload_links WHERE expires_at < ?", now);
  const token = `mergeryup_${randomId(20)}`;
  const expiresAt = now + TRACE_LINK_MS;
  co.sql.exec("INSERT INTO trace_upload_links (token_hash, agent_id, agent_name, params, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    await sha256(token), actor.id, actor.name, JSON.stringify(params), now, expiresAt);
  const origin = co.meta("origin") ?? (url.hostname !== "do" ? url.origin : "");
  const link = `${origin}/api/projects/${co.project}/traces/upload/${token}`;
  return {
    url: link,
    expiresAt,
    command: `curl -sS --data-binary @<your session log> -H 'content-type: application/octet-stream' '${link}'`,
    howToFindYourLog: TRACE_LOG_PLACES,
    note: "Send the log file itself, not a summary. The link uploads as you, works for an hour, and can be used again within it (same session = a new version). It's a secret: don't put it in a change or a message.",
  };
}

export async function uploadByLink(co: Coord, token: string, req: Request, query: Record<string, string>) {
  const row = co.sql.exec("SELECT * FROM trace_upload_links WHERE token_hash = ?", await sha256(token)).toArray()[0] as any;
  if (!row || row.expires_at < Date.now()) throw new HttpError(401, "this upload link is unknown or has expired; call attach_trace again for a new one");
  if (row.uses >= TRACE_LINK_USES) throw new HttpError(429, `this upload link has been used ${TRACE_LINK_USES} times; call attach_trace for a new one`);
  const agent = co.sql.exec("SELECT id, name, paused FROM agents WHERE id = ?", row.agent_id).toArray()[0];
  if (!agent || agent.paused) throw new HttpError(401, "the agent this upload link was made for is no longer in the project or is paused");
  co.sql.exec("UPDATE trace_upload_links SET uses = uses + 1 WHERE token_hash = ?", row.token_hash);
  const params = { ...JSON.parse(row.params ?? "{}"), ...query, runner: "upload link" };
  return await uploadTrace(co, { id: agent.id as string, name: agent.name as string, role: "builder" }, req, params, true);
}

export async function uploadTrace(co: Coord, actor: Agent, req: Request, body: any, raw: boolean) {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (raw && declared > MAX_TRACE_BYTES) throw new HttpError(413, `a trace is at most ${MAX_TRACE_BYTES / 1024 / 1024} MB`);
  let text = raw ? await req.text() : typeof body.text === "string" ? body.text : "";
  if (!text.trim()) throw new HttpError(400, "send the session log as the request body, or as text");
  // Whoever holds the original log can show it's the one Mergery received, though Mergery only keeps it redacted.
  const originalSha = await sha256Hex(text);
  const wanted = body.source ? String(body.source) : null;
  if (wanted && !TRACE_SOURCES.includes(wanted as TraceSource)) throw new HttpError(400, `source is one of ${TRACE_SOURCES.join(", ")}`);
  const settings = co.traceSettings;
  const sessionGiven = body.session ? String(body.session).slice(0, 200) : null;
  const append = body.append === true || body.append === "1" || body.append === "true";

  // An earlier upload of this session: replaced, or added to.
  const sessionOf = sessionGiven ?? parseTrace(text.slice(0, 200_000), (wanted as TraceSource) ?? detectSource(text), false).sessionId;
  const earlier = sessionOf ? co.sql.exec(`SELECT * FROM traces WHERE agent_id = ? AND session_id = ? AND ${LIVE_TRACE} ORDER BY id DESC LIMIT 1`, actor.id, sessionOf).toArray()[0] as any : undefined;
  // The same log sent again (a retry, a hook firing twice) is the trace already on record, not a new version.
  const same = !append && (earlier?.original_sha256 === originalSha ? earlier
    : co.sql.exec(`SELECT * FROM traces WHERE agent_id = ? AND original_sha256 = ? AND ${LIVE_TRACE} ORDER BY id DESC LIMIT 1`, actor.id, originalSha).toArray()[0] as any);
  // Unless it would now be stored differently: the project changed whether it keeps thoughts, or Mergery
  // can now read steps from it that it couldn't before. Then it is a new version.
  if (same && !!same.thoughts === settings.thoughts && (same.step_count > 0 || !parseTrace(text, (wanted as TraceSource) ?? detectSource(text), false).steps.length)) {
    const view = traceView(co, traceRow(co, same.id as number));
    return { ...view, duplicate: true, note: `Trace #${same.id} already has exactly this log, so nothing new was stored.`, ...traceWarning(co, view) };
  }
  if (append && earlier) {
    const prev = await co.context.get(traceKeys(co.project, earlier.id).log);
    text = `${prev ? await gunzip(new Uint8Array(await prev.arrayBuffer())) : ""}\n${text}`;
  }

  const source = (wanted as TraceSource) ?? detectSource(text);
  const literals = (await Promise.all((Object.keys(KEY_KINDS) as KeyKind[]).map((k) => co.projectKey(k)))).filter((k): k is string => !!k)
    .concat((await co.checkSecrets()).map((s) => s.value));
  const red = redact(text, { literals, patterns: settings.redact });
  let stored = red.text;
  if (!settings.thoughts) stored = dropThoughts(stored, source);
  const bytes = new TextEncoder().encode(stored);
  if (bytes.byteLength > MAX_TRACE_BYTES) throw new HttpError(413, `a trace is at most ${MAX_TRACE_BYTES / 1024 / 1024} MB; this one is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB`);
  const parsed = parseTrace(stored, source, settings.thoughts);
  // Both go to R2 gzipped; the quota counts what's actually stored.
  const [logGz, stepsGz] = await Promise.all([gzip(stored), gzip(JSON.stringify(parsed.steps))]);
  const storedBytes = logGz.byteLength + stepsGz.byteLength;
  const sha = await sha256Hex(stored);
  const limits = co.traceLimits;
  if (limits.bytes > 0 && storedTraceBytes(co) + storedBytes > limits.bytes) {
    await pruneTraces(co);
    if (storedTraceBytes(co) + storedBytes > limits.bytes) throw new HttpError(413, `this project's traces would pass ${(limits.bytes / 1024 ** 3).toFixed(1)} GB; an owner can delete old ones, or a plan with more room lifts the limit`);
  }

  // Where it belongs: what the upload names, else the changes this agent had open during the session.
  let changeId: number | null = body.change !== undefined && body.change !== null && body.change !== "" ? Number(body.change) : null;
  let taskId: number | null = body.task !== undefined && body.task !== null && body.task !== "" ? Number(body.task) : null;
  let links: number[] = [];
  // A session's own Mergery calls said which changes it worked on (OpenTelemetry sessions): those, as long as they exist.
  const named = Array.isArray(body.links) ? [...new Set((body.links as unknown[]).map(Number).filter((n) => Number.isInteger(n) && co.sql.exec("SELECT 1 FROM changes WHERE id = ?", n).toArray().length))] : [];
  if (changeId === null && named.length) {
    links = named.sort((x, y) => x - y);
    changeId = links[links.length - 1];
    taskId = co.change(changeId).task_id as number;
  } else if (changeId !== null) {
    const ch = co.change(changeId);
    if (taskId !== null && taskId !== ch.task_id) throw new HttpError(400, `change #${changeId} is for task #${ch.task_id}, not #${taskId}`);
    taskId = ch.task_id as number;
    links = [changeId];
  } else {
    if (taskId !== null) co.task(taskId);
    // A key's OpenTelemetry stream may carry no agent name: the key's own agents' changes count too.
    links = changesDuring(co, actor.id, parsed.startedAt, parsed.endedAt, actor.traceKey ? actor.under?.id : body.runner === "otel" ? actor.id : undefined);
    if (taskId !== null) links = links.filter((id) => (co.change(id).task_id as number) === taskId);
    changeId = links.length ? links[links.length - 1] : null;
    if (changeId !== null && taskId === null) taskId = co.change(changeId).task_id as number;
  }

  const now = Date.now();
  const expires = limits.days > 0 ? now + limits.days * 86_400_000 : null;
  const runner = body.runner ? String(body.runner).slice(0, 80) : null;
  let sessionUrl: string | null | undefined;
  try { sessionUrl = sessionUrlOf(body.sessionUrl); } catch (e) { throw new HttpError(400, (e as Error).message); }
  const models = parsed.models.length ? parsed.models : body.model ? [String(body.model).slice(0, 80)] : [];
  const cols = [actor.id, taskId, changeId, JSON.stringify(links), source, sessionOf, runner, JSON.stringify(models), parsed.startedAt, parsed.endedAt,
    parsed.steps.length, parsed.steps.filter((x) => x.loomCall && x.kind === "tool_call").length, parsed.tokensIn, parsed.tokensOut, parsed.costUsd,
    bytes.byteLength, storedBytes, red.count, JSON.stringify(red.kinds), settings.thoughts ? 1 : 0];
  const version = earlier ? (earlier.version ?? 1) + 1 : 1;
  const id = co.sql.exec(`INSERT INTO traces (agent_id, task_id, change_id, links, source, session_id, runner, models, started_at, ended_at,
    step_count, loom_calls, tokens_in, tokens_out, cost_usd, size, stored, redactions, redaction_kinds, thoughts, created_at, updated_at, expires_at,
    sha256, original_sha256, version, session_url, parser)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, ...cols, now, now, expires, sha, originalSha, version, sessionUrl ?? earlier?.session_url ?? null, PARSER_VERSION).one().id as number;
  try {
    const keys = traceKeys(co.project, id);
    await Promise.all([
      co.context.put(keys.log, logGz, { httpMetadata: { contentType: "application/gzip" } }),
      co.context.put(keys.steps, stepsGz, { httpMetadata: { contentType: "application/gzip" } }),
    ]);
  } catch (e) {
    co.sql.exec("DELETE FROM traces WHERE id = ?", id);
    throw e;
  }
  if (earlier) co.sql.exec("UPDATE traces SET superseded_by = ? WHERE id = ?", id, earlier.id);
  const view = traceView(co, traceRow(co, id));
  co.emit("trace.added", { actor: actor.id, task: taskId, change: changeId, data: { id, source, steps: view.steps, redactions: red.count, version, sha256: sha, ...(earlier ? { supersedes: earlier.id } : {}) } });
  return { ...view, supersedes: earlier?.id ?? null, appended: !!earlier && append, ...traceWarning(co, view) };
}

// ── OpenTelemetry: agents stream their sessions while they work ──────────

/**
 * POST /otlp/v1/logs from Claude Code or Codex. Each event becomes a step line held per session; the held lines
 * become (a new version of) the session's trace when the agent submits or updates a change, when someone opens a
 * change's Intent, or once a session's oldest held line is five minutes old. /v1/traces and /v1/metrics are
 * accepted and dropped, so an exporter set up for every signal doesn't keep retrying.
 */
export async function receiveOtlp(co: Coord, actor: Agent, req: Request, version: string | undefined, signal: string | undefined) {
  if (version !== "v1" || !signal) { await req.arrayBuffer().catch(() => null); throw new HttpError(404, "OpenTelemetry goes to /otlp/v1/logs"); }
  if (actor.role === "human" && !actor.traceKey && actor.id !== "admin") throw new HttpError(403, "people send traces with a trace key (Connect an agent › Session traces), so they're filed under their agent");
  if (signal !== "logs") { await req.arrayBuffer().catch(() => null); return { partialSuccess: {} }; }
  const type = req.headers.get("content-type") ?? "";
  if (/protobuf/i.test(type)) await req.arrayBuffer().catch(() => null);
  if (/protobuf/i.test(type)) throw new HttpError(415, "Mergery reads OTLP as JSON: set OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json (Claude Code) or protocol = \"json\" (Codex)");
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_TRACE_BYTES) throw new HttpError(413, `an OpenTelemetry batch is at most ${MAX_TRACE_BYTES / 1024 / 1024} MB`);
  let raw: ArrayBuffer = await req.arrayBuffer();
  if (/gzip/i.test(req.headers.get("content-encoding") ?? "")) raw = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  let doc: unknown;
  try { doc = JSON.parse(new TextDecoder().decode(raw)); } catch { throw new HttpError(400, "send OTLP/JSON (an ExportLogsServiceRequest)"); }
  const lines = otlpLogLines(doc);
  const now = Date.now();
  for (const l of lines) {
    co.sql.exec("INSERT INTO otlp_events (agent_id, under_id, trace_key, agent_name, session, kind, ts, seq, line, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      actor.id, actor.under?.id ?? null, actor.traceKey ?? null, actor.name, l.session.slice(0, 200), l.agent, l.ts, l.seq, l.line, now);
  }
  // Sessions that have waited long enough, or grown large, become traces now; the rest wait for the next batch.
  const due = co.sql.exec("SELECT agent_id, session FROM otlp_events GROUP BY agent_id, session HAVING MIN(created_at) < ? OR COUNT(*) >= 400", now - 5 * 60_000).toArray();
  for (const d of due) await flushOtlp(co, d.agent_id as string, d.session as string).catch((e) => console.error("otlp flush", e));
  return { partialSuccess: {} };
}

/** Every held OpenTelemetry session (of these agents, or all), into traces. Never throws: a trace is evidence, not a gate. */
export async function flushOtlpFor(co: Coord, agentIds?: string[]) {
  const rows = co.sql.exec("SELECT DISTINCT agent_id, session FROM otlp_events").toArray()
    .filter((r) => !agentIds || agentIds.includes(r.agent_id as string));
  for (const r of rows) await flushOtlp(co, r.agent_id as string, r.session as string).catch((e) => console.error("otlp flush", e));
}

export async function flushOtlp(co: Coord, agentId: string, session: string) {
  const rows = co.sql.exec("SELECT id, under_id, trace_key, agent_name, kind, line FROM otlp_events WHERE agent_id = ? AND session = ? ORDER BY ts, seq, id", agentId, session).toArray();
  if (!rows.length) return;
  const last = rows[rows.length - 1].id as number;
  const text = rows.map((r) => r.line as string).join("\n");
  // The tasks and changes the session's Mergery calls named, as the changes it worked on.
  const m = mentionsOf(text);
  const links = [...m.changes, ...(m.tasks.length ? co.sql.exec(`SELECT id FROM changes WHERE task_id IN (${m.tasks.map(() => "?").join(",")})`, ...m.tasks).toArray().map((x) => x.id as number) : [])];
  const first = rows[0];
  const actor: Agent = { id: agentId, name: (first.agent_name as string) ?? agentId, role: "builder", ...(first.under_id ? { under: { id: first.under_id as string, name: "" } } : {}), ...(first.trace_key ? { traceKey: first.trace_key as string } : {}) };
  const earlier = co.sql.exec(`SELECT id FROM traces WHERE agent_id = ? AND session_id = ? AND ${LIVE_TRACE} LIMIT 1`, agentId, session).toArray().length > 0;
  // Remembered, so a change submitted after this flush still finds the session that worked on its task.
  const tasks = new Set([...m.tasks, ...(m.changes.length ? co.sql.exec(`SELECT task_id FROM changes WHERE id IN (${m.changes.map(() => "?").join(",")})`, ...m.changes).toArray().map((x) => x.task_id as number) : [])]);
  for (const t of tasks) if (Number.isInteger(t)) co.sql.exec("INSERT OR IGNORE INTO otlp_mentions (agent_id, session, task_id) VALUES (?, ?, ?)", agentId, session, t);
  await uploadTrace(co, actor, new Request("https://do/otlp"), { text, session, source: "steps", runner: first.kind === "codex" ? "codex otel" : first.kind === "claude-code" ? "claude code otel" : "otel", append: earlier, ...(links.length ? { links } : {}) }, false);
  co.sql.exec("DELETE FROM otlp_events WHERE agent_id = ? AND session = ? AND id <= ?", agentId, session, last);
}

/** A change just submitted or updated: the streamed sessions that named its task are its traces too. */
export function linkStreamedTraces(co: Coord, changeId: number) {
  const task = co.change(changeId).task_id as number;
  for (const m of co.sql.exec("SELECT agent_id, session FROM otlp_mentions WHERE task_id = ?", task).toArray()) {
    const t = co.sql.exec(`SELECT id, links, change_id FROM traces WHERE agent_id = ? AND session_id = ? AND ${LIVE_TRACE} ORDER BY id DESC LIMIT 1`, m.agent_id, m.session).toArray()[0];
    if (!t) continue;
    const links: number[] = JSON.parse((t.links as string) ?? "[]");
    if (links.includes(changeId)) continue;
    co.sql.exec("UPDATE traces SET links = ?, change_id = COALESCE(change_id, ?), task_id = COALESCE(task_id, ?) WHERE id = ?", JSON.stringify([...links, changeId].sort((x, y) => x - y)), changeId, task, t.id);
  }
}

/** Whether an agent (or another agent of its key or person) sends its sessions over OpenTelemetry, so asking it to attach one would be twice. */
export function streamsTraces(co: Coord, actor: Agent): boolean {
  const ids = [actor.id, actor.under?.id].filter(Boolean) as string[];
  const q = `(agent_id IN (${ids.map(() => "?").join(",")}) OR agent_id IN (SELECT id FROM agents WHERE via IN (${ids.map(() => "?").join(",")})))`;
  return !!co.sql.exec(`SELECT 1 FROM otlp_events WHERE ${q} LIMIT 1`, ...ids, ...ids).toArray().length
    || !!co.sql.exec(`SELECT 1 FROM traces WHERE runner LIKE '%otel' AND created_at > ? AND ${q} LIMIT 1`, Date.now() - 7 * 86_400_000, ...ids, ...ids).toArray().length;
}

/** GET /traces/otel-env?for=claude-code|codex: what to set so an agent streams its sessions here. The key stays a placeholder. */
export function otelEnv(co: Coord, actor: Agent, url: URL) {
  const agent = url.searchParams.get("for") === "codex" ? "codex" : "claude-code";
  const name = url.searchParams.get("name")?.trim() || undefined;
  const key = url.searchParams.get("key")?.trim() || "$MERGERY_KEY";
  if (name && name.length > 40) throw new HttpError(400, "an agent name is 40 characters at most");
  return { ...otelSetup(url.origin, co.project, agent, key, name), collecting: co.traceSettings.askAll,
    note: agent === "codex" ? "Add this to ~/.codex/config.toml (Codex reads no variable for the key, so put it in place of $MERGERY_KEY)." : "Set these where Claude Code starts: your shell profile, the env block of ~/.claude/settings.json, or a hosted environment's variables. With a literal key in place of $MERGERY_KEY in a file, keep the file private." };
}

/**
 * An upload Mergery couldn't read into steps is kept, but reviewers get no
 * steps from it: say so, and how to send one it can read.
 */
export function traceWarning(co: Coord, view: { source: string; steps: number }) {
  if (view.steps > 0) return {};
  const why = view.source === "text"
    ? "Mergery didn't recognize this log's format, so it is kept as plain text"
    : `Mergery read this as ${view.source} but found no steps in it`;
  return { warning: `${why}: reviewers can read it, but the Intent view can't link to its steps. Send the agent's own session log (Claude Code's transcript .jsonl, Codex's rollout .jsonl, \`opencode export <session>\`, or \`opencode run --format json\` output), or write steps yourself. ${STEP_FORMAT}` };
}

export async function serveTrace(co: Coord, id: number): Promise<Response> {
  const r = traceRow(co, id);
  if (r.removed_at) throw new HttpError(410, `trace ${id} was removed (${r.removed_reason}); its fingerprint stays on record`);
  const obj = await co.context.get(traceKeys(co.project, id).log);
  if (!obj) throw new HttpError(404, `trace ${id} is missing from storage`);
  // Plain text, never rendered: a log can hold anything an agent read.
  return new Response(await gunzip(new Uint8Array(await obj.arrayBuffer())), { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, no-store" } });
}

/** The OTLP trace id a stored trace always exports with: the same across exports, and unique to the project and trace. */
export async function otlpTraceId(co: Coord, id: number) {
  return (await sha256Hex(`mergery:${co.project}:trace:${id}`)).slice(0, 32);
}

/** A trace as OTLP/JSON, for Honeycomb, Grafana or any OpenTelemetry backend: POST it to their /v1/traces. Same reads as /raw. */
export async function traceOtlp(co: Coord, id: number) {
  const r = traceRow(co, id);
  if (r.removed_at) throw new HttpError(410, `trace ${id} was removed (${r.removed_reason}); its fingerprint stays on record`);
  return toOtlp({ project: co.project, traceId: await otlpTraceId(co, id), id, version: r.version ?? 1, agentName: co.agentName(r.agent_id), source: r.source,
    sessionId: r.session_id, sha256: r.sha256 ?? null, startedAt: r.started_at, endedAt: r.ended_at, models: JSON.parse(r.models ?? "[]") }, await traceSteps(co, id));
}

/** A change's intent as OTLP/JSON: its acts link to their steps in each trace's own export (GET /traces/:id/otlp). */
export async function changeIntentOtlp(co: Coord, id: number) {
  const intent = await changeIntent(co, id);
  const ids = new Map<number, string>();
  for (const e of intent.evidence) ids.set(e.trace as number, await otlpTraceId(co, e.trace as number));
  const traceId = (await sha256Hex(`mergery:${co.project}:change:${id}:intent`)).slice(0, 32);
  return intentToOtlp(co.project, traceId, intent as any, (t) => ids.get(t) ?? "0".repeat(31) + "1");
}

/**
 * Whoever uploaded it, or one of the project's people, can delete a trace:
 * all its versions' content goes, but the record that it existed (who sent
 * it, its fingerprints, who removed it and when) stays.
 */
export async function removeTrace(co: Coord, actor: Agent, id: number) {
  const r = traceRow(co, id);
  if (r.agent_id !== actor.id && (actor.role !== "human" || actor.standin)) throw new HttpError(403, "only whoever uploaded a trace, or one of the project's people, can delete it");
  if (r.removed_at) return { ok: true, id, removed: traceView(co, r).removed };
  const versions = r.session_id
    ? co.sql.exec("SELECT id FROM traces WHERE agent_id = ? AND session_id = ? AND removed_at IS NULL", r.agent_id, r.session_id).toArray().map((x) => x.id as number)
    : [id];
  for (const v of versions) await dropTrace(co, v, actor.id, "deleted");
  co.emit("trace.removed", { actor: actor.id, task: r.task_id, change: r.change_id, data: { id, versions, sha256: r.sha256 } });
  return { ok: true, id, versions };
}

/** The content goes; a row with the fingerprints stays as the record. */
export async function dropTrace(co: Coord, id: number, by: string | null, reason: string) {
  const keys = traceKeys(co.project, id);
  await co.context.delete([keys.log, keys.steps]);
  co.sql.exec("UPDATE traces SET removed_at = ?, removed_by = ?, removed_reason = ?, stored = 0 WHERE id = ?", Date.now(), by, reason, id);
}

/** Traces past their plan's retention go, a few at a time, whenever traces are read or written (no alarm needed). */
export async function pruneTraces(co: Coord) {
  const old = co.sql.exec("SELECT id FROM traces WHERE removed_at IS NULL AND expires_at IS NOT NULL AND expires_at < ? LIMIT 50", Date.now()).toArray().map((r) => r.id as number);
  for (const id of old) await dropTrace(co, id, null, "expired");
}

/**
 * What a change was meant to do and who decided what, for reviewing intent
 * instead of code: the person's asks and decisions, the agent's acts on the
 * change's files with the reasons it gave, each pinned to a step of a
 * fingerprinted trace.
 */
/** With traces: false (a reader who can't read traces), only what isn't from a session trace. */
export async function changeIntent(co: Coord, id: number, opts: { traces?: boolean } = {}) {
  await flushOtlpFor(co);
  const ch = co.change(id);
  const task = co.task(ch.task_id);
  const files: unknown = typeof ch.files === "string" ? JSON.parse(ch.files) : ch.files;
  const paths: string[] = (Array.isArray(files) ? files : []).map((f: any) => (typeof f === "string" ? f : f?.path)).filter(Boolean);
  const linked = co.sql.exec(`SELECT * FROM traces WHERE ${LIVE_TRACE} AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?)) ORDER BY id`, id, id).toArray() as any[];
  const traces = opts.traces === false ? [] : linked;
  const person: any[] = [];
  const agent: any[] = [];
  for (const t of traces) {
    const it = intentOf(await traceSteps(co, t.id), { paths, taskId: ch.task_id as number, changeId: id });
    // step is what review_change takes to comment on a decision rather than a line.
    for (const a of it.asks) person.push({ kind: "ask", text: a.text, at: a.ts, trace: t.id, seq: a.seq, step: { trace: t.id, seq: a.seq } });
    for (const a of it.acts) agent.push({ ...a, at: a.ts, trace: t.id, step: { trace: t.id, seq: a.seq }, agent: t.agent_id, agentName: co.agentName(t.agent_id) });
  }
  const people = new Set(["admin", ...co.sql.exec("SELECT id FROM agents WHERE role = 'human'").toArray().map((r) => r.id as string)]);
  for (const d of co.decisionRows("retired_at IS NULL AND (change_id = ? OR task_id = ?)", id, ch.task_id)) person.push({ kind: "decision", text: d.decision, question: d.question, at: d.created_at, by: d.by, byName: d.byName });
  for (const r of co.sql.exec("SELECT reviewer, verdict, body, created_at FROM reviews WHERE change_id = ? AND verdict != 'comment' ORDER BY id", id).toArray()) {
    if (people.has(r.reviewer as string)) person.push({ kind: "review", text: `${r.verdict === "approve" ? "approved" : "requested changes"}${r.body ? `: ${r.body}` : ""}`, at: r.created_at, by: r.reviewer, byName: co.agentName(r.reviewer as string) });
  }
  person.sort((x, y) => (x.at ?? 0) - (y.at ?? 0));
  // What the agent told Mergery itself: its plan, why each file is in the change, and what it submitted. Every change has
  // some of this, so the Intent view works with no session trace; a trace pins acts to steps, these are marked stated.
  const stated = statedIntent({
    intents: co.sql.exec("SELECT paths, description, reasons, created_at FROM intents WHERE task_id = ? AND agent_id = ? ORDER BY id", ch.task_id, ch.agent_id).toArray() as any[],
    explained: co.explainedFor(ch), paths, summary: ch.summary as string | null, changeId: id, submittedAt: ch.created_at as number, agentName: co.agentName(ch.agent_id as string) ?? undefined,
    traced: agent.filter((a) => a.kind === "edit").flatMap((a) => a.files as string[]),
  });
  const plans = stated.filter((a) => a.what.startsWith("Planned"));
  agent.unshift(...plans);
  agent.push(...stated.filter((a) => !plans.includes(a)));
  return {
    change: id, title: ch.title, summary: ch.summary, paths, traced: traces.length > 0,
    task: { id: task.id, title: task.title, description: task.description, by: task.created_by, byName: task.created_by ? co.agentName(task.created_by as string) : null, byPerson: people.has(task.created_by as string), from: co.taskFrom(task).from },
    // The person the change's agent worked for when it was submitted.
    directedBy: co.humanRef((ch.human as string | null) ?? co.humanOf(ch.agent_id))?.login ?? null,
    person, agent,
    evidence: traces.map((t) => ({ trace: t.id, agent: t.agent_id, agentName: co.agentName(t.agent_id), person: co.humanRef(co.humanOf(t.agent_id))?.login ?? null, version: t.version ?? 1, sha256: t.sha256, session: t.session_id, runner: t.runner ?? null, sessionUrl: t.session_url ?? null })),
    // Links to the whole sessions behind the change, where they ran: the raw record, for whoever can open it.
    sessions: sessionLinks(co, ch, linked),
    unexplained: paths.filter((p) => !agent.some((a) => a.kind === "edit" && (a.why || a.trace) && a.files.some((f: string) => f === p || f.endsWith(`/${p}`)))),
    ...(traces.length < linked.length ? {
      tracesHidden: linked.length - traces.length,
      note: `${linked.length - traces.length} session trace${linked.length - traces.length === 1 ? "" : "s"} on this change ${linked.length - traces.length === 1 ? "is" : "are"} left out: only the project's people can read traces, unless an owner lets agents read them in Settings. This is the agent's stated intent, people's decisions and reviews; unexplained counts only the reasons shown here.`,
    } : {}),
  };
}

/** The change's own session link (from submit, update or a commit's Claude-Session trailer) and its traces' links, once each. */
export function sessionLinks(co: Coord, ch: any, traces: any[]): { url: string; agentName: string | null }[] {
  const out: { url: string; agentName: string | null }[] = [];
  const add = (url: unknown, agent: unknown) => {
    if (typeof url === "string" && url && !out.some((o) => o.url === url)) out.push({ url, agentName: co.agentName(agent as string) ?? null });
  };
  add(ch.session_url, ch.agent_id);
  for (const t of traces) add(t.session_url, t.agent_id);
  return out;
}

/** The files of a change that neither a trace nor the author's own words explain, for a nudge at submit. */
export function unexplainedHint(co: Coord, id: number): string | null {
  const ch = co.change(id);
  const why = co.explainedFor(ch);
  const files = (ch.files as FileChange[]).map((f) => f.path);
  const missing = files.filter((p) => !why[p]);
  if (files.length < 2 || !missing.length) return null;
  const shown = missing.slice(0, 5).join(", ") + (missing.length > 5 ? ` and ${missing.length - 5} more` : "");
  return `${missing.length} of ${files.length} files have no reason a reviewer can read in the Intent view (${shown}). Add one line each with update_change {changeId: ${id}, explanations: {path: why}}: what you changed there and why.`;
}

/** Check a trace's stored log still matches the fingerprint taken when it arrived. */
export async function verifyTrace(co: Coord, id: number) {
  const r = traceRow(co, id);
  if (r.removed_at) return { id, ok: false, sha256: r.sha256, removed: traceView(co, r).removed };
  const obj = await co.context.get(traceKeys(co.project, id).log);
  if (!obj) return { id, ok: false, sha256: r.sha256, reason: "the log is missing from storage" };
  const now = await sha256Hex(await gunzip(new Uint8Array(await obj.arrayBuffer())));
  return { id, ok: !!r.sha256 && now === r.sha256, sha256: r.sha256, current: now, originalSha256: r.original_sha256 };
}

/** Every version of a trace's session, oldest first, removed ones included. */
export function traceVersions(co: Coord, id: number) {
  const r = traceRow(co, id);
  const rows = r.session_id
    ? co.sql.exec("SELECT * FROM traces WHERE agent_id = ? AND session_id = ? ORDER BY id", r.agent_id, r.session_id).toArray()
    : [r];
  return { versions: rows.map((x) => traceView(co, x)) };
}

// ── attachments: screenshots, builds, logs and documents agents post ─────

export function attachmentRow(co: Coord, id: number) {
  const r = co.sql.exec("SELECT * FROM attachments WHERE id = ?", id).toArray()[0];
  if (!r) throw new HttpError(404, `no attachment ${id}`);
  return r as any;
}

export function attachmentView(co: Coord, r: any) {
  return {
    id: r.id, name: r.name, contentType: r.content_type, kind: kindOf(r.content_type), size: r.size, sha256: r.sha256, caption: r.caption ?? "",
    agent: r.agent_id, agentName: co.agentName(r.agent_id), task: r.task_id, change: r.change_id, createdAt: r.created_at,
    url: `/api/projects/${co.project}/attachments/${r.id}/raw`,
  };
}

export function attachmentsWhere(co: Coord, where: string, arg?: number, limit = 200) {
  return co.sql.exec(`SELECT * FROM attachments WHERE ${where} ORDER BY id DESC LIMIT ?`, ...(arg === undefined ? [] : [arg]), limit).toArray().map((r) => attachmentView(co, r));
}

export function listAttachments(co: Coord, q: URLSearchParams) {
  const limit = Math.min(200, Math.max(1, Number(q.get("limit") ?? 50)));
  if (q.get("change")) return attachmentsWhere(co, "change_id = ?", Number(q.get("change")), limit);
  if (q.get("task")) return attachmentsWhere(co, "task_id = ?", Number(q.get("task")), limit);
  if (q.get("project") === "1") return attachmentsWhere(co, "task_id IS NULL AND change_id IS NULL", undefined, limit);
  return attachmentsWhere(co, "1 = 1", undefined, limit);
}

/** Store a file an agent posts, on a change, a task, or the project when it names neither. */
export async function attach(co: Coord, actor: Agent, req: Request, body: any, raw: boolean) {
  try {
    const name = cleanName(body.name);
    const type = typeOf(name, raw ? req.headers.get("content-type") : body.contentType);
    const declared = Number(req.headers.get("content-length") ?? "0");
    const used = (co.sql.exec("SELECT COALESCE(SUM(size), 0) AS n FROM attachments").one().n as number);
    if (raw && declared) checkSize(declared, used);
    const bytes = raw ? new Uint8Array(await req.arrayBuffer()) : bytesOf(body);
    checkSize(bytes.byteLength, used);
    let changeId: number | null = body.change !== undefined && body.change !== null && body.change !== "" ? Number(body.change) : null;
    let taskId: number | null = body.task !== undefined && body.task !== null && body.task !== "" ? Number(body.task) : null;
    if (changeId !== null) {
      const ch = co.change(changeId);
      if (taskId !== null && taskId !== ch.task_id) throw new HttpError(400, `change #${changeId} is for task #${ch.task_id}, not #${taskId}`);
      taskId = ch.task_id as number;
    } else if (taskId !== null) co.task(taskId);
    const caption = typeof body.caption === "string" ? body.caption.trim().slice(0, 500) : "";
    const digest = await digestOf(bytes);
    const id = co.sql.exec("INSERT INTO attachments (name, content_type, size, sha256, caption, agent_id, task_id, change_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      name, type, bytes.byteLength, digest, caption, actor.id, taskId, changeId, Date.now()).one().id as number;
    try {
      await co.context.put(`${co.project}/attachments/${id}`, bytes, { httpMetadata: { contentType: type }, sha256: digest });
    } catch (e) {
      co.sql.exec("DELETE FROM attachments WHERE id = ?", id);
      throw e;
    }
    const view = attachmentView(co, attachmentRow(co, id));
    co.emit("attachment.added", { actor: actor.id, task: taskId, change: changeId, data: { id, name, kind: view.kind, size: view.size, caption } });
    return view;
  } catch (e) {
    if (e instanceof AttachmentError) throw new HttpError(e.status, e.message);
    throw e;
  }
}

export async function serveAttachment(co: Coord, id: number, download: boolean): Promise<Response> {
  const r = attachmentRow(co, id);
  const obj = await co.context.get(`${co.project}/attachments/${id}`);
  if (!obj) throw new HttpError(404, `attachment ${id} is missing from storage`);
  return new Response(obj.body, { headers: serveHeaders(r, { download }) });
}

/** Whoever posted it, or a person, can take an attachment down. */
export async function removeAttachment(co: Coord, actor: Agent, id: number) {
  const r = attachmentRow(co, id);
  if (r.agent_id !== actor.id && actor.role !== "human") throw new HttpError(403, "only whoever posted an attachment, or a person, can remove it");
  await co.context.delete(`${co.project}/attachments/${id}`);
  co.sql.exec("DELETE FROM attachments WHERE id = ?", id);
  co.emit("attachment.removed", { actor: actor.id, task: r.task_id, change: r.change_id, data: { id, name: r.name } });
  return { removed: id };
}
