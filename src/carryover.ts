// Approvals that survive a rebase.
//
// A change's head moves whenever its author merges main into the workspace,
// most often to clear a conflict or a stale base. Approvals are recorded per
// head, so every such move used to send the change back to review, and a
// person re-read code they had already approved (22 times in project
// mergery between Dec 5 and Dec 23). When the new head brings exactly the
// same added and removed lines as the approved one, the approval still
// describes the code that will land, so it carries over.

import { diff3Merge } from "node-diff3";
import { isBinaryText } from "./gitcore";
import { unifiedDiff } from "./gitops";

/** Both sides of every file a change touches, as analyze() stores them per head. */
export interface DiffSnapshot {
  before: Record<string, string | null>;
  after: Record<string, string | null>;
}

/** The lines a file's diff adds and removes, in order, without context or line numbers. */
function changedLines(path: string, before: string | null, after: string | null): string[] {
  // A binary file's diff is one line that names it, whatever changed: compare the contents themselves.
  if (isBinaryText(before) || isBinaryText(after)) return ["\0binary", before ?? "", after ?? ""];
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

/** Words, runs of spaces and single punctuation marks: the units a word-level merge works in. */
const tokens = (s: string) => s.match(/\s+|\w+|[^\w\s]/g) ?? [];

/**
 * Merge `theirs` (main now) into `ours` (the approved change) from `base`
 * (main when it was approved), the way a careful person resolves a conflict
 * without deciding anything: line by line, and where both sides touched the
 * same lines, word by word. Null when both changed the same words, which
 * takes a judgment.
 */
export function mechanicalMerge(base: string, ours: string, theirs: string): string | null {
  const lines = (s: string) => s.split("\n");
  const out: string[] = [];
  for (const block of diff3Merge(lines(ours), lines(base), lines(theirs))) {
    if ("ok" in block && block.ok) { out.push(...block.ok); continue; }
    const c = (block as { conflict: { a: string[]; o: string[]; b: string[] } }).conflict;
    const words: string[] = [];
    for (const w of diff3Merge(tokens(c.a.join("\n")), tokens(c.o.join("\n")), tokens(c.b.join("\n")))) {
      if (!("ok" in w) || !w.ok) return null;
      words.push(...w.ok);
    }
    out.push(...words.join("").split("\n"));
  }
  return out.join("\n");
}

/**
 * Whether a new snapshot of a change is the approved one with main merged in
 * and nothing else: per file, either the same added and removed lines
 * (sameDiff), or exactly what mechanicalMerge makes of the approved file and
 * main's new version. A conflict fix that takes one side over the other, or
 * adds anything of its own, is new code and needs review.
 */
export function onlyMergedMain(a: DiffSnapshot, b: DiffSnapshot): boolean {
  if (sameDiff(a, b)) return true;
  const paths = (s: DiffSnapshot) => [...new Set([...Object.keys(s.before), ...Object.keys(s.after)])].sort();
  const pa = paths(a), pb = paths(b);
  if (pa.length !== pb.length || pa.some((p, i) => p !== pb[i])) return false;
  const norm = (s: string) => s.replace(/\n$/, "");
  for (const p of pa) {
    const one: DiffSnapshot = { before: { [p]: a.before[p] ?? null }, after: { [p]: a.after[p] ?? null } };
    const two: DiffSnapshot = { before: { [p]: b.before[p] ?? null }, after: { [p]: b.after[p] ?? null } };
    if (sameDiff(one, two)) continue;
    const base = a.before[p] ?? null, ours = a.after[p] ?? null, theirs = b.before[p] ?? null, now = b.after[p] ?? null;
    // Only a file both sides still have can be merged; anything created or deleted differently isn't mechanical.
    if (base === null || ours === null || theirs === null || now === null) return false;
    // Nor a binary one: a line merge of image bytes means nothing.
    if ([base, ours, theirs, now].some(isBinaryText)) return false;
    const merged = mechanicalMerge(norm(base), norm(ours), norm(theirs));
    if (merged === null || merged !== norm(now)) return false;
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
