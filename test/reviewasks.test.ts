import { test } from "node:test";
import assert from "node:assert/strict";
import { foldReviewAsks, type ReviewAskRow } from "../src/reviewasks.ts";

const row = (change_id: number, requested_by: string, reviewer = "jon", reason: string | null = null, created_at = 1): ReviewAskRow =>
  ({ change_id, reviewer, requested_by, reason, created_at, title: `Change ${change_id}` });

test("an agent asking a person to review a protected change adds to its approval card, not a second card", () => {
  const items: any[] = [{ kind: "approval", change: 7, title: "Change 7", agent: "ada", files: ["src/auth.ts"], since: 1 }];
  foldReviewAsks(items, [row(7, "ada", "jon", "the lock order")]);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].asks, [{ by: "ada", reviewer: "jon", reason: "the lock order" }]);
});

test("a change the brief flagged, or an attempt in a contest, keeps its one card too", () => {
  const items: any[] = [
    { kind: "brief", change: 3, title: "Change 3", agent: "ada", reasons: [], since: 1 },
    { kind: "contest", contest: 9, title: "Task 9", changes: [{ change: 4, title: "Change 4", agent: "bo", reasons: [] }], since: 1 },
  ];
  foldReviewAsks(items, [row(3, "ada"), row(4, "bo")]);
  assert.equal(items.length, 2);
  assert.equal(items[0].asks.length, 1);
  assert.equal(items[1].changes[0].asks[0].by, "bo");
});

test("two agents asking, or one asking twice or of two people, is one review card", () => {
  const items: any[] = [];
  foldReviewAsks(items, [row(5, "ada", "jon", "first", 1), row(5, "ada", "jon", "again", 2), row(5, "bo", "jon", null, 3), row(5, "ada", "viren", null, 4), row(6, "ada")]);
  assert.deepEqual(items.map((i) => [i.kind, i.change]), [["review", 5], ["review", 6]]);
  assert.deepEqual(items[0].reviewers, ["jon", "viren"]);
  assert.deepEqual(items[0].asks.map((a: any) => `${a.by}>${a.reviewer}`), ["ada>jon", "bo>jon", "ada>viren"]);
  // The first ask still fills the fields older readers use (stand-in feed, emails).
  assert.equal(items[0].reviewer, "jon");
  assert.equal(items[0].reason, "first");
  assert.equal(items[0].since, 1);
});
