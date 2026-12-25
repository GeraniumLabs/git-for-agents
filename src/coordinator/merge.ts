// The merge queue: merge passes, retries and failures, conflicts, reconciling a
// pass that was cut off, and what happens once a change lands. Moved out of
// ProjectCoordinator as plain functions over the coordinator (see ./context.ts).
// alarm() stays in the class and calls mergeBatch and reconcileMerging. Git goes
// through ./git.ts (openMain, mainRemote, remote, token), the seam the git
// service replaces; the merge itself (diff3, structured conflicts) is ../gitops.ts.

import type { Agent, Role } from "../coordinator";
import type { Coord } from "./context";
import { activeIntents } from "./tasks";
import { mainRemote, openMain, openRepo, remote, token } from "./git";
import { mirrorSoon, serialTags, syncTags, tagsPending } from "./mirror";
import { learn } from "./reviews";
import { CheckBudgetError, HttpError, MERGE_IDENTITY, MERGE_STALL_MS, randomId } from "./shared";
import { endTeam } from "./teams";
import { checkBatch, writeGitNotes } from "./checks";
import { flowIds } from "./mergeflow";
import { isTest } from "../brief";
import { type FileChange, type FileConflict, type GitRepo, MERGE_HISTORY, type Remote, WS_DEPTH } from "../gitops";
import { MERGE_ATTEMPTS, MERGE_SLOW_RETRY_MS, isMergeLockActive, mergeRetryDelay } from "../mergelock";
import { matches } from "../paths";
import { isRuleFile } from "../reposkills";
import { readIds } from "../tasklists";
import { openAfterReview } from "./afterreview";
import { closeCarriedAfterLanding } from "./carried";

/** How far back main's history reconcileMerging looks for a cut-off change's head: past the last few landings, not all of history. */
const RECONCILE_HISTORY = 50;


export async function enqueue(co: Coord, id: number) {
  co.setMeta(`merge_attempts:${id}`, null);
  co.sql.exec("UPDATE changes SET status = 'queued', updated_at = ? WHERE id = ?", Date.now(), id);
  const position = co.sql.exec("SELECT COUNT(*) AS n FROM changes WHERE status IN ('queued','merging') AND id <= ?", id).one().n;
  const bases = co.stackBases(id);
  // Stacked on a change that hasn't landed: approved, but it waits (the queue skips it, BASE_LANDED_SQL) until its base lands.
  co.emit("change.queued", { change: id, task: co.change(id).task_id, data: bases.length ? { position, waitsForChange: bases[0].id, bases: bases.map((b) => b.id) } : { position } });
  await co.setAlarm(Date.now());
}

/** One change folded into a merge: main before it, and the commit that brings it in. */
export type Folded = { id: number; before: string; commit: string };

/**
 * A merge between steps: main when it started, the tip with every change
 * folded in, and the changes in it. When the merge runs as a Workflow
 * (./mergeflow.ts) each step is its own call, and the object can be reset
 * between them, so the tip's commits wait on `branch`, a short-lived branch of
 * main's repository, instead of in this object's memory.
 */
export type Staged = { run: string; main: string; tip: string; branch: string | null; landed: Folded[] };

/** A change that reached main: its version and the files it changed, for what follows a landing. */
export type Landed = Folded & { version: number; files: FileChange[] };

/** The first step of a merge: the changes are merging from here on, and the queue says so. */
export async function startMerge(co: Coord, ids: number[]) {
  const t = Date.now();
  for (const id of ids) {
    co.sql.exec("UPDATE changes SET status = 'merging', updated_at = ? WHERE id = ?", t, id);
    co.emit("merge.started", { change: id, task: co.change(id).task_id, data: { batch: ids.length } });
  }
  // If this object is cut off mid-merge (after main moved, say), nothing would ever finish these:
  // come back and reconcile them with main.
  await co.armAlarm(t + MERGE_STALL_MS + 10_000);
}

/**
 * Merge a batch of queued changes into main in one pass: fetch main once,
 * fold each change in on top of the previous one (a commit per change, so
 * history stays per change), and push once. A change that conflicts with
 * main or with an earlier change in the batch is routed back to its agent;
 * the rest still land. With many agents this is what keeps the queue moving:
 * the cost of a pass is mostly fetching and pushing main.
 *
 * This runs the steps one after another in this call, the way the queue
 * merged before Workflows, and is what a server without the MERGE_FLOW binding
 * still does. With the binding, ./mergeflow.ts runs the same steps as a
 * Workflow, one call each.
 */
