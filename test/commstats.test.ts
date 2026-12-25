// scripts/comm-stats.mjs: the numbers we watch to see whether agents talk more
// usefully after a change to how they're told to coordinate.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore: a plain .mjs script
import { commStats } from "../scripts/comm-stats.mjs";

test("forecast precision, asks answered and how fast, messages answered", () => {
  let seq = 0;
  const ev = (ts: number, type: string, actor: string | null, rest: any = {}) => ({ seq: ++seq, ts, type, actor, task_id: null, change_id: null, to_agent: null, data: {}, ...rest });
  const events = [
    ev(10, "change.submitted", "bo-1", { task_id: 2, change_id: 20 }),
    ev(11, "collision.forecast", "ada-1", { task_id: 1, to_agent: "bo-1", data: { mine: { task: 1 }, theirs: { task: 2 } } }),
    ev(12, "collision.forecast", "cy-1", { task_id: 3, to_agent: "bo-1", data: { mine: { task: 3 }, theirs: { task: 2 } } }),
    ev(13, "change.conflict", null, { task_id: 1, change_id: 10, data: { conflicts: [{ path: "a", causedBy: ["#20 Faster reads (bo)"] }] } }),
    ev(100, "consult.requested", "ada-1", { to_agent: "bo-1", data: { thread: 5 } }),
    ev(100 + 120_000, "thread.reply", "bo-1", { data: { thread: 5 } }),
    ev(200, "consult.requested", "ada-1", { to_agent: "cy-1", data: { thread: 6 } }),
    ev(300, "proposal.made", "ada-1", { to_agent: "bo-1", data: { thread: 7 } }),
    ev(360_300, "proposal.accepted", "bo-1", { data: { thread: 7 } }),
    ev(400, "message", "ada-1a2b", { to_agent: "bo", data: { body: "you land first" } }),
    ev(500, "message", "bo-3c4d", { to_agent: "ada", data: { body: "ok" } }),
  ];
  const s = commStats(events, 0);
  assert.deepEqual(s.forecasts, { sent: 2, taskPairs: 2, pairsThatConflicted: 1, precision: 0.5 });
  assert.deepEqual(s.asks.consults, { sent: 2, answered: 1, unanswered: 1, medianAnswer: 120_000 });
  assert.equal(s.asks.proposals.answered, 1);
  assert.equal(s.messages.sent, 2);
  assert.equal(s.messages.repliedWithinADay, 1);
});
