// Checks, reverts and bisects: the project's tests on what would land, check
// secrets, git notes on main, undoing a landed change and finding which one
// broke main. Moved out of ProjectCoordinator as plain functions over the
// coordinator (see ./context.ts). The CheckRunner (container) is ../checks.ts;
// git goes through ./git.ts.

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { checkHint, withInstall } from "../brief";
import { CheckBusyError, type CheckResult, type CheckSource, isOomKill, runCheck } from "../checks";
import { blame, mainRemote, openMain, remote, token } from "./git";
import { enqueue, mergeMessage, recordConflict } from "./merge";
import { assertCheckQuota, chargeChecks } from "./quotas";
import { CheckBudgetError, HttpError, LIVE_TRACE, MERGE_IDENTITY, randomId, sha256, since } from "./shared";
import { claim } from "./tasks";
import { type FileChange, type GitRepo, HISTORY, MERGE_HISTORY, WS_DEPTH, diffFlat } from "../gitops";
import { seal, sealer } from "../secrets";

/** A bisect runs the checks at most this many times, and is taken for dead after this long. */
const MAX_BISECT_RUNS = 16;
const BISECT_STALE_MS = 60 * 60_000;
/** Changes by different agents failing the checks in a row before Mergery checks main itself. */
const AUTO_BISECT_AFTER = 3;
/** How long a passing check run stands for the same files: long enough for retries and queue order, short enough that a dependency that moved underneath gets tested again. */
const CHECK_PASS_TTL_MS = 24 * 3_600_000;

export function checkSecretsView(co: Coord) {
  return {
    canSave: !!sealer(co.env),
    secrets: co.sql.exec("SELECT name, on_demand, created_by, created_at, updated_at, sealed_by FROM check_secrets ORDER BY name").toArray().map((r) => ({
      name: r.name, onDemand: !!r.on_demand, setBy: co.agentName(r.created_by as string) ?? r.created_by, updatedAt: r.updated_at,
      readable: !!co.env[r.sealed_by === "secret" ? "LOOM_SECRET_KEY" : "LOOM_ADMIN_TOKEN"],
    })),
  };
}

export async function saveCheckSecret(co: Coord, actor: Agent, body: any) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.length > 64) throw new HttpError(400, "a secret's name is an env var name: capitals, digits and _, up to 64 characters (e.g. NPM_TOKEN)");
  if (["CI", "HOME", "PATH"].includes(name)) throw new HttpError(400, `${name} is set by Mergery`);
  const existing = co.sql.exec("SELECT name FROM check_secrets WHERE name = ?", name).toArray()[0];
  const value = body.value;
  if (existing && value === undefined) {
    co.sql.exec("UPDATE check_secrets SET on_demand = ?, updated_at = ? WHERE name = ?", body.onDemand ? 1 : 0, Date.now(), name);
  } else {
    if (typeof value !== "string" || value.length < 4) throw new HttpError(400, "a secret's value is a string of at least 4 characters");
    if (value.length > 16_384) throw new HttpError(400, "a secret is at most 16 KB");
    if (!existing && (co.sql.exec("SELECT COUNT(*) AS n FROM check_secrets").one().n as number) >= 50) throw new HttpError(409, "a project has at most 50 check secrets");
    let sealed;
    try { sealed = await seal(co.env, co.project, value); } catch (e: any) { throw new HttpError(503, e.message); }
    const t = Date.now();
    co.sql.exec(`INSERT INTO check_secrets (name, ct, iv, sealed_by, on_demand, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET ct = excluded.ct, iv = excluded.iv, sealed_by = excluded.sealed_by, on_demand = excluded.on_demand, created_by = excluded.created_by, updated_at = excluded.updated_at`,
      name, sealed.ct, sealed.iv, sealed.by, body.onDemand ? 1 : 0, actor.id, t, t);
  }
  co.secretCache = null;
  co.emit("settings.check_secret_saved", { actor: actor.id, data: { name, onDemand: !!body.onDemand } });
  return checkSecretsView(co);
}

export function removeCheckSecret(co: Coord, actor: Agent, name: string) {
  co.sql.exec("DELETE FROM check_secrets WHERE name = ?", name);
  co.secretCache = null;
  co.emit("settings.check_secret_removed", { actor: actor.id, data: { name } });
  return checkSecretsView(co);
}

/**
 * The secrets a check run gets. The merge queue's checks get all of them;
 * an agent's on-demand run_checks only the ones marked onDemand, because
 * code an agent wrote can print or send whatever it is given.
 */
