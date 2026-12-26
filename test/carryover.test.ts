import { test } from "node:test";
import assert from "node:assert/strict";
import { carriedApprovers, mechanicalMerge, onlyMergedMain, sameDiff } from "../src/carryover.ts";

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

test("a conflict on one line resolves word by word when the two sides touched different words", () => {
  const base = "import { a, c, e } from \"x\";\nrest\n";
  const ours = "import { a, b, c, e } from \"x\";\nrest\n"; // the change adds b
  const theirs = "import { a, c, d, e } from \"x\";\nrest\n"; // main added d
  assert.equal(mechanicalMerge(base, ours, theirs), "import { a, b, c, d, e } from \"x\";\nrest\n");
  assert.equal(mechanicalMerge("x = 1\n", "x = 2\n", "x = 3\n"), null, "both changed the same word: a judgment");
});

test("an approval carries over a conflict fix that is exactly the mechanical merge, and not over one that picks a side", () => {
  const base = "import { a, c, e } from \"x\";\nconst n = 1;\n";
  const approved = { before: { "m.ts": base }, after: { "m.ts": base.replace("a, c", "a, b, c").replace("n = 1", "n = 2") } };
  const main2 = base.replace("c, e", "c, d, e");
  const fixed = { before: { "m.ts": main2 }, after: { "m.ts": "import { a, b, c, d, e } from \"x\";\nconst n = 2;\n" } };
  assert.equal(sameDiff(approved, fixed), false, "the import line differs, so the plain rule misses it");
  assert.equal(onlyMergedMain(approved, fixed), true);
  // Dropping main's d (taking the change's side) is a decision, as is adding anything new.
  assert.equal(onlyMergedMain(approved, { before: fixed.before, after: { "m.ts": "import { a, b, c, e } from \"x\";\nconst n = 2;\n" } }), false);
  assert.equal(onlyMergedMain(approved, { before: fixed.before, after: { "m.ts": fixed.after["m.ts"] + "extra();\n" } }), false);
});

test("a binary file carries over only when its bytes are the same", () => {
  const img = (n: number) => `\x89PNG\0\0${"\uFFFD".repeat(50)}${n}`;
  const a = { before: { "shot.png": null }, after: { "shot.png": img(1) } };
  assert.equal(sameDiff(a, { before: { "shot.png": null }, after: { "shot.png": img(1) } }), true);
  assert.equal(sameDiff(a, { before: { "shot.png": null }, after: { "shot.png": img(2) } }), false);
  assert.equal(onlyMergedMain({ before: { "s.png": img(0) }, after: { "s.png": img(1) } }, { before: { "s.png": img(3) }, after: { "s.png": img(1) } }), false);
});

test("an unchanged binary in a change doesn't stop its approval carrying over a main move elsewhere", () => {
  const img = `\x89PNG\0\0${"\uFFFD".repeat(50)}`;
  const a = { before: { "s.png": null, "a.ts": "x\ny\n" }, after: { "s.png": img, "a.ts": "x\ny\nz\n" } };
  const b = { before: { "s.png": null, "a.ts": "w\nx\ny\n" }, after: { "s.png": img, "a.ts": "w\nx\ny\nz\n" } };
  assert.equal(onlyMergedMain(a, b), true);
  // The same bytes on every side: nothing to merge, so it carries.
  assert.equal(onlyMergedMain({ before: { "s.png": img }, after: { "s.png": img } }, { before: { "s.png": img }, after: { "s.png": img } }), true);
});
