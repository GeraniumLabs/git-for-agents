import { test } from "node:test";
import assert from "node:assert/strict";
import { carriedApprovers, sameDiff } from "../src/carryover.ts";

const lines = (n: number, tag = "") => Array.from({ length: n }, (_, i) => `line ${i}${tag}`).join("\n") + "\n";

test("a rebase that only moves main underneath keeps the same diff", () => {
  // Approved: one line changed in the middle of a.ts.
  const base = lines(40);
  const approved = { before: { "a.ts": base }, after: { "a.ts": base.replace("line 20\n", "line 20 fixed\n") } };
  // Main gained lines at the top and changed a far-away line; the change still swaps the same line.
  const main2 = "header\n" + base.replace("line 35\n", "line 35 elsewhere\n");
  const rebased = { before: { "a.ts": main2 }, after: { "a.ts": main2.replace("line 20\n", "line 20 fixed\n") } };
  assert.equal(sameDiff(approved, rebased), true);
});

test("resolving a conflict differently, touching another file, or a new file on one side changes the diff", () => {
  const base = lines(10);
  const approved = { before: { "a.ts": base }, after: { "a.ts": base.replace("line 5\n", "line 5 fixed\n") } };
  assert.equal(sameDiff(approved, { before: { "a.ts": base }, after: { "a.ts": base.replace("line 5\n", "line 5 fixed again\n") } }), false, "different added line");
  assert.equal(sameDiff(approved, { before: { "a.ts": base, "b.ts": "x\n" }, after: { "a.ts": approved.after["a.ts"], "b.ts": "y\n" } }), false, "an extra file");
  assert.equal(sameDiff(approved, { before: { "a.ts": null }, after: { "a.ts": approved.after["a.ts"] } }), false, "created instead of edited");
  assert.equal(sameDiff({ before: { "n.ts": null }, after: { "n.ts": "new\n" } }, { before: { "n.ts": null }, after: { "n.ts": "new\n" } }), true, "the same new file");
});

test("approvals carry only when nobody's last word at that head asks for changes", () => {
  assert.deepEqual(carriedApprovers([{ reviewer: "jo", verdict: "approve", mode: "code" }, { reviewer: "bot", verdict: "comment" }]), [{ reviewer: "jo", mode: "code" }]);
  assert.deepEqual(carriedApprovers([{ reviewer: "jo", verdict: "approve" }, { reviewer: "bot", verdict: "request_changes" }]), [], "an open objection stops everything");
  assert.deepEqual(carriedApprovers([{ reviewer: "bot", verdict: "request_changes" }, { reviewer: "bot", verdict: "approve" }]), [{ reviewer: "bot", mode: null }], "a later approval answers one's own objection");
  assert.deepEqual(carriedApprovers([{ reviewer: "ada", verdict: "approve", vote: 1 }]), [], "contest votes don't carry");
});