export async function secretsFor(co: Coord, onDemand: boolean): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const s of await co.checkSecrets()) if (!onDemand || s.onDemand) env[s.name] = s.value;
  return env;
}

/**
 * Put `commit` where the check container can fetch it: a short-lived branch
 * of main's repository. Null when that would cost more than sending the
 * files: no container, or a commit that isn't on top of main (a bisect step),
 * whose push would carry its whole tree.
 */
export async function checkSource(co: Coord, w: GitRepo, commit: string): Promise<{ source: CheckSource; done: () => Promise<void> } | null> {
  if (!co.env.CHECKS && !co.env.ARTIFACTS_SHIM_URL) return null;
  const main = await w.head();
  if (!main || !(await w.isAncestor(main, commit).catch(() => false))) return null;
  const remote = await mainRemote(co, "write");
  const branch = `mergery-checks/${commit.slice(0, 12)}-${randomId(3)}`;
  await w.pushBranch(remote, commit, branch, main);
  const source = { url: remote.url, token: await token(co, co.mainRepo, "read"), branch };
  return { source, done: () => w.deleteBranch(remote, branch).catch((e) => console.error("checks branch", branch, e)) };
}

/**
 * `caller` names whose run this is, for the runner's line: a new run from the same caller replaces
 * its older one, other callers' runs wait (see RunLine in ../checks.ts). Leave it out for a run that
 * should never replace anything.
 */
