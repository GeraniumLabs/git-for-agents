// The merge queue's Workflows, on the coordinator's side. The SQL queue still
// picks what merges next and in what order (alarm() in the class); with the
// MERGE_FLOW binding each batch then runs as one MergeFlow Workflow
// (../mergeflow.ts), whose steps call back into the object for the steps in
// ./merge.ts: fold, checks, land, after. A step that is cut off (the object
// reset, ran out of memory, or was redeployed) is run again by the Workflow
// from the step's start, with the step before it's result, instead of the
// whole merge waiting for reconcileMerging to guess from main five minutes
// later. One merge runs at a time per project: `merge_flow` in meta says which.

import type { Coord } from "./context";
import { type Landed, type Staged, afterMerge, afterMerged, checkMerge, foldMerge, landMerge, reconcileMerging, startMerge } from "./merge";
import { mainRemote, openMain } from "./git";
import { randomId } from "./shared";
import type { FileChange } from "../gitops";

/** The merge running as a Workflow, if one is: its instance, its changes, and when it started. */
export type FlowState = { run: string; ids: number[]; since: number; branches?: string[] };

/** What MergeFlow is started with. The object is found again by project name, in its jurisdiction. */
export type MergeFlowParams = { project: string; jurisdiction: string | null; run: string; ids: number[] };

/** How long checks may run in a Workflow's checks step: no alarm's 15-minute limit applies there, only the step's timeout (../mergeflow.ts). */
export const FLOW_CHECKS_MS = 25 * 60_000;

/** How often the alarm looks in on a running merge Workflow, in case it ended without saying so. */
export const FLOW_WATCH_MS = 5 * 60_000;

/** A Workflow merge older than this is given up on whatever its status says, and its changes reconciled with main. */
export const FLOW_MAX_MS = 3 * 60 * 60_000;

export function flowState(co: Coord): FlowState | null {
  return JSON.parse(co.meta("merge_flow") ?? "null");
}

/** The changes a running merge Workflow holds: reconcileMerging and "stuck" leave these to it. */
export function flowIds(co: Coord): Set<number> {
  return new Set(flowState(co)?.ids ?? []);
}

/** Whether merges here run as Workflows: the binding is there. Without it the alarm merges inline (mergeBatch). */
export function flowsOn(co: Coord): boolean {
  return !!co.env.MERGE_FLOW;
}

/**
 * Start a batch's merge as a Workflow. False when it couldn't be started: the
 * changes are back as they were, and the caller merges inline instead.
 */
export async function startFlow(co: Coord, ids: number[]): Promise<boolean> {
  const binding = co.env.MERGE_FLOW;
  if (!binding) return false;
  // Instance ids are up to 100 characters of letters, digits, - and _.
  const run = `${co.project.slice(0, 40)}-${Date.now().toString(36)}-${randomId(4)}`.replace(/[^a-zA-Z0-9_-]/g, "-");
  co.setMeta("merge_flow", JSON.stringify({ run, ids, since: Date.now() } satisfies FlowState));
  await startMerge(co, ids);
  try {
    await binding.create({ id: run, params: { project: co.project, jurisdiction: co.jurisdiction, run, ids } satisfies MergeFlowParams });
    return true;
  } catch (e) {
    console.error("merge workflow: couldn't start; merging inline", e);
    co.setMeta("merge_flow", null);
    for (const id of ids) co.sql.exec("UPDATE changes SET status = 'queued' WHERE id = ? AND status = 'merging'", id);
    return false;
  }
}

/** A step for this project's current Workflow merge, or a stray one (an old instance, run again): refuse the stray. */
function current(co: Coord, run: string): FlowState | null {
  const f = flowState(co);
  return f && f.run === run ? f : null;
}

/** Remember each branch a step staged the tip on, for the last step to drop. */
function noteBranch(co: Coord, run: string, staged: Staged | null) {
  const f = current(co, run);
  const branch = staged?.branch;
  if (f && branch && !f.branches?.includes(branch)) co.setMeta("merge_flow", JSON.stringify({ ...f, branches: [...(f.branches ?? []), branch] }));
}