export async function mergeBatch(co: Coord, ids: number[]) {
  await startMerge(co, ids);
  const run = { w: null as GitRepo | null };
  const folded = await foldMerge(co, `inline-${Date.now().toString(36)}`, ids, run);
  if (!folded) return;
  const checked = await checkMerge(co, folded, run);
  if (!checked) return;
  const landed = await landMerge(co, checked, run);
  if (landed) await afterMerge(co, landed);
}

/**
 * Main, for a step of a merge: the workspace an inline merge carries from step
 * to step, or a fresh one that picks up the staged tip from its branch.
 */
async function openStaged(co: Coord, staged: Staged | null, carry?: { w: GitRepo | null }): Promise<{ w: GitRepo; mainW: Remote }> {
  const mainW = await mainRemote(co, "write");
  if (carry?.w) return { w: carry.w, mainW };
  const w = await openMain(co, "write", mainW, MERGE_HISTORY);
  if (staged?.branch) await w.fetchFrom("staged", mainW, staged.branch, MERGE_HISTORY);
  if (carry) carry.w = w;
  return { w, mainW };
}

/**
 * Put the tip on a new branch for the next step (a Workflow's). Each step gets
 * its own branch name because a push only fast-forwards, and checks may
 * rebuild the tip from fewer changes. The branch before it stays: a step run
 * again after a cut-off starts from its input, which names that one. The
 * merge's last step drops them all (endFlow in ./mergeflow.ts).
 */
async function stage(co: Coord, w: GitRepo, mainW: Remote, staged: Staged, step: string): Promise<Staged> {
  if (staged.tip === staged.main) return { ...staged, branch: null };
  // Random too: a step run again after a cut-off can't push a new start over the branch its first try left.
  const branch = `mergery-merge/${staged.run}-${step}-${randomId(3)}`;
  await w.pushBranch(mainW, staged.tip, branch, staged.main);
  return { ...staged, branch };
}

/**
 * The changes of a staged merge, as rows, when every one of them is still
 * merging. If one left partway (withdrawn, say), the tip still holds its
 * commit, so none of them may land from it: the rest go back in the queue,
 * without counting it against them, and the next pass merges them again.
 */
function allMerging(co: Coord, landed: Folded[]): { ch: any; before: string; commit: string }[] | null {
  const rows = landed.map((l) => ({ ...l, ch: co.change(l.id) }));
  const live = rows.filter((l) => l.ch.status === "merging");
  if (live.length === rows.length) return rows;
  for (const { ch } of live) co.sql.exec("UPDATE changes SET status = 'queued', updated_at = ? WHERE id = ?", Date.now(), ch.id);
  return null;
}

/**
 * Fold each change into main, one merge commit per change. A change whose
 * workspace moved after approval goes back to review, and a conflict back to
 * its author; the rest go on. Null when nothing is left to land or the step
 * failed for the queue's own reasons (already counted and requeued).
 */
export async function foldMerge(co: Coord, run: string, ids: number[], carry?: { w: GitRepo | null }): Promise<Staged | null> {
  const now = () => Date.now();
  let w: GitRepo, mainW: Remote, main: string;
  try {
    ({ w, mainW } = await openStaged(co, null, carry));
    main = (await w.head())!;
  } catch (e: any) {
    await retryMerge(co, ids, e);
    return null;
  }
  const landed: Folded[] = [];
  let tip = main;
  for (const id of ids) {
    const ch = co.change(id);
    // A step that ran again after a reset: what it already sent back stays sent back.
    if (ch.status !== "merging") continue;
    try {
      const head = await w.fetchFrom(`ws${id}`, remote(co, ch.workspace, await token(co, ch.workspace, "read")), "main", WS_DEPTH);
      if (head !== ch.head) {
        // The agent pushed after review. Approval covered a different commit.
        co.sql.exec("UPDATE changes SET status = 'review', head = ?, updated_at = ? WHERE id = ?", head, now(), id);
        co.emit("change.updated", { change: id, task: ch.task_id, data: { head, reason: "workspace moved after approval; review again" } });
        co.requestReview(id, ch.agent_id);
        continue;
      }
      let commit: string;
      if (await w.isAncestor(head, tip)) commit = tip;
      else if (await w.isAncestor(tip, head)) commit = head;
      else {
        const result = await w.merge(tip, head);
        if (!result.tree) { recordConflict(co, ch, result.conflicts); continue; }
        commit = await w.commit(result.tree, [tip, head], mergeMessage(co, ch), MERGE_IDENTITY);
      }
      landed.push({ id, before: tip, commit });
      tip = commit;
    } catch (e: any) {
      await retryMerge(co, [id], e);
    }
  }
  if (!landed.length) return null;
  const staged: Staged = { run, main, tip, branch: null, landed };
  if (carry) return staged;
  try {
    return await stage(co, w, mainW, staged, "fold");
  } catch (e: any) {
    await retryMerge(co, landed.map((l) => l.id), e);
    return null;
  }
}

