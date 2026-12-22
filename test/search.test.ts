import { test } from "node:test";
import assert from "node:assert/strict";
import { searchWords } from "../src/search.ts";

test("a question searches by the words that carry it", () => {
  assert.deepEqual(searchWords("Where did we decide dates are ISO strings?"), ["dates", "iso", "strings"]);
});

test("paths and names stay whole", () => {
  assert.deepEqual(searchWords("src/db.js trimTitle"), ["src/db.js", "trimtitle"]);
});

test("a short query is searched as it is", () => {
  assert.deepEqual(searchWords("db"), ["db"]);
  assert.deepEqual(searchWords("  "), []);
});
