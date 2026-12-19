import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CONCURRENT_CAP,
  computeStaffingDelta,
  normalizeTags,
  parseStaffingPlan,
} from "../src/staffing.ts";

test("normalizeTags lowercases, sanitizes, deduplicates, and splits strings", () => {
  assert.deepEqual(
    normalizeTags(["Rust", " Front End ", "security_review", "RUST", "a!!b", "", "  ---  "]),
    ["rust", "front-end", "security-review", "ab"],
  );
  assert.deepEqual(normalizeTags("rust, frontend, security-review, rust"), [
    "rust",
    "frontend",
    "security-review",
  ]);
  assert.deepEqual(normalizeTags(null), []);
  assert.deepEqual(normalizeTags(undefined), []);
});

test("parseStaffingPlan validates a valid plan with slots and webhookUrl", () => {
  const plan = parseStaffingPlan({
    maxConcurrent: 4,
    webhookUrl: "https://runner.example.com/hooks/spawn",
    slots: [
      { id: "be", role: "member", tags: ["Rust", "SQL_opt"], difficulty: "hard", count: 2 },
      { role: "checker", tags: ["Security Review"], count: 1 },
    ],
  });
  assert.equal(plan.maxConcurrent, 4);
  assert.equal(plan.webhookUrl, "https://runner.example.com/hooks/spawn");
  assert.deepEqual(plan.slots, [
    { id: "be", role: "member", tags: ["rust", "sql-opt"], difficulty: "hard", count: 2 },
    { role: "checker", tags: ["security-review"], count: 1 },
  ]);
});

test("parseStaffingPlan rejects invalid webhook schemes and caps maxConcurrent", () => {
  assert.throws(
    () => parseStaffingPlan({ maxConcurrent: 2, webhookUrl: "javascript:alert(1)", slots: [] }),
    /http/,
  );
  assert.throws(
    () => parseStaffingPlan({ maxConcurrent: 2, webhookUrl: "file:///etc/passwd", slots: [] }),
    /http/,
  );
  assert.throws(
    () => parseStaffingPlan({ maxConcurrent: 2, webhookUrl: "ftp://example.com/hook", slots: [] }),
    /http/,
  );
  assert.throws(
    () => parseStaffingPlan({ maxConcurrent: 0, slots: [] }),
    /positive integer/,
  );
  assert.throws(
    () => parseStaffingPlan({ maxConcurrent: MAX_CONCURRENT_CAP + 1, slots: [] }),
    /50/,
  );
  assert.throws(
    () => parseStaffingPlan({ maxConcurrent: 2, slots: [{ role: "lead", count: 1 }] }),
    /member/,
  );
  assert.throws(
    () => parseStaffingPlan({ maxConcurrent: 2, slots: [{ role: "member", difficulty: "extreme", count: 1 }] }),
    /difficulty/,
  );
});

test("computeStaffingDelta identifies slots that need spawning", () => {
  const plan = parseStaffingPlan({
    maxConcurrent: 4,
    slots: [
      { id: "rust-workers", role: "member", tags: ["rust"], count: 2 },
      { role: "checker", tags: ["security-review"], count: 1 },
    ],
  });
  const delta = computeStaffingDelta(
    plan,
    [
      { agent: "lead-1", role: "lead", tags: [], active: true },
      { agent: "worker-1", role: "member", tags: ["rust", "backend"], active: true },
    ],
    ["medium"],
  );
  assert.equal(delta.desired, 3);
  assert.equal(delta.active, 1);
  assert.equal(delta.needsAgent, true);
  assert.equal(delta.idle, false);
  assert.deepEqual(delta.idleAgents, []);
  assert.deepEqual(delta.toSpawn, [
    { id: "rust-workers", role: "member", tags: ["rust"], count: 1 },
    { role: "checker", tags: ["security-review"], count: 1 },
  ]);
});

test("computeStaffingDelta reports satisfied staffing cleanly", () => {
  const plan = parseStaffingPlan({
    maxConcurrent: 3,
    slots: [{ role: "member", tags: ["frontend"], count: 2 }],
  });
  const delta = computeStaffingDelta(
    plan,
    [
      { agent: "fe-1", role: "member", tags: ["frontend"], active: true },
      { agent: "fe-2", role: "member", tags: ["frontend", "a11y"], active: true },
    ],
    ["easy"],
  );
  assert.equal(delta.desired, 2);
  assert.equal(delta.active, 2);
  assert.equal(delta.needsAgent, false);
  assert.equal(delta.idle, false);
  assert.deepEqual(delta.toSpawn, []);
  assert.deepEqual(delta.idleAgents, []);
});

test("computeStaffingDelta reports idle agents for scale-down when no open tasks remain", () => {
  const plan = parseStaffingPlan({
    maxConcurrent: 3,
    slots: [{ role: "member", tags: ["rust"], count: 2 }],
  });
  const delta = computeStaffingDelta(
    plan,
    [
      { agent: "lead-1", role: "lead", tags: [], active: true },
      { agent: "w-1", role: "member", tags: ["rust"], active: true },
      { agent: "w-2", role: "member", tags: ["rust"], active: true },
    ],
    [],
  );
  assert.equal(delta.desired, 2);
  assert.equal(delta.active, 2);
  assert.equal(delta.needsAgent, false);
  assert.equal(delta.idle, true);
  assert.deepEqual(delta.toSpawn, []);
  assert.deepEqual(delta.idleAgents, ["w-1", "w-2"]);
});

test("computeStaffingDelta matches capability tags and flags unmatched workers as idle", () => {
  const plan = parseStaffingPlan({
    maxConcurrent: 4,
    slots: [
      { id: "sec", role: "member", tags: ["security-review", "rust"], count: 1 },
    ],
  });
  const delta = computeStaffingDelta(
    plan,
    [
      { agent: "fe-only", role: "member", tags: ["frontend"], active: true },
      { agent: "rust-only", role: "member", tags: ["rust"], active: true },
    ],
    ["hard"],
  );
  assert.equal(delta.needsAgent, true);
  assert.equal(delta.idle, true);
  assert.deepEqual(delta.toSpawn, [
    { id: "sec", role: "member", tags: ["security-review", "rust"], count: 1 },
  ]);
  assert.deepEqual(delta.idleAgents, ["fe-only", "rust-only"]);
});