/**
 * Run the project's checks on the folded tip. A batch that fails is tried one
 * change at a time, and only the changes that pass go on (./checks.ts,
 * checkBatch). Projects without checks pass straight through.
 */
export async function checkMerge(co: Coord, staged: Staged, carry?: { w: GitRepo | null }, deadline?: number): Promise<Staged | null> {
  if (!co.checks || staged.tip === staged.main) return staged;
  const ids = staged.landed.map((l) => l.id);
  let w: GitRepo, mainW: Remote;
  try {
    ({ w, mainW } = await openStaged(co, staged, carry));
  } catch (e: any) {
    await retryMerge(co, ids, e);
    return null;
  }
  const live = allMerging(co, staged.landed);
  if (!live) return null;
  let result: { landed: { ch: any; before: string; commit: string }[]; tip: string };
  if (deadline) co.mergeDeadline = deadline;
  try {
    result = await checkBatch(co, w, staged.main, live);
  } catch (e: any) {
    // The runner itself failed (not the tests): try again shortly.
    await retryMerge(co, live.map((l) => l.ch.id as number), e);
    return null;
  } finally {
    if (deadline) co.mergeDeadline = null;
  }
  if (!result.landed.length) return null;
  const checked: Staged = { ...staged, tip: result.tip, landed: result.landed.map(({ ch, before, commit }) => ({ id: ch.id as number, before, commit })) };
  if (carry || checked.tip === staged.tip) return checked;
  try {
    return await stage(co, w, mainW, checked, "checks");
  } catch (e: any) {
    await retryMerge(co, checked.landed.map((l) => l.id), e);
    return null;
  }
}

/**
 * Push the tip to main and record every change in it as merged, in one
 * synchronous step after the push. Safe to run again: when main already has
 * the tip (the push went through and the object was reset before it could
 * answer), it records without pushing, and changes already recorded are
 * returned as they were.
 */
export async function landMerge(co: Coord, staged: Staged, carry?: { w: GitRepo | null }): Promise<Landed[] | null> {
  const ids = staged.landed.map((l) => l.id);
  const recorded = staged.landed.map((l) => co.change(l.id));
  if (recorded.every((ch) => ch.status === "merged")) {
    // Recorded by an earlier run of this step, whose answer was lost: hand on what it recorded. Main has the
    // tip by now (and the staged branch may be gone).
    const w = await openStaged(co, { ...staged, branch: null }, carry).then((o) => o.w).catch(() => null);
    return Promise.all(staged.landed.map(async (l, n) => ({ ...l, version: recorded[n].merged_version as number,
      files: (await w?.changes(l.before, l.commit).catch(() => null)) ?? (recorded[n].files as FileChange[]) })));
  }
  let w: GitRepo, mainW: Remote;
  try {
    ({ w, mainW } = await openStaged(co, staged, carry));
  } catch (e: any) {
    await retryMerge(co, ids, e);
    return null;
  }
  const live = allMerging(co, staged.landed);
  if (!live) return null;
  try {
    const head = (await w.head())!;
    const pushed = head === staged.tip || (staged.tip !== staged.main && head !== staged.main && (await w.isAncestor(staged.tip, head)));
    if (!pushed && staged.tip !== staged.main) await w.push(mainW, staged.tip);
  } catch (e: any) {
    await retryMerge(co, live.map((l) => l.ch.id as number), e);
    return null;
  }
  // Main has moved: record every landed change before anything else can go wrong. Files and the
  // rest come after, so a cut-off here leaves records that say merged, not "merging" forever.
  let version = co.mainVersion;
  const versions = live.map(({ before, commit }) => (commit !== before ? ++version : version));
  for (const [n, { ch, before, commit }] of live.entries()) markMerged(co, ch, before, commit, versions[n], true);
  if (staged.branch) {
    const branch = staged.branch;
    co.waitUntil(w.deleteBranch(mainW, branch).catch((e) => console.error("merge branch", branch, e)));
  }
  const out: Landed[] = [];
  for (const [n, { ch, before, commit }] of live.entries()) {
    out.push({ id: ch.id as number, before, commit, version: versions[n], files: await w.changes(before, commit).catch(() => ch.files as FileChange[]) });
  }
  // Open changes whose commits just came in with these (a change stacked on them landed first): done, no approval needed (./carried.ts).
  if (staged.tip !== staged.main) await closeCarriedAfterLanding(co, w, staged.tip, out.map((l) => ({ id: l.id, commit: l.commit })));
  return out;
}

