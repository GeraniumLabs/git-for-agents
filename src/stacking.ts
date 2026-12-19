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
