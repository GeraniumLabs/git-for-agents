import { test } from "node:test";
import assert from "node:assert/strict";
import { contextOf, summaryOf, summaryHint } from "../src/changecontext";

test("a string context becomes notes instead of one key per character", () => {
  assert.deepEqual(contextOf("placeholder"), { notes: "placeholder" });
  assert.deepEqual({ ...contextOf("ab"), ...contextOf({ plan: "x" }) }, { notes: "ab", plan: "x" });
});

test("objects pass through; empty values become empty", () => {
  assert.deepEqual(contextOf({ plan: ["a"] }), { plan: ["a"] });
  assert.deepEqual(contextOf(undefined), {});
  assert.deepEqual(contextOf("  "), {});
});

test("a summary sent with \\n as two characters gets its line breaks back", () => {
  assert.equal(summaryOf("Adds X.\\n\\n## Tests\\n- ran it"), "Adds X.\n\n## Tests\n- ran it");
  assert.equal(summaryOf("a\r\nb"), "a\nb");
  // Real line breaks win: a literal \\n in a code sample stays as written.
  assert.equal(summaryOf("Fix split.\nUses `s.split(\"\\\\n\")`"), "Fix split.\nUses `s.split(\"\\\\n\")`");
  assert.equal(summaryOf(undefined), undefined);
});

test("a long one-paragraph summary gets a hint; a short or structured one doesn't", () => {
  assert.equal(summaryHint("Short."), null);
  assert.match(summaryHint("word ".repeat(120)) ?? "", /one to three sentences/);
  assert.equal(summaryHint("Adds webhooks for memory events.\n\n## What changed\n" + "- a file\n".repeat(80)), null);
});