/**
 * What follows the landings of one merge: each change's afterMerged, and git
 * notes on main. With a run (a Workflow's), a change is recorded as done once
 * its afterMerged has finished, so a reset partway reruns it on the step's
 * retry: at least once, never skipped (a repeat costs a second change.merged
 * event, not a lost unblock). One that throws is logged and recorded: a
 * retry would only throw again, after repeating what came before the throw.
 * The merge's last step clears the record (endFlow in ./mergeflow.ts).
 */
export async function afterMerge(co: Coord, landed: Landed[], run?: string) {
  const key = run ? `merge_after:${run}` : null;
  const done = new Set<number>(key ? JSON.parse(co.meta(key) ?? "[]") : []);
  for (const { id, commit, version, files } of landed) {
    if (done.has(id)) continue;
    const ch = co.change(id);
    const unreviewed = co.skipsReview(ch.files) && !co.sql.exec("SELECT 1 FROM reviews WHERE change_id = ? LIMIT 1", id).toArray().length;
    try {
      // A Turbo landing that skipped the review Auto would have asked for gets one now (./afterreview.ts).
      const turbo = openAfterReview(co, id);
      await afterMerged(co, ch, commit, version, files, { batch: landed.length, ...(unreviewed ? { noReview: true } : {}), ...(turbo ? { turbo: true, reviewAfter: true } : {}) });
    } catch (e) {
      if (!key) throw e;
      console.error(`after the merge of #${id}`, e);
    }
    if (key) { done.add(id); co.setMeta(key, JSON.stringify([...done])); }
  }
  // Why each change landed travels with the repository, as git notes on main.
  const notes = landed.filter((l) => l.commit !== l.before).map(({ id, commit }) => ({ id, oid: commit }));
  co.notesChain = co.notesChain.then(() => writeGitNotes(co, notes)).catch((e) => console.error("git notes", e));
  co.waitUntil(co.notesChain);
}

/**
 * The records that say a change landed, in one synchronous step (a Durable
 * Object can't be cut off between these): the change, its task, its
 * intents, its workspace, and main's version. Tasks that depend on it can
 * be claimed from here on.
 */
export function markMerged(co: Coord, ch: any, before: string, commit: string, version: number, advanceMain: boolean) {
  const t = Date.now();
  co.sql.exec("UPDATE changes SET status = 'merged', merged_commit = ?, merged_version = ?, merged_before = ?, updated_at = ? WHERE id = ?", commit, version, before, t, ch.id);
  co.sql.exec("UPDATE tasks SET status = 'merged', updated_at = ? WHERE id = ?", t, ch.task_id);
  co.sql.exec("UPDATE tasks SET status = 'merged', updated_at = ? WHERE winner = ?", t, ch.id);
  for (const team of co.sql.exec("SELECT id FROM teams WHERE goal_task = ? AND status = 'active'", ch.task_id).toArray()) endTeam(co, team.id as number, ch.agent_id, `its goal, task #${ch.task_id}, landed`);
  co.sql.exec("UPDATE intents SET released_at = ? WHERE task_id = ? AND released_at IS NULL", t, ch.task_id);
  co.sql.exec("UPDATE workspaces SET status = 'merged', done_at = ? WHERE name = ?", t, ch.workspace);
  co.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND status IN ('open','accepted')", t, ch.id);
  co.setMeta(`merge_attempts:${ch.id}`, null);
  if (advanceMain && version >= co.mainVersion) {
    co.setMeta("main_version", String(version));
    co.setMeta("main_head", commit);
    co.readCache.mainMoved(co.mainRepo);
  }
  co.readCache.drop(ch.workspace);
}

