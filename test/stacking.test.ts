import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildTeamBundleSummary,
  filterStackUndeclared,
  orderStackedChanges,
  validateBaseChange,
} from "../src/stacking.ts";

test("filterStackUndeclared excludes parent files, declared intents, and skipped files", () => {
  const files = [
    "src/parent.ts",
    "./src/parent-normalized.ts",
    "src/child.ts",
    "src/extra/helper.ts",
    "package-lock.json",
    "src/undeclared.ts",
  ];
  const declared = ["src/child.ts", "src/extra/"];
  const parentFiles = ["src/parent.ts", "src/parent-normalized.ts"];
  const result = filterStackUndeclared(files, declared, parentFiles, (p) => p === "package-lock.json");
  assert.deepEqual(result, ["src/undeclared.ts"]);
});

test("filterStackUndeclared supports glob intent patterns and empty parent list", () => {
  const files = ["src/a.ts", "test/a.test.ts", "docs/readme.md"];
  const result = filterStackUndeclared(files, ["test/**/*.test.ts"], []);
  assert.deepEqual(result, ["src/a.ts", "docs/readme.md"]);
});

test("validateBaseChange handles null, invalid ids, self, missing, cycles, and valid chains", () => {
  const map = new Map<number, { id: number; baseChangeId?: number | null }>([
    [1, { id: 1, baseChangeId: null }],
    [2, { id: 2, baseChangeId: 1 }],
    [3, { id: 3, baseChangeId: 2 }],
    [10, { id: 10, baseChangeId: 11 }],
    [11, { id: 11, baseChangeId: 10 }],
  ]);
  const lookup = (id: number) => map.get(id) ?? null;

  assert.deepEqual(validateBaseChange(4, null, lookup), { ok: true });
  assert.deepEqual(validateBaseChange(4, undefined, lookup), { ok: true });
  assert.deepEqual(validateBaseChange(null, 3, lookup), { ok: true });
  assert.deepEqual(validateBaseChange(4, 3, lookup), { ok: true });

  const invalid = validateBaseChange(4, 0, lookup);
  assert.equal(invalid.ok, false);
  const nonInt = validateBaseChange(4, 1.5, lookup);
  assert.equal(nonInt.ok, false);

  const self = validateBaseChange(2, 2, lookup);
  assert.equal(self.ok, false);
  assert.match(self.ok ? "" : self.error, /cannot stack on itself/);

  const missing = validateBaseChange(4, 999, lookup);
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.error, /not found/);

  const indirectCycle = validateBaseChange(1, 3, lookup);
  assert.equal(indirectCycle.ok, false);
  assert.match(indirectCycle.ok ? "" : indirectCycle.error, /cycle/i);

  const existingCycle = validateBaseChange(12, 10, lookup);
  assert.equal(existingCycle.ok, false);
  assert.match(existingCycle.ok ? "" : existingCycle.error, /cycle/i);
});

test("orderStackedChanges sorts parents before children with deterministic tie-breaking", () => {
  const linear = [
    { id: 3, baseChangeId: 2 },
    { id: 1, baseChangeId: null },
    { id: 2, baseChangeId: 1 },
  ];
  assert.deepEqual(orderStackedChanges(linear).map((c) => c.id), [1, 2, 3]);

  const diamond = [
    { id: 4, baseChangeId: 3 },
    { id: 3, baseChangeId: 1 },
    { id: 2, baseChangeId: 1 },
    { id: 1, baseChangeId: null },
  ];
  assert.deepEqual(orderStackedChanges(diamond).map((c) => c.id), [1, 2, 3, 4]);

  // Parent outside the bundle does not block ordering.
  const externalParent = [
    { id: 20, baseChangeId: 99 },
    { id: 10, baseChangeId: null },
  ];
  assert.deepEqual(orderStackedChanges(externalParent).map((c) => c.id), [10, 20]);
});

test("orderStackedChanges handles cycles gracefully without losing nodes", () => {
  const cyclic = [
    { id: 5, baseChangeId: 6 },
    { id: 6, baseChangeId: 5 },
    { id: 1, baseChangeId: null },
  ];
  const ordered = orderStackedChanges(cyclic).map((c) => c.id);
  assert.deepEqual(ordered, [1, 5, 6]);
});

test("buildTeamBundleSummary handles empty bundle", () => {
  assert.deepEqual(buildTeamBundleSummary([]), {
    totalChanges: 0,
    uniqueFiles: [],
    uniqueFileCount: 0,
    checksStatus: "none",
    allReady: false,
    blocked: [],
    orderedIds: [],
  });
});

test("buildTeamBundleSummary computes ready bundle in topological order with unique files", () => {
  const summary = buildTeamBundleSummary([
    {
      id: 12,
      status: "review",
      baseChangeId: 11,
      files: [{ path: "src/b.ts" }, { path: "src/shared.ts" }],
      checks: { ok: true },
      approval: { ok: false, humanNeeded: true, openThreads: 0 },
    },
    {
      id: 11,
      status: "review",
      baseChangeId: null,
      files: ["src/a.ts", "./src/shared.ts"],
      checks: { status: "passed" },
      approval: { ok: true, openThreads: 0 },
    },
  ]);

  assert.equal(summary.totalChanges, 2);
  assert.deepEqual(summary.orderedIds, [11, 12]);
  assert.deepEqual(summary.uniqueFiles, ["src/a.ts", "src/b.ts", "src/shared.ts"]);
  assert.equal(summary.uniqueFileCount, 3);
  assert.equal(summary.checksStatus, "passed");
  assert.equal(summary.allReady, true);
  assert.deepEqual(summary.blocked, []);
});

test("buildTeamBundleSummary reports blocked reasons and combined checks status", () => {
  const summary = buildTeamBundleSummary([
    { id: 1, status: "checks_failed", files: ["a.ts"], checks: { ok: false } },
    { id: 2, status: "conflict", files: ["b.ts"], checks: "passed" },
    { id: 3, status: "changes_requested", files: ["c.ts"], checks: null },
    { id: 4, status: "review", files: ["d.ts"], approval: { ok: true, openThreads: 2 } },
    { id: 5, status: "review", files: ["e.ts"], approval: { ok: false, outsideNeeded: true } },
    { id: 6, status: "review", files: ["f.ts"], approval: { ok: false } },
  ]);

  assert.equal(summary.checksStatus, "failed");
  assert.equal(summary.allReady, false);
  assert.deepEqual(summary.blocked, [
    { id: 1, reason: "checks failed" },
    { id: 2, reason: "has merge conflicts" },
    { id: 3, reason: "changes requested" },
    { id: 4, reason: "open review threads" },
    { id: 5, reason: "waiting for outside approval" },
    { id: 6, reason: "waiting for required approvals" },
  ]);

  const mixedChecks = buildTeamBundleSummary([
    { id: 1, status: "queued", files: ["a.ts"], checks: "passed" },
    { id: 2, status: "queued", files: ["b.ts"], checks: null },
  ]);
  assert.equal(mixedChecks.checksStatus, "pending");
  assert.equal(mixedChecks.allReady, true);
});
