import { test } from "node:test";
import assert from "node:assert/strict";
import { draftNotes, validTagName } from "../src/releases";

test("tag names: git-like version names pass, odd ones don't", () => {
  for (const ok of ["v1.2.0", "1.0", "release-2026_12", "v2.0.0-rc.1"]) assert.equal(validTagName(ok), ok);
  assert.equal(validTagName("  v1.0  "), "v1.0");
  for (const bad of ["", "-v1", ".v1", "v1.", "v1..2", "v 1", "v1/2", "v1.lock", "a".repeat(65), null, undefined]) assert.equal(validTagName(bad), null, String(bad));
});

test("draft release notes: changes newest first, then the decisions on them", () => {
  assert.equal(draftNotes([], []), "");
  const notes = draftNotes(
    [{ id: 3, title: "Add due dates", taskId: 7, version: 2 }, { id: 5, title: "Trim\n titles", taskId: null, version: 3 }],
    [{ id: 1, decision: "Store dates as UTC", question: "Which time zone?" }],
  );
  assert.equal(notes, "## Changes\n- Trim titles (#5)\n- Add due dates (#3, task #7)\n\n## Decisions\n- Store dates as UTC (asked: Which time zone?)");
  assert.doesNotMatch(draftNotes([{ id: 1, title: "x", taskId: 1, version: 1 }], []), /Decisions/);
});