/** What follows a landing: the event, memory, stale-workspace advice, unblocked tasks. */
export async function afterMerged(co: Coord, ch: any, commit: string, version: number, files: FileChange[], data: Record<string, unknown>) {
  co.emit("change.merged", { actor: ch.agent_id, change: ch.id, task: ch.task_id, data: { commit, version, files, ...data } });
  await co.meter("changes", { add: 1 });
  mirrorSoon(co);
  // A tag git turned away earlier gets another try.
  if (tagsPending(co, "git")) co.waitUntil(serialTags(co, () => syncTags(co, "git")).catch((e) => console.error("tags", e)));
  if (files.some((f) => isTest(f.path))) co.mainTestsStale = true;
  learn(co, ch.agent_id, "wrote", files, ch.symbols ?? {});
  await co.notesFromContext(ch).catch((e) => console.error("notes", e));
  adviseStale(co, ch.id, files.map((f) => f.path));
  const trustTitle = `#${ch.id} ${ch.title ?? ""}`.trim(), trustPaths = files.map((f) => f.path);
  co.trust(`merge of #${ch.id}`, async (t) => {
    const { flagged } = await t.merged(ch.agent_id, commit, trustTitle, trustPaths);
    co.setMeta("trust_last_merge", JSON.stringify({ change: ch.id, commit, stale: flagged.length }));
    if (flagged.length) co.sql.exec("UPDATE trust_links SET status = 'stale', note = ? WHERE entry IN (SELECT value FROM json_each(?))", `#${ch.id}`, JSON.stringify(flagged));
  }, { op: "merged", agent: ch.agent_id, commit, title: trustTitle, paths: trustPaths, change: ch.id });
  unblockDependents(co, ch.task_id as number);
  // Rebuild the repo skills index when a landing touched a guide or skill, so the next agent gets the new text.
  if (files.some((f) => isRuleFile(f.path))) co.waitUntil(co.skillIndex().catch((e) => console.error("skills", e)));
}

/** Emit task.unblocked for tasks waiting on a completed code or deliverable task. */
export function unblockDependents(co: Coord, completedTaskId: number) {
  const unblocked = new Set<number>();
  for (const r of co.sql.exec("SELECT id FROM tasks WHERE waits_for = ? AND status NOT IN ('merged','done','closed')", completedTaskId).toArray()) unblocked.add(r.id as number);
  for (const r of co.sql.exec("SELECT id, depends_on FROM tasks WHERE status = 'open' AND depends_on != '[]'").toArray()) {
    if (readIds(r.depends_on).includes(completedTaskId)) unblocked.add(r.id as number);
  }
  for (const id of unblocked) co.emit("task.unblocked", { task: id, data: { after: completedTaskId } });
}

/**
 * Finish merges that were cut off: a change still "merging" with no merge
 * running. Main is the truth. If main already contains the change's head,
 * the change landed: record it, at the commit that brought it in. If not,
 * it goes back in the queue. Runs from the alarm, and for an owner's
 * "Check main and finish".
 */
