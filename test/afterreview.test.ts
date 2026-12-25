import { test } from "node:test";
import assert from "node:assert/strict";
import { AFTER_REVIEW_STUCK_MS, afterReviewOutcome, afterReviewStuck, describeAfterReview, skippedReview } from "../src/reviewmode";

const base = { mode: "turbo" as const, required: 1, skipsReview: false, weight: 0, humanApproved: false };

test("a Turbo landing with less approval than Auto asks for skipped review", () => {
  assert.equal(skippedReview(base), true);
  assert.equal(skippedReview({ ...base, required: 2, weight: 1.2 }), true, "short of Auto's weight");
  assert.equal(skippedReview({ ...base, weight: 1.1 }), false, "had the approval Auto would want");
  assert.equal(skippedReview({ ...base, humanApproved: true }), false, "a person approved it");
  assert.equal(skippedReview({ ...base, skipsReview: true }), false, "no-review paths need nothing in Auto either");
  assert.equal(skippedReview({ ...base, required: 0 }), false, "the project asks for no approvals");
  assert.equal(skippedReview({ ...base, mode: "auto" }), false, "only Turbo opens a review after landing");
  assert.equal(skippedReview({ ...base, mode: "cautious" }), false);
});

test("approval clears a review after landing; an objection reverts unless a person approved", () => {
  assert.equal(afterReviewOutcome("approve", false), "approved");
  assert.equal(afterReviewOutcome("request_changes", false), "reverting");
  assert.equal(afterReviewOutcome("request_changes", true), "objected");
  assert.equal(afterReviewOutcome("comment", false), null, "a comment leaves it open");
});

test("an open review after landing is Stuck after an hour, a settled one never", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  assert.equal(afterReviewStuck({ status: "open", openedAt: now - AFTER_REVIEW_STUCK_MS + 1 }, now), false);
  assert.equal(afterReviewStuck({ status: "open", openedAt: now - AFTER_REVIEW_STUCK_MS }, now), true);
  assert.equal(afterReviewStuck({ status: "approved", openedAt: now - 5 * AFTER_REVIEW_STUCK_MS }, now), false);
});

test("the change page line says how the review after landing went", () => {
  assert.match(describeAfterReview({ status: "open" }), /still open/);
  assert.match(describeAfterReview({ status: "approved", reviewerName: "ada" }), /^Landed in Turbo, reviewed after: approved by ada\.$/);
  assert.match(describeAfterReview({ status: "reverting", reviewerName: "bo", revert: 12 }), /revert #12, which waits for a person/);
  assert.match(describeAfterReview({ status: "objected" }), /nothing was reverted/);
  assert.match(describeAfterReview({ status: "revert_failed", error: "conflict" }), /couldn't be opened \(conflict\)/);
});