export async function checkCommit(co: Coord, w: GitRepo, commit: string, onDemand = false, commandOverride?: string, reusePass = false, caller?: string): Promise<CheckResult> {
  await w.ensure(commit);
  const flat = await w.flatten(commit);
  // Only the file list and package.json here: the container fetches the code itself, so a
  // merge doesn't hold every file of the tree (and a tar of it) in this object's memory.
  const pkgEntry = flat.get("package.json");
  const pkgText = pkgEntry ? await w.readText(pkgEntry.oid) : null;
  const allFiles = async () => {
    const files = new Map<string, { bytes: Uint8Array; mode: string }>();
    for (const [path, { oid, mode }] of flat) files.set(path, { bytes: await w.readBytes(oid), mode });
    return files;
  };
  let { timeoutSec } = co.checks!;
  if (co.mergeDeadline && !onDemand) {
    // Leave a minute for starting the machine and copying the code in.
    const left = Math.floor((co.mergeDeadline - Date.now()) / 1000) - 60;
    if (left < 60) throw new Error("the merge pass ran out of time before the checks could start; trying again");
    timeoutSec = Math.min(timeoutSec, left);
  }
  const { command, added } = withInstall(commandOverride ?? co.checks!.command, flat, pkgText);
  const secrets = await secretsFor(co, onDemand);
  // The same files, command, machine and secrets already passed: say so instead of running them again (a cut-off
  // merge retried, a batch that passed then lands one by one, run_checks on what the queue then merges). Only the
  // project's own check command, and only passes: a failure always runs again. Not for evals, which read their own
  // output, or bisects, which are looking for what changed since things passed.
  const key = reusePass && !commandOverride ? await sha256(JSON.stringify([await w.treeOf(commit), command, co.checkSize, Object.entries(secrets).sort()])) : null;
  if (key) {
    const hit = co.sql.exec("SELECT * FROM check_passes WHERE key = ? AND at > ?", key, Date.now() - CHECK_PASS_TTL_MS).toArray()[0];
    if (hit) {
      return { ok: true, exitCode: 0, ms: 0, runner: "reused", command,
        output: `[Mergery] These exact files already passed \`${command}\` at ${String(hit.commit_oid).slice(0, 7)} ${Math.max(1, Math.round((Date.now() - (hit.at as number)) / 60_000))} min ago (${Math.round((hit.ms as number) / 1000)}s then), on the same machine with the same secrets: not run again.` };
    }
  }
  const day = new Date().toISOString().slice(0, 10);
  const budget = co.limits.checkMinutes * 60_000;
  const used = Number(co.meta(`checks_ms:${day}`) ?? 0);
  if (budget > 0 && used >= budget) throw new CheckBudgetError(budget / 60_000, Date.parse(`${day}T00:00:00Z`) + 86_400_000);
  const pool = await co.meter("checks", { gate: true });
  if (pool && !pool.ok) throw new CheckBudgetError(pool.cap, pool.resets, co.poolEmpty("checks", pool, "the merge queue waits"));
  const src = await checkSource(co, w, commit).catch((e) => { console.error("checks source", e); return null; });
  let r: CheckResult;
  try {
    r = await runCheck(co.env, co.project, src?.source ?? (await allFiles()), command, timeoutSec, secrets, undefined, co.checkSize, caller);
  } finally {
    if (src) co.waitUntil(src.done());
  }
  const fetched = !!src && !r.fetchFailed;
  if (r.fetchFailed) {
    // The runner couldn't fetch the code: send it the files, as before, so the checks still run.
    console.error("checks fetch failed, sending the files", r.output.slice(-500));
    r = await runCheck(co.env, co.project, await allFiles(), command, timeoutSec, secrets, undefined, co.checkSize, caller);
  }
  co.setMeta(`checks_ms:${day}`, String(used + r.ms));
  await co.meter("checks", { add: co.checkMinutesOf(r.ms) });
  if (key && r.ok) {
    co.sql.exec("INSERT OR REPLACE INTO check_passes (key, tree, commit_oid, command, ms, at) VALUES (?, ?, ?, ?, ?, ?)", key, await w.treeOf(commit), commit, command, r.ms, Date.now());
    co.sql.exec("DELETE FROM check_passes WHERE at <= ?", Date.now() - CHECK_PASS_TTL_MS);
  }
  // Say what ran where, so a failure reads as the code's or the setup's.
  if (r.replaced) return r;
  r.output = `[Mergery] ${flat.size} files at ${commit.slice(0, 7)}, a fresh copy with nothing installed${fetched ? " (fetched by the runner)" : ""}; ran \`${command}\`${added ? ` (Mergery added \`${added}\`: the check command installs nothing)` : ""}\n${r.output}`;
  return r;
}

/** The merge queue's runs: one pass at a time, so a new one replaces a pass that was cut off mid-run. */
const MERGE_CALLER = "merge";

/**
 * Run the checks on the whole batch as it would land. If they pass, it all
 * lands. If not, go one change at a time on top of what already passed, so
 * a change that breaks main only together with another is caught, and the
 * rest still land.
 */
export async function checkBatch(co: Coord, w: GitRepo, main: string, landed: { ch: any; before: string; commit: string }[]) {
  const ids = landed.map((l) => l.ch.id as number);
  co.emit("checks.started", { data: { changes: ids, command: co.checks!.command } });
  const whole = await checkCommit(co, w, landed[landed.length - 1].commit, false, undefined, true, MERGE_CALLER);
  chargeChecks(co, landed.map((l) => l.ch.agent_id as string), whole.ms);
  if (whole.replaced) throw new Error("a newer merge pass replaced this one's checks; it carries on");
  if (whole.ok) {
    for (const l of landed) recordChecks(co, l.ch, whole, l.commit);
    return { landed, tip: landed[landed.length - 1].commit };
  }
  if (isOomKill(whole)) {
    throw new Error("the check runner was killed for memory (exit 137) before any test output; retrying");
  }
  if (landed.length === 1) {
    checksFailed(co, landed[0].ch, whole);
    return { landed: [], tip: main };
  }
  const kept: typeof landed = [];
  let tip = main;
  for (const { ch } of landed) {
    let commit: string;
    if (await w.isAncestor(ch.head, tip)) commit = tip;
    else if (await w.isAncestor(tip, ch.head)) commit = ch.head;
    else {
      const result = await w.merge(tip, ch.head);
      if (!result.tree) { recordConflict(co, ch, result.conflicts); continue; }
      commit = await w.commit(result.tree, [tip, ch.head], mergeMessage(co, ch), MERGE_IDENTITY);
    }
    const r = await checkCommit(co, w, commit, false, undefined, true, MERGE_CALLER);
    chargeChecks(co, [ch.agent_id as string], r.ms);
    if (r.replaced) throw new Error("a newer merge pass replaced this one's checks; it carries on");
    if (isOomKill(r)) {
      throw new Error("the check runner was killed for memory (exit 137) before any test output; retrying");
    }
    if (!r.ok) { checksFailed(co, ch, r, kept.map((k) => k.ch.id as number)); continue; }
    recordChecks(co, ch, r, commit);
    kept.push({ ch, before: tip, commit });
    tip = commit;
  }
  return { landed: kept, tip };
}

export function recordChecks(co: Coord, ch: any, r: CheckResult, commit: string) {
  co.sql.exec("UPDATE changes SET checks = ? WHERE id = ?", JSON.stringify({ ...r, commit, at: Date.now() }), ch.id);
  co.emit("checks.passed", { change: ch.id, task: ch.task_id, data: { command: r.command, ms: r.ms, ...(r.runner === "reused" ? { reused: true } : {}) } });
  co.setMeta("checks_misconfigured", null);
}

/** The tests failed with this change on main: back to its author, like a conflict. */
export function checksFailed(co: Coord, ch: any, r: CheckResult, alongside: number[] = []) {
  co.sql.exec("UPDATE changes SET status = 'checks_failed', checks = ?, updated_at = ? WHERE id = ?", JSON.stringify({ ...r, at: Date.now(), alongside }), Date.now(), ch.id);
  const touched = ((ch.files ?? []) as FileChange[]).map((f) => f.path);
  const why = checkHint(r.output, r.exitCode, touched);
  co.emit("checks.failed", {
    change: ch.id, task: ch.task_id, to: ch.agent_id,
    data: {
      command: r.command, exitCode: r.exitCode, output: r.output.slice(-1500), hint: why?.hint, blame: why?.blame,
      alongside: alongside.length ? alongside.map((id) => `#${id} ${co.change(id).title}`) : undefined,
      advice: why?.blame === "project"
        ? `The checks couldn't run, and it isn't your change: ${why.hint} Tell the humans (ask_human) if nobody has; once the command is fixed, update_change to queue it again.`
        : `The project's checks fail with your change on main${alongside.length ? ` (after ${alongside.map((id) => `#${id}`).join(", ")}, which land first)` : ""}.${why ? ` ${why.hint}` : ""} sync_workspace, fix it, run_checks to see it pass, then update_change.`,
    },
  });
  // A check command that can't run is the owner's to fix: say so where people look, once per command.
  if (why?.blame === "project" && JSON.parse(co.meta("checks_misconfigured") ?? "{}").command !== co.checks?.command) {
    co.setMeta("checks_misconfigured", JSON.stringify({ command: co.checks?.command, hint: why.hint, since: Date.now(), change: ch.id }));
    co.emit("checks.misconfigured", { change: ch.id, data: { command: co.checks?.command, hint: why.hint } });
  }
  if (!alongside.length) maybeAutoBisect(co);
}