export async function reconcileMerging(co: Coord, only?: number[], by?: Agent): Promise<{ id: number; outcome: string; commit?: string }[]> {
  const stale = Date.now() - MERGE_STALL_MS;
  // Open changes whose workspace is gone can never land: withdraw them rather than retry forever.
  for (const r of co.sql.exec("SELECT c.id, c.workspace FROM changes c JOIN workspaces w ON w.name = c.workspace WHERE c.status NOT IN ('merged','closed','abandoned','merging') AND w.status = 'deleted'").toArray()) {
    co.withdraw(r.id as number, null, `its workspace ${r.workspace} was deleted, so it can't land; push the work to a new task if it's still needed`);
  }
  const rows = only?.length
    ? co.sql.exec("SELECT id FROM changes WHERE id IN (SELECT value FROM json_each(?)) AND status NOT IN ('closed','abandoned')", JSON.stringify(only)).toArray()
    : co.sql.exec("SELECT id FROM changes WHERE status = 'merging' AND updated_at < ?", stale).toArray();
  if (!rows.length) return [];
  const out: { id: number; outcome: string; commit?: string }[] = [];
  let w: GitRepo;
  try {
    w = await openMain(co, "read", undefined, MERGE_HISTORY);
  } catch (e) {
    console.error("reconcile: can't read main", e);
    return [];
  }
  const tip = (await w.head())!;
  for (const r of rows) {
    const ch = co.change(r.id as number);
    if (ch.status === "merging" && (isMergeLockActive(co.mergingSince) || flowIds(co).has(ch.id))) { out.push({ id: ch.id, outcome: "a merge is running right now; check again in a minute" }); continue; }
    let onMain = false;
    // A change cut off after main moved landed in the last few commits: look that far back, not through
    // all of history, which is what a "no" (the usual answer) would otherwise fetch.
    try { onMain = !!ch.head && (await w.isAncestor(ch.head, tip, RECONCILE_HISTORY)); } catch { onMain = false; /* main never received the commit */ }
    if (!onMain) {
      if (ch.status === "merging") {
        // Count it like any failed attempt: a merge that is cut off every time (checks that outlast
        // the alarm, say) otherwise loops forever, paying for a machine each round.
        // A cut-off is the queue's trouble (the object ran out of memory or was restarted), not the change's:
        // count it like any failed attempt, which slows the retries down past MERGE_ATTEMPTS, and keep the approval.
        const attempts = countMergeFailure(co, ch, "the merge was cut off before main moved; trying again", true);
        await co.armAlarm(Date.now() + mergeRetryDelay(attempts));
      }
      out.push({ id: ch.id, outcome: ch.status === "merging" ? "requeued" : "not on main" });
      continue;
    }
    // The commit that brought the change in: the queue's merge commit with the head as a later
    // parent, or the head itself when main fast-forwarded to it. Main's first-parent line can't
    // say: a later workspace merge may have fast-forwarded main past the queue's merge commit.
    const history = await w.log(tip, 1000);
    const merge = history.find((c) => c.message.startsWith(`Merge change #${ch.id}:`) && c.parents.slice(1).includes(ch.head))
      ?? history.find((c) => c.parents.slice(1).includes(ch.head));
    const landing: string = merge?.oid ?? ch.head;
    const before: string | null = merge ? merge.parents[0] : ((await w.parents(ch.head))[0] ?? null);
    // Already merged (an owner asked again): only correct where it says it landed.
    if (ch.status === "merged") {
      if (ch.merged_commit !== landing) co.sql.exec("UPDATE changes SET merged_commit = ?, merged_before = ? WHERE id = ?", landing, before, ch.id);
      out.push({ id: ch.id, outcome: ch.merged_commit !== landing ? "corrected" : "already merged", commit: landing });
      continue;
    }
    const same = co.sql.exec("SELECT merged_version FROM changes WHERE merged_commit = ? AND status = 'merged' AND id != ? LIMIT 1", landing, ch.id).toArray()[0];
    const prior = co.sql.exec("SELECT MAX(merged_version) AS v FROM changes WHERE status = 'merged' AND updated_at <= ?", ch.updated_at).one().v as number | null;
    // Versions count main's moves; one cut off mid-merge never got its number, so it shares its neighbour's.
    const version = (same?.merged_version as number | undefined) ?? (prior ?? 0) + 1;
    markMerged(co, ch, before ?? landing, landing, version, false);
    const files = await w.changes(before, landing).catch(() => ch.files as FileChange[]);
    await afterMerged(co, ch, landing, version, files, { reconciled: true, by: by?.name ?? "Mergery" });
    co.emit("merge.reconciled", { actor: by?.id ?? null, change: ch.id, task: ch.task_id, data: { commit: landing, version, why: `main already contained the change's head ${String(ch.head).slice(0, 7)}; its merge had been cut off` } });
    out.push({ id: ch.id, outcome: "merged", commit: landing });
  }
  return out;
}

export function mergeMessage(co: Coord, ch: any) {
  return `Merge change #${ch.id}: ${ch.title}\n\nTask #${ch.task_id}, by ${co.agentName(ch.agent_id)}.\n\n${ch.summary ?? ""}`.trim();
}

