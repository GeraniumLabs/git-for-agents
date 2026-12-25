// Stacked changes and team review bundle helpers.
//
// Pure functions with zero cloudflare:workers imports so stacking logic,
// topological ordering, cycle detection, and bundle summaries can be unit tested
// directly in Node.

import { matches, normalizePattern } from "./paths";

export interface StackableChange {
  id: number;
  baseChangeId?: number | null;
}

export interface StackLookupRecord {
  id: number;
  baseChangeId?: number | null;
}

export type BaseChangeValidation =
  | { ok: true }
  | { ok: false; error: string };

export interface BundleChange extends StackableChange {
  status: string;
  head?: string | null;
  files: (string | { path: string })[];
  checks?: { status?: string | null; ok?: boolean | null } | string | null;
  approval?: {
    ok: boolean;
    humanNeeded?: boolean;
    outsideNeeded?: boolean;
    openThreads?: number;
  } | null;
}

export interface TeamBundleSummary {
  totalChanges: number;
  uniqueFiles: string[];
  uniqueFileCount: number;
  checksStatus: "passed" | "failed" | "pending" | "none";
  allReady: boolean;
  blocked: { id: number; reason: string }[];
  orderedIds: number[];
}

/**
 * Filter changed files down to undeclared files for a stacked change:
 * excludes files belonging to the parent change (baseChangeId), files covered
 * by declared intent patterns, and any files matched by the optional skip
 * predicate (e.g., housekeeping lockfiles).
 */
export function filterStackUndeclared(
  files: string[],
  declaredPaths: string[],
  parentFiles: string[],
  skip?: (path: string) => boolean,
): string[] {
  const parentSet = new Set(parentFiles.map(normalizePattern));
  return files.filter((file) => {
    const normalized = normalizePattern(file);
    if (skip?.(file)) return false;
    if (parentSet.has(normalized)) return false;
    return !declaredPaths.some((pattern) => matches(pattern, file));
  });
}

/**
 * Validate a change's baseChangeId link: prevents non-positive IDs,
 * self-stacking, missing parent changes, and cycles in the stack graph.
 */
export function validateBaseChange(
  changeId: number | null,
  baseChangeId: number | null | undefined,
  lookup: (id: number) => StackLookupRecord | null | undefined,
): BaseChangeValidation {
  if (baseChangeId == null) return { ok: true };
  if (!Number.isInteger(baseChangeId) || baseChangeId <= 0) {
    return { ok: false, error: `invalid baseChangeId: ${baseChangeId}` };
  }
  if (changeId != null && baseChangeId === changeId) {
    return { ok: false, error: `change ${changeId} cannot stack on itself` };
  }
  const parent = lookup(baseChangeId);
  if (!parent) {
    return { ok: false, error: `base change ${baseChangeId} not found` };
  }

  const visited = new Set<number>();
  if (changeId != null) visited.add(changeId);

  let current: number | null = baseChangeId;
  while (current != null) {
    if (visited.has(current)) {
      return { ok: false, error: `cycle detected in stacked changes at change ${current}` };
    }
    visited.add(current);
    const rec = lookup(current);
    current = rec?.baseChangeId ?? null;
  }
  return { ok: true };
}

/**
 * Topologically order stacked changes so parent changes appear before their
 * children. Ties are broken by ascending change ID. If the graph contains a
 * cycle, remaining cyclic nodes are appended in ascending ID order.
 */
