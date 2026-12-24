// Approvals that survive a rebase.
//
// A change's head moves whenever its author merges main into the workspace,
// most often to clear a conflict or a stale base. Approvals are recorded per
// head, so every such move used to send the change back to review, and a
// person re-read code they had already approved (22 times in project
// mergery between Dec 5 and Dec 23). When the new head brings exactly the
// same added and removed lines as the approved one, the approval still
// describes the code that will land, so it carries over.

import { unifiedDiff } from "./gitops";

/** Both sides of every file a change touches, as analyze() stores them per head. */
export interface DiffSnapshot {
  before: Record<string, string | null>;
  after: Record<string, string | null>;
}

/** The lines a file's diff adds and removes, in order, without context or line numbers. */
function changedLines(path: string, before: string | null, after: string | null): string[] {
  return unifiedDiff(path, before, after)
    .split("\n")
    .filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++ ") && !l.startsWith("--- "));
}

/**
 * Whether two snapshots of one change bring the same code: the same files,
 * each adding and removing the same lines in the same order. Context lines
 * and line numbers are ignored, since they move whenever main does. A file
 * created, deleted or changed differently makes them differ.
 */
export function sameDiff(a: DiffSnapshot, b: DiffSnapshot): boolean {
  const paths = (s: DiffSnapshot) => [...new Set([...Object.keys(s.before), ...Object.keys(s.after)])].sort();
  const pa = paths(a), pb = paths(b);
  if (pa.length !== pb.length || pa.some((p, i) => p !== pb[i])) return false;
  for (const p of pa) {
    const ba = a.before[p] ?? null, aa = a.after[p] ?? null, bb = b.before[p] ?? null, ab = b.after[p] ?? null;
    // Created or deleted on one side only.
    if ((ba === null) !== (bb === null) || (aa === null) !== (ab === null)) return false;
    const x = changedLines(p, ba, aa), y = changedLines(p, bb, ab);
    if (x.length !== y.length || x.some((l, i) => l !== y[i])) return false;
  }
  return true;
}

/**
 * Which approvals at the old head carry over: each reviewer whose last
 * verdict there was approve. Nothing carries while anyone's last verdict
 * there asks for changes, since a rebase doesn't answer an objection.
 * Contest votes are not approvals and never carry.
 */
export function carriedApprovers(reviews: { reviewer: string; verdict: string; vote?: number | null; mode?: string | null }[]): { reviewer: string; mode: string | null }[] {
  const last = new Map<string, { verdict: string; mode: string | null }>();
  for (const r of reviews) {
    if (r.vote) continue;
    if (r.verdict !== "approve" && r.verdict !== "request_changes") continue;
    last.set(r.reviewer, { verdict: r.verdict, mode: r.mode ?? null });
  }
  if ([...last.values()].some((v) => v.verdict === "request_changes")) return [];
  return [...last].filter(([, v]) => v.verdict === "approve").map(([reviewer, v]) => ({ reviewer, mode: v.mode }));
}