export async function flowFold(co: Coord, run: string, ids: number[]): Promise<Staged | null> {
  if (!current(co, run)) return null;
  const staged = await foldMerge(co, run, ids);
  noteBranch(co, run, staged);
  return staged;
}

export async function flowChecks(co: Coord, staged: Staged): Promise<Staged | null> {
  if (!current(co, staged.run)) return null;
  const checked = await checkMerge(co, staged, undefined, Date.now() + FLOW_CHECKS_MS);
  noteBranch(co, staged.run, checked);
  return checked;
}

export async function flowLand(co: Coord, staged: Staged): Promise<Landed[] | null> {
  if (!current(co, staged.run)) return null;
  return landMerge(co, staged);
}

export async function flowAfter(co: Coord, run: string, landed: Landed[]): Promise<void> {
  if (!current(co, run)) return;
  await afterMerge(co, landed, run);
}

/**
 * The Workflow's last step, whether the merge landed or not: the lock goes,
 * and the alarm comes straight back for the next batch and the mirror.
 * With `failed`, a step gave up after its retries: whatever is still merging
 * is settled from main the way a cut-off merge is (reconcileMerging), landed
 * if main has it and back in the queue if not.
 */
export async function endFlow(co: Coord, run: string, failed?: string): Promise<void> {
  const f = current(co, run);
  if (!f) return;
  const afterDone = co.meta(`merge_after:${run}`);
  co.setMeta("merge_flow", null);
  co.setMeta(`merge_after:${run}`, null);
  // The merge's objects stay out of the next one's seed (see alarm()).
  co.mainSeed = null;
  if (f.branches?.length) co.waitUntil(dropBranches(co, f.branches));
  if (failed) {
    console.error(`merge workflow ${run} failed: ${failed}`);
    // Landed, but what follows a landing (events, unblocked tasks, memory) never finished: run it here, once.
    const done = new Set<number>(JSON.parse(afterDone ?? "[]"));
    const unfinished = f.ids.filter((id) => !done.has(id) && co.change(id).status === "merged" && co.change(id).merged_commit);
    for (const id of unfinished) {
      const ch = co.change(id);
      const files = (ch.files ?? []) as FileChange[];
      await afterMerged(co, ch, ch.merged_commit, ch.merged_version, files, { recovered: true }).catch((e) => console.error(`after the merge of #${id}`, e));
    }
    const merging = f.ids.filter((id) => co.change(id).status === "merging");
    if (merging.length) await reconcileMerging(co, merging).catch((e) => console.error("reconcile", e));
  }
  await co.setAlarm(Date.now());
}

async function dropBranches(co: Coord, branches: string[]) {
  try {
    const mainW = await mainRemote(co, "write");
    const w = await openMain(co, "read", mainW);
    // One land already dropped (or a cut-off never pushed) is fine: deleting what isn't there is refused, and ignored.
    for (const branch of branches) await w.deleteBranch(mainW, branch).catch((e) => console.error("merge branch", branch, String(e?.message ?? e)));
  } catch (e) {
    console.error("merge branches", branches, e);
  }
}

/**
 * From the alarm: is the Workflow merge still going? When its instance has
 * ended (or can't be found, or ran past FLOW_MAX_MS) without its last step
 * reaching us, end it here as failed, which settles its changes from main.
 */
export async function watchFlow(co: Coord): Promise<boolean> {
  const f = flowState(co);
  if (!f) return false;
  let status = "unknown";
  try {
    const instance = await co.env.MERGE_FLOW!.get(f.run);
    status = (await instance.status()).status;
  } catch (e) {
    console.error("merge workflow status", f.run, e);
  }
  const running = ["queued", "running", "paused", "waiting", "waitingForPause"].includes(status);
  if (running && Date.now() - f.since < FLOW_MAX_MS) {
    await co.armAlarm(Date.now() + FLOW_WATCH_MS);
    return true;
  }
  // "unknown" right after start is a create still settling: give it the watch interval before giving up.
  if (status === "unknown" && Date.now() - f.since < FLOW_WATCH_MS) {
    await co.armAlarm(f.since + FLOW_WATCH_MS);
    return true;
  }
  await endFlow(co, f.run, `its Workflow is ${status} without having finished the merge`);
  return false;
}