/** Run the checks on what would land from a task's workspace: main with the workspace merged in. */
export async function checkWorkspace(co: Coord, actor: Agent, taskId: number) {
  const task = co.task(taskId);
  if (task.assignee !== actor.id && actor.id !== "admin") throw new HttpError(403, `task ${taskId} is assigned to ${task.assignee ? co.agentName(task.assignee as string) : "nobody"}, not to you (${actor.name})`);
  if (!co.checks) throw new HttpError(409, "this project has no check command; an owner sets one in Settings");
  if (!task.workspace) throw new HttpError(409, `task ${taskId} has no workspace yet; claim it first`);
  const w = await openMain(co, "read", undefined, MERGE_HISTORY);
  const main = (await w.head())!;
  const head = await w.fetchFrom("ws", remote(co, task.workspace as string, await token(co, task.workspace as string, "read")), "main", WS_DEPTH);
  const merged = await w.isAncestor(main, head) ? null : await w.merge(main, head);
  let commit = head, note = "Ran on your workspace, which already includes main.";
  if (merged?.tree) {
    commit = await w.commit(merged.tree, [main, head], "checks", MERGE_IDENTITY);
    note = "Ran on main with your workspace merged in: what would land.";
  } else if (merged) note = "Your workspace conflicts with main, so this ran on your workspace alone; sync_workspace before you submit.";
  assertCheckQuota(co, actor);
  // Same agent, same task: a rerun replaces the one still going (the agent stopped waiting for it). Another
  // agent's run, or this agent's on another task, waits its turn instead.
  const r = await checkCommit(co, w, commit, true, undefined, true, `agent:${actor.id}:task:${taskId}`).catch((e) => {
    if (e instanceof CheckBudgetError) throw new HttpError(429, e.message);
    if (e instanceof CheckBusyError) throw new HttpError(503, e.message);
    throw e;
  });
  chargeChecks(co, [actor.id], r.ms);
  co.emit("checks.ran", { actor: actor.id, task: taskId, data: { ok: r.ok, command: r.command, ms: r.ms, ...(r.replaced ? { replaced: true } : {}) } });
  if (r.replaced) return { ...r, note: "A newer run_checks of yours on this task replaced this one, so it was stopped. Its result is the one to read." };
  return { ...r, note };
}

