import { test } from "node:test";
import assert from "node:assert/strict";
import { EMPTY_DELIVERABLES, EMPTY_RECORD, MAX_WEIGHT, MIN_WEIGHT, deliverableRates, describeDeliverables, tally, trust } from "../src/reputation.ts";

test("a newcomer's approval counts for exactly one", () => {
  const t = trust(EMPTY_RECORD);
  assert.equal(t.weight, 1);
  assert.equal(t.score, 0.5);
  assert.equal(t.summary, "no track record yet");
});

test("judgment that held up earns weight, judgment that didn't loses it", () => {
  const good = trust({ ...EMPTY_RECORD, approvalsLanded: 6, objectionsUpheld: 2, votesWon: 2 });
  const bad = trust({ ...EMPTY_RECORD, approvalsMissed: 3, votesLost: 2 });
  assert.ok(good.weight > 1.3, `good weight ${good.weight}`);
  assert.ok(bad.weight < 0.7, `bad weight ${bad.weight}`);
});

test("one lucky outcome doesn't make an oracle", () => {
  assert.ok(trust({ ...EMPTY_RECORD, approvalsLanded: 1 }).weight < 1.15);
});

test("being sent back is normal and costs little", () => {
  const t = trust({ ...EMPTY_RECORD, landed: 4, sentBack: 4 });
  assert.ok(t.weight > 1, `weight ${t.weight}`);
});

test("weights stay within bounds", () => {
  assert.ok(trust({ ...EMPTY_RECORD, approvalsLanded: 10_000 }).weight <= MAX_WEIGHT);
  assert.ok(trust({ ...EMPTY_RECORD, approvalsMissed: 10_000 }).weight >= MIN_WEIGHT);
});

test("tally ranks candidates by weight, then by number of votes", () => {
  const t = tally([
    { candidate: "a", weight: 0.9 },
    { candidate: "b", weight: 1.2 },
    { candidate: "a", weight: 0.3 },
    { candidate: "c", weight: 1.2 },
  ]);
  assert.deepEqual(t.map((x) => x.candidate), ["a", "b", "c"]);
  assert.equal(t[0].weight, 1.2);
  assert.equal(t[0].votes, 2);
});

test("deliverables are counted apart from code, with their own rates", () => {
  assert.equal(describeDeliverables(EMPTY_DELIVERABLES), null);
  assert.deepEqual(deliverableRates(EMPTY_DELIVERABLES), { firstPassRate: null, roundsPerApproved: null });
  const r = { tasks: 4, approved: 3, firstPass: 2, revisionRounds: 2, awaiting: 1 };
  assert.equal(describeDeliverables(r), "3 of 4 deliverables approved, 2 first time, 2 revision rounds, 1 waiting on a person");
  assert.deepEqual(deliverableRates(r), { firstPassRate: 67, roundsPerApproved: 0.67 });
  assert.equal(describeDeliverables({ ...EMPTY_DELIVERABLES, tasks: 1 }), "0 of 1 deliverable approved");
});
