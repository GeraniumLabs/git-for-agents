import { test } from "node:test";
import assert from "node:assert/strict";
import { HANDOFF_TEXT_MAX, evaluateTeamBudget, parseTeamBudget, validateHandoffEntry } from "../src/teambudgets.ts";

const emptyUsage = {
  checkMinutesToday: 0,
  changesToday: 0,
  recentMergeFailures: 0,
  openQuestions: 0,
};

test("parseTeamBudget accepts valid non-negative integer caps and strips null/undefined", () => {
  assert.deepEqual(parseTeamBudget({}), {});
  assert.deepEqual(
    parseTeamBudget({
      checkMinutesPerDay: 60,
      changesPerDay: 20,
      maxMergeFailures: 3,
      maxOpenQuestions: 0,
    }),
    {
      checkMinutesPerDay: 60,
      changesPerDay: 20,
      maxMergeFailures: 3,
      maxOpenQuestions: 0,
    },
  );
  assert.deepEqual(
    parseTeamBudget({ checkMinutesPerDay: 30, changesPerDay: null, maxMergeFailures: undefined, extra: 99 }),
    { checkMinutesPerDay: 30 },
  );
});

test("parseTeamBudget rejects non-objects and invalid cap values", () => {
  assert.throws(() => parseTeamBudget(null), /object/);
  assert.throws(() => parseTeamBudget([]), /object/);
  assert.throws(() => parseTeamBudget("bad"), /object/);
  assert.throws(() => parseTeamBudget({ checkMinutesPerDay: -1 }), /checkMinutesPerDay/);
  assert.throws(() => parseTeamBudget({ changesPerDay: 1.5 }), /changesPerDay/);
  assert.throws(() => parseTeamBudget({ maxMergeFailures: "3" }), /maxMergeFailures/);
  assert.throws(() => parseTeamBudget({ maxOpenQuestions: Number.NaN }), /maxOpenQuestions/);
  assert.throws(() => parseTeamBudget({ checkMinutesPerDay: Number.POSITIVE_INFINITY }), /checkMinutesPerDay/);
});

test("evaluateTeamBudget returns ok with empty budget or usage under 80%", () => {
  assert.deepEqual(evaluateTeamBudget({}, { checkMinutesToday: 999, changesToday: 999, recentMergeFailures: 999, openQuestions: 999 }), {
    ok: true,
    tripped: false,
    reasons: [],
    warnings: [],
  });

  const res = evaluateTeamBudget(
    { checkMinutesPerDay: 100, changesPerDay: 10, maxMergeFailures: 5, maxOpenQuestions: 10 },
    { checkMinutesToday: 79, changesToday: 7, recentMergeFailures: 0, openQuestions: 5 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.tripped, false);
  assert.deepEqual(res.reasons, []);
  assert.deepEqual(res.warnings, []);
});

test("evaluateTeamBudget warns at >= 80% utilization without tripping", () => {
  const res = evaluateTeamBudget(
    { checkMinutesPerDay: 100, changesPerDay: 10 },
    { ...emptyUsage, checkMinutesToday: 80, changesToday: 9 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.tripped, false);
  assert.deepEqual(res.reasons, []);
  assert.equal(res.warnings.length, 2);
  assert.match(res.warnings[0], /check minutes today at 80%/);
  assert.match(res.warnings[1], /changes today at 90%/);
});

test("evaluateTeamBudget trips at >= 100% and handles multiple caps", () => {
  const res = evaluateTeamBudget(
    { checkMinutesPerDay: 100, changesPerDay: 10, maxMergeFailures: 3, maxOpenQuestions: 5 },
    { checkMinutesToday: 85, changesToday: 10, recentMergeFailures: 4, openQuestions: 2 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.tripped, true);
  assert.equal(res.reasons.length, 2);
  assert.match(res.reasons[0], /changes today reached 10\/10/);
  assert.match(res.reasons[1], /recent merge failures reached 4\/3/);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /check minutes today at 85%/);
});

test("evaluateTeamBudget treats zero cap as allowing 0 and tripping above 0", () => {
  const ok = evaluateTeamBudget({ maxMergeFailures: 0 }, emptyUsage);
  assert.equal(ok.ok, true);
  assert.equal(ok.tripped, false);

  const tripped = evaluateTeamBudget({ maxMergeFailures: 0 }, { ...emptyUsage, recentMergeFailures: 1 });
  assert.equal(tripped.ok, false);
  assert.equal(tripped.tripped, true);
  assert.match(tripped.reasons[0], /exceeded cap \(0\)/);
});

test("validateHandoffEntry accepts valid milestone, handoff, and blocker entries", () => {
  assert.deepEqual(
    validateHandoffEntry({ kind: " Milestone ", text: "  Finished phase 3 schema  ", taskId: 74 }),
    { kind: "milestone", text: "Finished phase 3 schema", taskId: 74 },
  );
  assert.deepEqual(
    validateHandoffEntry({ kind: "handoff", text: "Next: wire UI" }),
    { kind: "handoff", text: "Next: wire UI", taskId: null },
  );
  assert.deepEqual(
    validateHandoffEntry({ kind: "blocker", text: "Waiting on review", taskId: null }),
    { kind: "blocker", text: "Waiting on review", taskId: null },
  );
});

test("validateHandoffEntry rejects invalid kind, text, length, and taskId", () => {
  assert.throws(() => validateHandoffEntry(null), /object/);
  assert.throws(() => validateHandoffEntry([]), /object/);
  assert.throws(() => validateHandoffEntry({ kind: "note", text: "hello" }), /milestone, handoff, or blocker/);
  assert.throws(() => validateHandoffEntry({ kind: "handoff", text: "   " }), /text is required/);
  assert.throws(() => validateHandoffEntry({ kind: "handoff", text: "x".repeat(HANDOFF_TEXT_MAX + 1) }), /at most 2000/);
  assert.throws(() => validateHandoffEntry({ kind: "handoff", text: "ok", taskId: 0 }), /positive integer/);
  assert.throws(() => validateHandoffEntry({ kind: "handoff", text: "ok", taskId: -5 }), /positive integer/);
  assert.throws(() => validateHandoffEntry({ kind: "handoff", text: "ok", taskId: 1.5 }), /positive integer/);
  assert.throws(() => validateHandoffEntry({ kind: "handoff", text: "ok", taskId: "74" }), /positive integer/);
});