/** The record of a landed change, as a git note: what, why, who reviewed it, and what was decided. */
export async function gitNote(co: Coord, id: number): Promise<string> {
  const ch = co.change(id);
  const task = co.task(ch.task_id);
  const ctx = await co.context.get(`${co.project}/changes/${id}/context.json`);
  const saved = ctx ? ((await ctx.json()) as any) : null;
  const clip = (v: unknown, n = 600) => {
    const t = typeof v === "string" ? v : JSON.stringify(v);
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };
  const lines = [`Mergery change #${id}: ${ch.title}`, `Task #${task.id}: ${task.title}`, `Author: ${co.agentName(ch.agent_id)}`];
  if (ch.summary) lines.push("", ch.summary);
  const context = saved?.context && typeof saved.context === "object" ? saved.context : {};
  for (const [k, v] of Object.entries(context).slice(0, 8)) lines.push(`${k}: ${clip(v)}`);
  const reviews = co.sql.exec("SELECT reviewer, verdict, body FROM reviews WHERE change_id = ? AND verdict != 'comment' ORDER BY id", id).toArray();
  if (reviews.length) {
    lines.push("", "Reviews:");
    for (const r of reviews) lines.push(`- ${co.agentName(r.reviewer as string)} ${r.verdict === "approve" ? "approved" : "requested changes"}${r.body ? `: ${clip((r.body as string).split("\n")[0], 200)}` : ""}`);
  }
  const decisions = co.decisionRows("change_id = ? OR task_id = ?", id, ch.task_id);
  if (decisions.length) {
    lines.push("", "Decisions:");
    for (const d of decisions.slice(0, 6)) lines.push(`- ${d.byName ?? d.by}: ${clip(d.decision, 300)}`);
  }
  if (task.attempt) lines.push("", `Won contest #${task.parent} over the other attempts.`);
  // The session logs behind it, pinned by fingerprint: the evidence for why it was made.
  const traces = co.sql.exec(`SELECT id, agent_id, session_id, version, sha256 FROM traces WHERE ${LIVE_TRACE} AND sha256 IS NOT NULL AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?)) ORDER BY id`, id, id).toArray();
  if (traces.length) {
    lines.push("", "Session traces:");
    for (const t of traces.slice(0, 10)) lines.push(`Loom-Trace: #${t.id} v${t.version ?? 1} ${co.agentName(t.agent_id as string)}${t.session_id ? ` session ${t.session_id}` : ""} sha256:${t.sha256}`);
  }
  return lines.join("\n").slice(0, 6000);
}

export async function writeGitNotes(co: Coord, landed: { id: number; oid: string }[]) {
  if (!landed.length) return;
  const notes = await Promise.all(landed.map(async (l) => ({ oid: l.oid, text: await gitNote(co, l.id) })));
  const remote = await mainRemote(co, "write");
  const w = await openMain(co, "write", remote);
  await w.addNotes(remote, notes, MERGE_IDENTITY);
}

/** What main was just before a change landed. Older changes didn't record it: the merge commit's first parent, or the change landed before it. */
export async function mergedBefore(co: Coord, w: GitRepo, ch: any): Promise<string | null> {
  if (ch.merged_before) return ch.merged_before as string;
  const parents = await w.parents(ch.merged_commit as string);
  if (parents.length > 1) return parents[0];
  const prev = co.sql.exec("SELECT merged_commit FROM changes WHERE merged_version < ? AND merged_commit IS NOT NULL AND merged_commit != ? ORDER BY merged_version DESC, id DESC LIMIT 1", ch.merged_version, ch.merged_commit).toArray()[0];
  return (prev?.merged_commit as string | undefined) ?? (ch.base as string | null) ?? null;
}

/**
 * Undo a landed change: a task and a change that take it back out of main,
 * through the merge queue like anything else, so the checks still run. A
 * person's revert goes straight to the queue; an agent's needs review.
 */
/** A change only a person can approve, whatever the approval count: a revert Mergery opened by itself. */
export function personApproves(co: Coord, id: number): boolean {
  const task = co.sql.exec("SELECT task_id FROM changes WHERE id = ?", id).toArray()[0]?.task_id;
  return task != null && co.meta(`person_approves:t${task}`) === "1";
}

/**
 * hold: a revert Mergery opens by itself, which waits for a person's approval instead of going straight to the queue.
 * why: what Needs a person says about a held revert (an auto-bisect's broken checks unless given).
 */
