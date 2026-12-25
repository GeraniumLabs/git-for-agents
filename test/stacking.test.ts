import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  BASE_LANDED_SQL,
  stackRelativeDiff,
  stackSentence,
  unlandedBases,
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

// Task 154: a stacked change waits in the merge queue until its base lands.
test("the merge queue skips a stacked change whose base hasn't landed", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE changes (id INTEGER PRIMARY KEY, status TEXT, base_change_id INTEGER)");
  const rows: [number, string, number | null][] = [
    [131, "review", null], [133, "review", 131], [135, "review", 133], [136, "queued", 135], // Dec 25: #136 landed first
    [140, "merged", null], [141, "queued", 140], // base landed: free to go
    [150, "queued", null], // not stacked
    [160, "abandoned", null], [161, "queued", 160], // base withdrawn: held
  ];
  for (const r of rows) db.prepare("INSERT INTO changes VALUES (?, ?, ?)").run(...r);
  const due = db.prepare(`SELECT c.id FROM changes c WHERE c.status = 'queued' AND ${BASE_LANDED_SQL} ORDER BY c.id`).all().map((r: any) => r.id);
  assert.deepEqual(due, [141, 150]);
  db.prepare("UPDATE changes SET status = 'merged' WHERE id IN (131, 133, 135)").run();
  const after = db.prepare(`SELECT c.id FROM changes c WHERE c.status = 'queued' AND ${BASE_LANDED_SQL} ORDER BY c.id`).all().map((r: any) => r.id);
  assert.deepEqual(after, [136, 141, 150]);
});

test("unlandedBases walks the stack down to the first landed base, safe from cycles", () => {
  const rows: Record<number, any> = {
    135: { id: 135, title: "blame", status: "review", baseChangeId: 133 },
    133: { id: 133, title: "search", status: "queued", baseChangeId: 131 },
    131: { id: 131, title: "log", status: "merged", baseChangeId: 120 },
    120: { id: 120, title: "old", status: "review", baseChangeId: null },
    7: { id: 7, title: "a", status: "review", baseChangeId: 8 },
    8: { id: 8, title: "b", status: "review", baseChangeId: 7 },
  };
  const look = (id: number) => rows[id];
  assert.deepEqual(unlandedBases(135, look).map((b) => b.id), [135, 133]);
  assert.deepEqual(unlandedBases(131, look), []);
  assert.deepEqual(unlandedBases(null, look), []);
  assert.deepEqual(unlandedBases(7, look).map((b) => b.id), [7, 8]);
  assert.deepEqual(unlandedBases(999, look), []);
});

test("stackSentence names the base, its state, and what to do when it was withdrawn", () => {
  assert.equal(stackSentence([]), null);
  const one = stackSentence([{ id: 135, title: "blame", status: "review" }])!;
  assert.match(one, /Stacked on #135 “blame” \(in review\)/);
  assert.match(one, /lands only after #135 has/);
  const many = stackSentence([{ id: 135, title: "blame", status: "review" }, { id: 133, title: "", status: "abandoned" }])!;
  assert.match(many, /sits on #133 \(withdrawn\)/);
  assert.match(many, /each of those has/);
  assert.match(many, /baseChangeId null/);
});

test("stackRelativeDiff shows only what a stacked change adds on top of its base", () => {
  const d = (path: string, was: string | null, now: string | null) => `${path}: ${was} -> ${now}\n`;
  const base = { before: { "a.ts": "a0", "b.ts": "b0" }, after: { "a.ts": "a1", "b.ts": "b1" } };
  // The child holds the base's work (a1, b1), changes b again and adds c.
  const child = { before: { "a.ts": "a0", "b.ts": "b0", "c.ts": null }, after: { "a.ts": "a1", "b.ts": "b2", "c.ts": "c1" } };
  assert.deepEqual(stackRelativeDiff(child, base, d), { files: ["b.ts", "c.ts"], patch: "b.ts: b1 -> b2\nc.ts: null -> c1\n" });
  // A base file the child's snapshot doesn't cover isn't shown as a revert of the base's work.
  const partial = { before: { "c.ts": null }, after: { "c.ts": "c1" } };
  assert.deepEqual(stackRelativeDiff(partial, base, d).files, ["c.ts"]);
});