export async function retryMerge(co: Coord, ids: number[], e: any) {
  if (e instanceof CheckBudgetError) {
    // Out of check minutes for today: hold the queue until tomorrow (UTC), and say so once.
    for (const id of ids) co.sql.exec("UPDATE changes SET status = 'queued', updated_at = ? WHERE id = ?", e.until, id);
    if (co.meta("checks_budget_hit") !== String(e.until)) {
      co.setMeta("checks_budget_hit", String(e.until));
      co.emit("checks.budget", { data: { minutes: e.minutes, until: e.until, waiting: ids, advice: e.message } });
    }
    return;
  }
  console.error("merge failed", e);
  const error = String(e?.message ?? e);
  for (const id of ids) {
    const ch = co.change(id);
    // The workspace is gone: no retry can bring it back.
    const ws = co.sql.exec("SELECT status FROM workspaces WHERE name = ?", ch.workspace).toArray()[0];
    if (ws?.status === "deleted" || (/repository not found/i.test(error) && error.includes(ch.workspace))) {
      co.withdraw(id, null, `its workspace ${ch.workspace} no longer exists, so it can't land (${error})`);
      continue;
    }
    countMergeFailure(co, ch, error);
  }
}

/**
 * A merge attempt failed for the queue's own reasons: put the change back
 * in the queue, approval and all, a little later each time (5 s, 10 s, 20 s,
 * … up to 5 minutes). From MERGE_ATTEMPTS on it is tried every
 * MERGE_SLOW_RETRY_MS, and merge.stalled tells people and the author once,
 * since retrying alone isn't fixing it. Returns the attempt's number.
 */
export function countMergeFailure(co: Coord, ch: any, error: string, reconciled = false): number {
  const attempts = Number(co.meta(`merge_attempts:${ch.id}`) ?? 0) + 1;
  co.setMeta(`merge_attempts:${ch.id}`, String(attempts));
  const wait = mergeRetryDelay(attempts);
  co.sql.exec("UPDATE changes SET status = 'queued', updated_at = ? WHERE id = ?", Date.now() + wait, ch.id);
  co.emit("merge.retry", { change: ch.id, task: ch.task_id, data: { error, ...(reconciled ? { reconciled } : {}), attempt: attempts, of: MERGE_ATTEMPTS, retryIn: wait } });
  if (attempts === MERGE_ATTEMPTS) {
    co.emit("merge.stalled", { change: ch.id, task: ch.task_id, to: ch.agent_id, data: { error, attempts, retryEveryMinutes: MERGE_SLOW_RETRY_MS / 60_000,
      advice: `Merging failed ${attempts} times for reasons outside the change (${error}). It keeps its approval and stays queued, tried again every ${MERGE_SLOW_RETRY_MS / 60_000} minutes. Nothing to fix in the change; withdraw_change if it's no longer needed.` } });
  }
  return attempts;
}

/** Main moved: tell every other active agent whose work touches what landed. */
export function adviseStale(co: Coord, mergedChange: number, paths: string[]) {
  const intents = activeIntents(co);
  const notified = new Set<string>();
  for (const i of intents) {
    const hit = paths.filter((p) => i.paths.some((pat: string) => matches(pat, p)));
    if (!hit.length || notified.has(i.agent_id)) continue;
    notified.add(i.agent_id);
    co.emit("workspace.stale", { to: i.agent_id, task: i.task_id, change: mergedChange, data: { paths: hit, advice: "Main changed files you are working on. Call sync_workspace to merge main into your workspace now, while the gap is small." } });
  }
}

/** Attach to each conflict the merged changes (since `sinceVersion`) that touched the same file. */
export function explain(co: Coord, conflicts: FileConflict[], sinceVersion: number) {
  const causes = co.sql.exec("SELECT id, task_id, agent_id, title, summary, files FROM changes WHERE status = 'merged' AND merged_version > ?", sinceVersion).toArray();
  return conflicts.map((c) => ({
    ...c,
    causedBy: causes
      .filter((x) => (JSON.parse(x.files as string) as FileChange[]).some((f) => f.path === c.path))
      .map((x) => ({ change: x.id as number, task: x.task_id, agent: x.agent_id, agentName: co.agentName(x.agent_id as string), title: x.title, summary: x.summary })),
  }));
}