export async function revertChange(co: Coord, actor: Agent, id: number, body: { reason?: string }, hold = false, why?: string) {
  const ch = co.change(id);
  if (ch.status !== "merged" || !ch.merged_commit) throw new HttpError(409, `change ${id} hasn't landed (${ch.status}); close it instead`);
  const open = co.sql.exec("SELECT t.id, c.id AS change FROM tasks t LEFT JOIN changes c ON c.task_id = t.id AND c.status NOT IN ('abandoned','closed') WHERE t.reverts = ? AND t.status NOT IN ('closed','abandoned')", id).toArray()[0];
  if (open) throw new HttpError(409, open.change ? `change #${open.change} already reverts #${id}` : `task #${open.id} already reverts #${id}`);
  const reason = String(body?.reason ?? "").trim();
  const w = await openMain(co, "read");
  const main = (await w.head())!;
  const before = await mergedBefore(co, w, ch);
  const trial = await w.revert(ch.merged_commit as string, before, main);
  if (!trial.tree) {
    const paths = trial.conflicts.map((c) => c.path);
    const later = co.sql.exec("SELECT id, title, files FROM changes WHERE status = 'merged' AND merged_version > ? ORDER BY merged_version", ch.merged_version).toArray()
      .filter((c) => (JSON.parse((c.files as string) ?? "[]") as FileChange[]).some((f) => paths.includes(f.path))).map((c) => `#${c.id} ${c.title}`);
    throw new HttpError(409, `change ${id} can't be reverted cleanly: later changes edited the same lines in ${paths.join(", ")}${later.length ? ` (${later.join("; ")})` : ""}. Revert those first, or file a task to undo it by hand.`);
  }
  if (!diffFlat(await w.flatten(main), await w.flattenTree(trial.tree)).length) throw new HttpError(409, `change ${id} is already undone on main`);
  const task = co.createTask(actor, { title: `Revert #${id}: ${ch.title}`, description: `Takes change #${id} (by ${co.agentName(ch.agent_id)}) back out of main.${reason ? `\n\nWhy: ${reason}` : ""}` }) as any;
  const taskId = (task.id ?? task.task?.id) as number;
  co.sql.exec("UPDATE tasks SET reverts = ? WHERE id = ?", id, taskId);
  const claimed = await claim(co, actor, taskId);
  if (!claimed.workspace) throw new HttpError(500, `revert task ${taskId} did not receive a workspace`);
  const ws = claimed.workspace.name;
  const wsRemote = remote(co, ws, await token(co, ws, "write"));
  const head = await w.fetchFrom("ws", wsRemote, "main", WS_DEPTH);
  const result = await w.revert(ch.merged_commit as string, before, head);
  if (!result.tree) throw new HttpError(409, `main moved while reverting change ${id}; try again`);
  const commit = await w.commit(result.tree, [head], `Revert "${ch.title}"\n\nThis reverts change #${id} (${ch.merged_commit}).${reason ? `\n\n${reason}` : ""}`, { name: actor.name, email: `${actor.id}@agents.mergery.dev` });
  co.setMeta(`pushed:${ws}`, commit);
  await w.push(wsRemote, commit);
  const files = await w.changes(head, commit);
  co.sql.exec("INSERT INTO intents (task_id, agent_id, paths, description, created_at) VALUES (?, ?, ?, ?, ?)", taskId, actor.id, JSON.stringify(files.map((f) => f.path)), `Revert change #${id}`, Date.now());
  // Marked before submitting, so a project that needs no approvals doesn't queue it on the spot.
  if (hold) co.setMeta(`person_approves:t${taskId}`, "1");
  const submitted = await co.submitChange(actor, { taskId, title: `Revert #${id}: ${ch.title}`, summary: `Reverts change #${id}, "${ch.title}", by ${co.agentName(ch.agent_id)}.${reason ? ` ${reason}` : ""}`, context: { revertOf: id, reason: reason || undefined } });
  const rid = (submitted as any).id as number;
  const byPerson = !hold && (actor.role === "human" || actor.id === "admin");
  if (hold) {
    co.emit("approval.needs_human", { change: rid, task: taskId, data: { paths: [], reason: why ?? `Mergery found that change #${id} broke the checks and opened this revert; a person decides whether it lands` } });
  }
  if (byPerson && co.change(rid).status === "review") await enqueue(co, rid);
  co.emit("change.reverting", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { revert: rid, title: ch.title, reason, queued: byPerson, auto: hold } });
  return { ...co.change(rid), reverts: id, note: hold ? "Mergery opened it by itself, so it waits for a person to approve." : byPerson ? "A person asked for it, so it goes straight to the merge queue; the checks still run." : "It needs review like any change: request_review." };
}

export function landedHistory(co: Coord): { change: number; title: string; commit: string; version: number; agent: string }[] {
  const seen = new Set<string>();
  return co.sql.exec("SELECT id, title, merged_commit, merged_version, agent_id FROM changes WHERE status = 'merged' AND merged_commit IS NOT NULL ORDER BY merged_version, id").toArray()
    .filter((r) => (seen.has(r.merged_commit as string) ? false : (seen.add(r.merged_commit as string), true)))
    .map((r) => ({ change: r.id as number, title: r.title as string, commit: r.merged_commit as string, version: r.merged_version as number, agent: r.agent_id as string }));
}

