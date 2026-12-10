import { test } from "node:test";
import assert from "node:assert/strict";
import { difficultyFilter, difficultyMatches, parseDifficulty } from "../src/difficulty.ts";

test("a difficulty is easy, medium or hard; null, empty or unrated clears it; anything else is refused", () => {
  assert.equal(parseDifficulty("easy"), "easy");
  assert.equal(parseDifficulty(" Hard "), "hard");
  assert.equal(parseDifficulty("medium"), "medium");
  assert.equal(parseDifficulty(null), null);
  assert.equal(parseDifficulty(undefined), null);
  assert.equal(parseDifficulty(""), null);
  assert.equal(parseDifficulty("unrated"), null);
  assert.throws(() => parseDifficulty("trivial"), /difficulty is one of easy, medium, hard/);
  assert.throws(() => parseDifficulty(3), /difficulty is one of/);
});

test("the difficulty filter keeps known levels and unrated, and an unrated task only passes when unrated is asked for", () => {
  assert.deepEqual(difficultyFilter("easy, Unrated,bogus"), ["easy", "unrated"]);
  assert.deepEqual(difficultyFilter(null), []);
  assert.equal(difficultyMatches([], null), true); // no filter: everything, old unrated tasks included
  assert.equal(difficultyMatches([], "hard"), true);
  assert.equal(difficultyMatches(["easy"], "easy"), true);
  assert.equal(difficultyMatches(["easy"], "hard"), false);
  assert.equal(difficultyMatches(["easy"], null), false);
  assert.equal(difficultyMatches(["easy", "unrated"], null), true);
});
