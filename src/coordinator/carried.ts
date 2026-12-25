// A change whose work is already on main: closing it, and its task, without a landing of its own.
//
// It happens when the work lands inside another change: a change stacked on
// this one landed first and carried its commits along, or the same edit came
// in some other way. What is left of this change is an empty diff, and before
// this a code task only ended when its change merged, so a person had to
// approve an empty change (or an owner delete the task, history and all).
// Now Mergery notices and closes it, recording which landing carried the work
// (task 156):
//   - after each landing, an open change whose head is now in main's history;
//   - when a change is updated (a push, a sync) and its diff against main is empty;
//   - when its author says so with withdraw_change { done: true }, once main has the work.
// The change is recorded as merged at the commit that carried it, with nothing
// of its own (merged_before = merged_commit, as when the queue lands a change
// main already holds), so everything that asks "did this task land" still
// works. It emits change.carried, not change.merged: nothing landed, so
// nothing is metered, mirrored or learned from it.

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { markMerged, unblockDependents } from "./merge";
import type { GitRepo } from "../gitops";
import { CARRIABLE, type Carrier, carriable, describeCarried, type CarriedHow } from "../carried";

export { CARRIABLE, carriable, describeCarried, type Carrier, type CarriedHow };


/**
 * Close a change as carried: the change merged at the carrying commit with
 * nothing of its own, its task done, intents released, dependents unblocked.
 * Null when the change can't be closed this way (already closed, landing
 * right now, or an attempt in a contest, which a vote decides).
 */
export function closeCarried(co: Coord, id: number, carrier: Carrier, actor: Agent | null = null, reason?: string | null) {
  const ch = co.change(id);
  if (!carriable(ch.status)) return null;
  if (co.openContest(ch.task_id)) return null;
  const title = carrier.change ? ((co.sql.exec("SELECT title FROM changes WHERE id = ?", carrier.change).toArray()[0]?.title as string | undefined) ?? null) : null;
  const version = carrier.change ? ((co.sql.exec("SELECT merged_version FROM changes WHERE id = ?", carrier.change).toArray()[0]?.merged_version as number | undefined) ?? co.mainVersion) : co.mainVersion;
  markMerged(co, ch, carrier.commit, carrier.commit, version, false);
  co.setMeta(`carried:${id}`, JSON.stringify({ change: carrier.change, commit: carrier.commit, how: carrier.how, by: actor?.id ?? null, at: Date.now() }));
  const line = describeCarried({ ...carrier, title }, actor?.name);
  co.emit("change.carried", { actor: actor?.id ?? null, change: id, task: ch.task_id, to: ch.agent_id,
    data: { by: carrier.change, commit: carrier.commit, how: carrier.how, closedBy: actor?.name ?? "Mergery", ...(reason ? { reason } : {}), advice: line } });
  unblockDependents(co, ch.task_id as number);
  return { id, status: "merged", carried: { change: carrier.change, commit: carrier.commit, how: carrier.how }, task: { id: ch.task_id, status: "merged" }, note: line };
}

/** What closeCarried recorded for a change, for the change page and get_change. */
export function carriedOf(co: Coord, id: number): { change: number | null; commit: string; how: CarriedHow; by: string | null; at: number } | null {
  const raw = co.meta(`carried:${id}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * The landing that carried a commit onto main: the first change merged since
 * `sinceVersion` whose landing commit has `head` in its history. Null when no
 * recent landing has it (the same edit came in some other way).
 */
export async function findCarrier(co: Coord, w: GitRepo, head: string, sinceVersion: number, among?: { id: number; commit: string }[]): Promise<{ change: number; commit: string } | null> {
  const rows = among ?? co.sql.exec("SELECT id, merged_commit AS commit FROM changes WHERE status = 'merged' AND merged_version > ? AND merged_commit IS NOT NULL AND merged_commit != merged_before ORDER BY merged_version ASC LIMIT 20", sinceVersion)
    .toArray().map((r) => ({ id: r.id as number, commit: r.commit as string }));
  for (const r of rows) {
    if (await w.isAncestor(head, r.commit).catch(() => false)) return { change: r.id, commit: r.commit };
  }
  return null;
}

/** Most open changes looked at after one landing: the newest, so a long-forgotten backlog can't make a landing slow. */
export const CARRIED_SWEEP = 40;

/**
 * After a landing: close every open change whose head main now has, crediting
 * the landed change that brought it. `w` is the merge's repository, with main
 * at `tip`; a head it never received is simply not on main. Never throws: a
 * landing is done whatever this finds.
 */
export async function closeCarriedAfterLanding(co: Coord, w: GitRepo, tip: string, landed: { id: number; commit: string }[]): Promise<number[]> {
  const closed: number[] = [];
  try {
    const landedIds = new Set(landed.map((l) => l.id));
    const open = co.sql.exec(`SELECT id, head FROM changes WHERE status IN (SELECT value FROM json_each(?)) AND head IS NOT NULL ORDER BY id DESC LIMIT ?`, JSON.stringify(CARRIABLE), CARRIED_SWEEP)
      .toArray().filter((r) => !landedIds.has(r.id as number));
    for (const r of open) {
      const head = r.head as string;
      if (!(await w.isAncestor(head, tip).catch(() => false))) continue;
      const by = await findCarrier(co, w, head, 0, landed.map((l) => ({ id: l.id, commit: l.commit })));
      const done = closeCarried(co, r.id as number, { change: by?.change ?? null, commit: by?.commit ?? tip, how: "landed" });
      if (done) closed.push(r.id as number);
    }
  } catch (e) {
    console.error("carried changes after a landing", e);
  }
  return closed;
}