/**
 * Find the change that made the checks (or another command) start failing:
 * check main, step back until they pass, then halve the range. Runs in the
 * background; bisect.done says which change it was.
 */
export async function startBisect(co: Coord, actor: Agent, body: { command?: string; good?: number; reason?: string }, auto = false) {
  if (!co.checks) throw new HttpError(409, "this project has no check command; an owner sets one in Settings");
  if (co.sql.exec("SELECT 1 FROM bisects WHERE status = 'running' AND created_at > ?", Date.now() - BISECT_STALE_MS).toArray().length) throw new HttpError(409, "a bisect is already running; GET /bisects to follow it");
  const command = typeof body?.command === "string" && body.command.trim() ? body.command.trim() : null;
  if (command && command.length > 2000) throw new HttpError(400, "command is at most 2000 characters");
  if (!auto) assertCheckQuota(co, actor);
  const good = body?.good != null ? Number(body.good) : null;
  if (good != null && co.change(good).status !== "merged") throw new HttpError(400, `good must be a landed change; #${good} is ${co.change(good).status}`);
  const row = co.sql.exec("INSERT INTO bisects (started_by, reason, command, auto, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id", actor.id, String(body?.reason ?? "").slice(0, 500) || null, command, auto ? 1 : 0, Date.now()).one();
  const id = row.id as number;
  co.emit("bisect.started", { actor: actor.id, data: { bisect: id, command: command ?? co.checks.command, auto } });
  co.waitUntil(runBisect(co, id, actor, command, good).catch((e) => {
    co.sql.exec("UPDATE bisects SET status = 'failed', error = ?, done_at = ? WHERE id = ?", String(e?.message ?? e).slice(0, 1000), Date.now(), id);
    co.emit("bisect.failed", { actor: actor.id, data: { bisect: id, error: String(e?.message ?? e).slice(0, 300) } });
  }));
  return bisectView(co, id);
}