export function recordConflict(co: Coord, ch: any, conflicts: FileConflict[]) {
  const explained = explain(co, conflicts, ch.base_version ?? 0);
  co.sql.exec("UPDATE changes SET status = 'conflict', conflicts = ?, updated_at = ? WHERE id = ?", JSON.stringify(explained), Date.now(), ch.id);
  co.sql.exec("UPDATE tasks SET status = 'conflict', updated_at = ? WHERE id = ?", Date.now(), ch.task_id);
  co.emit("change.conflict", {
    change: ch.id, task: ch.task_id, to: ch.agent_id,
    data: { conflicts: explained.map((c) => ({ path: c.path, kind: c.kind, hunks: c.hunks.length, causedBy: c.causedBy.map((x) => `#${x.change} ${x.title} (${x.agentName})`) })), advice: "Call sync_workspace to see the conflicting hunks, then call it again with resolutions." },
  });
}

/**
 * Merge main into a task's workspace. Without resolutions this reports
 * conflicts (with base/ours/theirs hunks and the change that caused each).
 * With resolutions, it writes the merge commit to the workspace and, if the
 * task has a change in flight, puts it back in line.
 */
export async function sync(co: Coord, actor: Agent, target: { taskId?: number; changeId?: number }, resolutions?: Record<string, string | null>) {
  const open = target.taskId ? co.sql.exec("SELECT id FROM changes WHERE task_id = ? AND status NOT IN ('merged','abandoned')", target.taskId).toArray()[0] : undefined;
  const ch = target.changeId ? co.change(target.changeId) : open ? co.change(open.id as number) : null;
  if (ch?.status === "merging") throw new HttpError(409, "this change is being merged right now; wait for the result");
  const taskId = ch?.task_id ?? target.taskId!;
  const task = co.task(taskId);
  if (task.assignee !== actor.id && actor.id !== "admin") throw new HttpError(403, "not your task");
  if (!task.workspace) throw new HttpError(400, "task has no workspace yet; claim it first");
  const wsRow = co.sql.exec("SELECT * FROM workspaces WHERE name = ?", task.workspace).one() as any;
  const wsRemote = remote(co, task.workspace, await token(co, task.workspace, "write"));
  const w = await openRepo(co, wsRemote, "write");
  const ours = (await w.head())!;
  const main = await w.fetchFrom("main", await mainRemote(co, "read"), "main", MERGE_HISTORY);
  if (await w.isAncestor(main, ours)) return { status: "up-to-date", head: ours };
  const result = await w.merge(ours, main, resolutions ?? {});
  if (!result.tree) {
    const conflicts = explain(co, result.conflicts, wsRow.base_version ?? 0);
    if (!resolutions) {
      co.emit("workspace.conflict", {
        actor: actor.id, task: taskId, change: ch?.id ?? null, to: task.assignee,
        data: { conflicts: conflicts.map((c) => ({ path: c.path, kind: c.kind, hunks: c.hunks.length, causedBy: c.causedBy.map((x) => `#${x.change} ${x.title} (${x.agentName})`) })) },
      });
    }
    return {
      status: "conflict",
      conflicts,
      instructions: "For each path, write the full merged file content and call again with resolutions: { path: content }. Use null to delete a file.",
    };
  }
  const author = actor.id === "admin" ? { name: "admin", email: "admin@mergery.dev" } : { name: actor.name, email: `${actor.id}@agents.mergery.dev` };
  const commit = await w.commit(result.tree, [ours, main], `Merge main into workspace${resolutions ? " (conflicts resolved)" : ""}`, author);
  co.setMeta(`pushed:${task.workspace}`, commit);
  await w.push(wsRemote, commit);
  co.sql.exec("UPDATE workspaces SET base_commit = ?, base_version = ? WHERE name = ?", main, co.mainVersion, task.workspace);
  co.emit("workspace.synced", { actor: actor.id, change: ch?.id ?? null, task: taskId, data: { commit, resolved: Object.keys(resolutions ?? {}) } });
  if (ch && !["merged", "merging"].includes(co.change(ch.id).status)) {
    co.sql.exec("UPDATE changes SET base_version = ? WHERE id = ?", co.mainVersion, ch.id);
    co.sql.exec("UPDATE tasks SET status = 'in_review' WHERE id = ?", taskId);
    const owner = actor.id === "admin" ? { id: ch.agent_id, name: co.agentName(ch.agent_id)!, role: "builder" as Role } : actor;
    await co.updateChange(owner, ch.id, { summary: ch.summary }, "sync");
  }
  return { status: "synced", head: commit, change: ch ? co.change(ch.id) : null };
}