export function orderStackedChanges<T extends StackableChange>(changes: T[]): T[] {
  const byId = new Map<number, T>();
  for (const ch of changes) byId.set(ch.id, ch);

  const inDegree = new Map<number, number>();
  const children = new Map<number, number[]>();
  for (const ch of changes) {
    inDegree.set(ch.id, 0);
    children.set(ch.id, []);
  }

  for (const ch of changes) {
    const base = ch.baseChangeId;
    if (base != null && base !== ch.id && byId.has(base)) {
      inDegree.set(ch.id, (inDegree.get(ch.id) ?? 0) + 1);
      children.get(base)!.push(ch.id);
    }
  }

  const ready: number[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) ready.push(id);
  }
  ready.sort((a, b) => a - b);

  const ordered: T[] = [];
  const seen = new Set<number>();
  while (ready.length > 0) {
    const id = ready.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(byId.get(id)!);
    for (const childId of children.get(id) ?? []) {
      const next = (inDegree.get(childId) ?? 0) - 1;
      inDegree.set(childId, next);
      if (next === 0) {
        ready.push(childId);
        ready.sort((a, b) => a - b);
      }
    }
  }

  // Gracefully append any changes caught in a cycle, deterministic by ID.
  if (ordered.length < changes.length) {
    const remaining = changes
      .filter((ch) => !seen.has(ch.id))
      .sort((a, b) => a.id - b.id);
    ordered.push(...remaining);
  }

  return ordered;
}

function classifyChecks(checks: BundleChange["checks"]): "passed" | "failed" | "pending" | "none" {
  if (!checks) return "none";
  if (typeof checks === "string") {
    const s = checks.toLowerCase();
    if (s === "failed" || s === "fail" || s === "error") return "failed";
    if (s === "passed" || s === "pass" || s === "ok" || s === "success") return "passed";
    if (s === "pending" || s === "running" || s === "queued") return "pending";
    return "none";
  }
  if (checks.ok === false) return "failed";
  const s = (checks.status ?? "").toLowerCase();
  if (s === "failed" || s === "fail" || s === "error") return "failed";
  if (s === "pending" || s === "running" || s === "queued") return "pending";
  if (checks.ok === true || s === "passed" || s === "pass" || s === "ok" || s === "success") return "passed";
  return "none";
}

function blockReason(ch: BundleChange): string | null {
  if (ch.status === "checks_failed") return "checks failed";
  if (ch.status === "conflict") return "has merge conflicts";
  if (ch.status === "changes_requested") return "changes requested";
  const chk = classifyChecks(ch.checks);
  if (chk === "failed") return "checks failed";
  if (ch.approval?.openThreads && ch.approval.openThreads > 0) return "open review threads";
  if (ch.status === "review" && ch.approval && !ch.approval.ok) {
    if (ch.approval.outsideNeeded) return "waiting for outside approval";
    if (!ch.approval.humanNeeded) return "waiting for required approvals";
  }
  if (!["review", "queued", "merging"].includes(ch.status)) return `status is ${ch.status}`;
  return null;
}

/**
 * Summarize a team's open changes as a review bundle: topological order,
 * unique file set, combined checks status, blocked changes, and readiness.
 */
export function buildTeamBundleSummary(changes: BundleChange[]): TeamBundleSummary {
  const ordered = orderStackedChanges(changes);
  const fileSet = new Set<string>();
  let passedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  let noneCount = 0;
  const blocked: { id: number; reason: string }[] = [];

  for (const ch of ordered) {
    for (const f of ch.files) {
      fileSet.add(normalizePattern(typeof f === "string" ? f : f.path));
    }
    const chk = classifyChecks(ch.checks);
    if (chk === "failed") failedCount++;
    else if (chk === "pending") pendingCount++;
    else if (chk === "passed") passedCount++;
    else noneCount++;

    const reason = blockReason(ch);
    if (reason) blocked.push({ id: ch.id, reason });
  }

  let checksStatus: TeamBundleSummary["checksStatus"];
  if (failedCount > 0) checksStatus = "failed";
  else if (pendingCount > 0) checksStatus = "pending";
  else if (changes.length > 0 && passedCount === changes.length) checksStatus = "passed";
  else if (passedCount > 0 && noneCount > 0) checksStatus = "pending";
  else checksStatus = "none";

  const uniqueFiles = [...fileSet].sort();
  return {
    totalChanges: changes.length,
    uniqueFiles,
    uniqueFileCount: uniqueFiles.length,
    checksStatus,
    allReady: changes.length > 0 && blocked.length === 0,
    blocked,
    orderedIds: ordered.map((c) => c.id),
  };
}