export async function runBisect(co: Coord, id: number, actor: Agent, command: string | null, goodChange: number | null) {
  const history = landedHistory(co);
  const w = await openMain(co, "read", undefined, HISTORY);
  const main = (await w.head())!;
  // The point before the first landed change, so a project broken by its first change still finds it.
  const first = history[0] ? co.change(history[0].change) : null;
  const root = first ? await mergedBefore(co, w, first) : null;
  const points = [...(root ? [{ change: 0, title: "before any change landed", commit: root, version: 0, agent: "" }] : []), ...history];
  if (!points.length || points[points.length - 1].commit !== main) points.push({ change: 0, title: "main", commit: main, version: co.mainVersion, agent: "" });
  // An agent's own command only gets the secrets agents' runs get.
  const onDemand = !!command && actor.role !== "human" && actor.id !== "admin";
  const steps: { change: number; title: string; version: number; ok: boolean; ms: number; output?: string }[] = [];
  const results = new Map<number, boolean>();
  const test = async (i: number) => {
    if (results.has(i)) return results.get(i)!;
    if (steps.length >= MAX_BISECT_RUNS) throw new Error(`gave up after ${MAX_BISECT_RUNS} runs`);
    const p = points[i];
    const r = await checkCommit(co, w, p.commit, onDemand, command ?? undefined, false, `bisect:${id}`);
    chargeChecks(co, [actor.id], r.ms);
    steps.push({ change: p.change, title: p.title, version: p.version, ok: r.ok, ms: r.ms, ...(r.ok ? {} : { output: r.output.slice(-800) }) });
    co.sql.exec("UPDATE bisects SET steps = ? WHERE id = ?", JSON.stringify(steps), id);
    results.set(i, r.ok);
    return r.ok;
  };
  const finish = async (verdict: string, culprit: number | null) => {
    co.sql.exec("UPDATE bisects SET status = 'done', verdict = ?, culprit = ?, done_at = ? WHERE id = ?", verdict, culprit, Date.now(), id);
    // An automatic bisect also opens the revert, for a person to approve. A failed revert (say, later changes touched the same lines) leaves the finding.
    let revert: number | null = null;
    const auto = !!co.sql.exec("SELECT auto FROM bisects WHERE id = ?", id).one().auto;
    if (auto && culprit && !revertOf(co, culprit)) {
      try { revert = ((await revertChange(co, actor, culprit, { reason: `Auto-bisect #${id}: ${verdict}.` }, true)) as any).id; }
      catch (e: any) { co.sql.exec("UPDATE bisects SET error = ? WHERE id = ?", `couldn't open the revert: ${String(e?.message ?? e).slice(0, 500)}`, id); }
    }
    const ch = culprit ? co.change(culprit) : null;
    co.emit("bisect.done", {
      actor: actor.id, change: culprit ?? undefined, task: ch?.task_id, to: ch?.agent_id,
      data: { bisect: id, verdict, culprit, title: ch?.title, author: ch ? co.agentName(ch.agent_id) : undefined, runs: steps.length, revert,
        advice: ch ? `Change #${culprit} is where \`${command ?? co.checks!.command}\` started failing. ${revert ? `Mergery opened revert #${revert}; a person approves it, or fix it with a new task first.` : `Fix it with a new task, or revert_change #${culprit}.`}` : undefined },
    });
  };
  let bad = points.length - 1;
  if (await test(bad)) return finish("main passes: nothing to bisect", null);
  let good = -1;
  if (goodChange != null) {
    good = points.findIndex((p) => p.change === goodChange);
    if (!(await test(good))) return finish(`fails at #${goodChange} too, which was given as good`, null);
  } else {
    for (let step = 1; ; step *= 2) {
      const i = Math.max(bad - step, 0);
      if (await test(i)) { good = i; break; }
      bad = i;
      if (i === 0) return finish("fails at every point back to the first, so no single change broke it", null);
    }
  }
  while (bad - good > 1) {
    const mid = Math.floor((good + bad) / 2);
    if (await test(mid)) good = mid; else bad = mid;
  }
  const culprit = points[bad];
  if (!culprit.change) return finish("main fails, but no landed change is to blame", null);
  return finish(`#${culprit.change} broke it`, culprit.change);
}

export function bisectView(co: Coord, id: number) {
  const b = co.sql.exec("SELECT * FROM bisects WHERE id = ?", id).toArray()[0] as any;
  if (!b) throw new HttpError(404, `no bisect ${id}`);
  const stale = b.status === "running" && Date.now() - b.created_at > BISECT_STALE_MS;
  const culprit = b.culprit ? co.change(b.culprit) : null;
  return {
    id, status: stale ? "failed" : b.status, command: b.command ?? co.checks?.command ?? null, auto: !!b.auto, reason: b.reason,
    startedBy: co.agentName(b.started_by) ?? b.started_by, createdAt: b.created_at, doneAt: b.done_at,
    steps: JSON.parse(b.steps ?? "[]"), verdict: b.verdict ?? (stale ? "stopped before it finished" : null), error: b.error,
    culprit: culprit ? { id: culprit.id, title: culprit.title, author: co.agentName(culprit.agent_id), revertedBy: revertOf(co, culprit.id) } : null,
  };
}

export function lastBisect(co: Coord) {
  const r = co.sql.exec("SELECT id FROM bisects ORDER BY id DESC LIMIT 1").toArray()[0];
  return r ? bisectView(co, r.id as number) : null;
}

export function revertOf(co: Coord, id: number): number | null {
  return (co.sql.exec("SELECT c.id FROM tasks t JOIN changes c ON c.task_id = t.id WHERE t.reverts = ? AND c.status NOT IN ('abandoned','closed') ORDER BY c.id DESC LIMIT 1", id).toArray()[0]?.id as number | undefined) ?? null;
}

/**
 * Main looks broken when the checks keep failing for changes by different
 * agents with nothing passing in between. Then Mergery checks main itself and,
 * if it fails, bisects to find the change that broke it.
 */
export function maybeAutoBisect(co: Coord) {
  if (co.meta("auto_bisect") === "off" || !co.checks) return;
  const since = co.sql.exec("SELECT MAX(seq) AS s FROM events WHERE type IN ('checks.passed','bisect.started')").one().s as number | null;
  const failed = co.sql.exec("SELECT DISTINCT e.change_id, c.agent_id FROM events e JOIN changes c ON c.id = e.change_id WHERE e.type = 'checks.failed' AND e.seq > ?", since ?? 0).toArray();
  if (failed.length < AUTO_BISECT_AFTER || new Set(failed.map((f) => f.agent_id)).size < 2) return;
  const loom = { id: "admin", name: "Mergery", role: "human", owner: true } as unknown as Agent;
  startBisect(co, loom, { reason: `${failed.length} changes by different agents failed the checks in a row` }, true).catch((e) => console.error("auto bisect", e));
}
