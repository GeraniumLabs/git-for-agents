import { test } from "node:test";
import assert from "node:assert/strict";
import { CARRIABLE, carriable, describeCarried } from "../src/carried";

test("only an open change that isn't landing right now can be closed as carried", () => {
  for (const s of ["review", "changes_requested", "conflict", "checks_failed", "queued"]) assert.equal(carriable(s), true, s);
  for (const s of ["merging", "merged", "closed", "abandoned"]) assert.equal(carriable(s), false, s);
  assert.equal(CARRIABLE.length, 5);
});

test("the line says what carried the work and why nothing needed approving", () => {
  assert.equal(describeCarried({ change: 136, commit: "abcdef1234", how: "landed", title: "Stacked fix" }),
    "Done without landing on its own: its commits landed with #136 (Stacked fix). Nothing was left to approve, so its task is done.");
  assert.match(describeCarried({ change: null, commit: "abcdef1234", how: "empty" }), /diff against main is empty: the work is already in main at abcdef1\./);
  assert.match(describeCarried({ change: 12, commit: "abcdef1234", how: "author" }, "ada"), /ada closed it: the work is already in #12\./);
  assert.match(describeCarried({ change: null, commit: "abcdef1234", how: "author" }), /its author closed it/);
});