// ── Stacked changes in the merge queue ──
// A stacked change's workspace holds its base's commits too, so landing it
// lands the base's work. Dec 25 2026: #136 (stacked on #135 ← #133, #131)
// was approved and merged while its bases were still in review, and brought
// all three into main unapproved. So a stacked change waits in the queue
// until its base has landed, and the base needs its own approval.

/**
 * SQL for the merge queue's WHERE clause, with `c` the change row: true when
 * the change isn't stacked, or its base has landed. Used both to pick the
 * next batch and to arm the retry alarm, so a held change neither lands nor
 * keeps bringing the alarm back.
 */
export const BASE_LANDED_SQL = "(c.base_change_id IS NULL OR EXISTS (SELECT 1 FROM changes b WHERE b.id = c.base_change_id AND b.status = 'merged'))";

export interface StackBase { id: number; title: string; status: string }

/** The bases under a change, nearest first, until one has landed (or a cycle or a gap ends the walk). */
export function unlandedBases(baseChangeId: number | null | undefined, lookup: (id: number) => (StackBase & { baseChangeId?: number | null }) | null | undefined): StackBase[] {
  const out: StackBase[] = [];
  const seen = new Set<number>();
  let cur = baseChangeId ?? null;
  while (cur != null && !seen.has(cur)) {
    seen.add(cur);
    const b = lookup(cur);
    if (!b || b.status === "merged") break;
    out.push({ id: b.id, title: b.title, status: b.status });
    cur = b.baseChangeId ?? null;
  }
  return out;
}

const STATUS_WORDS: Record<string, string> = {
  review: "in review", queued: "approved and queued", merging: "merging", conflict: "in conflict",
  changes_requested: "sent back for changes", checks_failed: "failing checks", abandoned: "withdrawn", closed: "closed",
};

/**
 * One sentence for a person deciding on a stacked change: what it sits on,
 * that it lands only after that, and what to do when the base won't land.
 * Null when nothing under it is still to land.
 */
export function stackSentence(bases: StackBase[]): string | null {
  if (!bases.length) return null;
  const [first, ...rest] = bases;
  const word = (s: string) => STATUS_WORDS[s] ?? s;
  const under = rest.length ? `, which sits on ${rest.map((b) => `#${b.id} (${word(b.status)})`).join(", ")}` : "";
  const dead = bases.some((b) => b.status === "abandoned" || b.status === "closed");
  return `Stacked on #${first.id} ${first.title ? `“${first.title}” ` : ""}(${word(first.status)})${under}. Its workspace holds #${first.id}'s commits too, so judge only its own part; it lands only after ${bases.length > 1 ? "each of those has" : `#${first.id} has`}, each with its own approval.`
    + (dead ? " A base was withdrawn or closed, so this one can't land as it is: unlink it (update_change with baseChangeId null) so its whole diff is reviewed, or rebase it onto main." : "");
}

/** Both sides of every file a change touches against main, at one head (Snapshot in src/coordinator.ts). */
export interface StackSnapshot {
  before: Record<string, string | null>;
  after: Record<string, string | null>;
}

/**
 * A stacked change's own diff: from its base's head to its own, instead of
 * from main. Each change's snapshot covers the files it touches against main,
 * so a file the base doesn't touch reads as main has it. Mergery's review
 * agent reads this, so it stops calling the base's work out of scope.
 */
export function stackRelativeDiff(child: StackSnapshot, base: StackSnapshot, diff: (path: string, was: string | null, now: string | null) => string): { files: string[]; patch: string } {
  const main = (path: string) => path in child.before ? child.before[path] : (base.before[path] ?? null);
  let patch = "";
  const files: string[] = [];
  // Only the files the child's snapshot covers. A file the base changed and the child's doesn't cover is one the
  // child reads as main has it: either it never had the base's newer commits or it put the file back. Neither is
  // the child's own work to judge, and showing it as a revert of the base misleads the reviewer.
  for (const path of Object.keys(child.after).sort()) {
    const was = path in base.after ? base.after[path] : main(path);
    const now = child.after[path];
    if (was === now) continue;
    const d = diff(path, was, now);
    if (d) { patch += d; files.push(path); }
  }
  return { files, patch };
}
