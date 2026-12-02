import { test } from "node:test";
import assert from "node:assert/strict";
import { TaskListError, keepIds, parseIds, readIds } from "../src/tasklists.ts";

test("a stored dependency list that isn't a list reads as empty, so one bad row can't break the board", () => {
  assert.deepEqual(readIds('"high"'), []); // what task #19 on Platelet held
  assert.deepEqual(readIds("high"), []); // not even JSON
  assert.deepEqual(readIds("12"), []);
  assert.deepEqual(readIds('{"a":1}'), []);
  assert.deepEqual(readIds("null"), []);
  assert.deepEqual(readIds(null), []);
  assert.deepEqual(readIds(undefined), []);
  assert.deepEqual(readIds(""), []);
});

test("a stored list keeps its task ids and drops anything else in it", () => {
  assert.deepEqual(readIds("[3, 5]"), [3, 5]);
  assert.deepEqual(readIds('[3, "high", 0, -2, 1.5, null, 5, 3]'), [3, 5]);
  assert.deepEqual(readIds("[]"), []);
  assert.deepEqual(readIds([7, 8]), [7, 8]);
});

test("left out, a list is empty", () => {
  assert.deepEqual(parseIds("dependsOn", undefined), []);
  assert.deepEqual(parseIds("dependsOn", null), []);
  assert.deepEqual(parseIds("dependsOn", []), []);
});

test("a list of task ids is accepted, as numbers or as \"12\" and \"#12\"", () => {
  assert.deepEqual(parseIds("dependsOn", [12, 15]), [12, 15]);
  assert.deepEqual(parseIds("dependsOn", ["12", "#15", " 7 "]), [12, 15, 7]);
  assert.deepEqual(parseIds("dependsOn", [3, 3, "3"]), [3]);
});

test("a priority passed as dependsOn is refused, and the message says where it goes", () => {
  assert.throws(() => parseIds("dependsOn", "high"), (e: Error) => e instanceof TaskListError && /must be a list of task ids/.test(e.message) && /looks like a priority; pass it as priority/.test(e.message));
});

test("anything else that isn't a list of task ids is refused", () => {
  for (const bad of ["12", 12, { id: 3 }, true, ["high"], [1, "x"], [0], [-1], [1.5], [null], [[1]]]) {
    assert.throws(() => parseIds("dependsOn", bad), TaskListError, JSON.stringify(bad));
  }
  assert.throws(() => parseIds("related", 12), /Wrap a single task in a list: \[12\]/);
});

test("ids of tasks that no longer exist are dropped from a list, in order", () => {
  const live = new Set([1, 2, 5]);
  assert.deepEqual(keepIds([5, 3, 1, 19], live), [5, 1]);
  assert.deepEqual(keepIds([19, 20], live), []);
  assert.deepEqual(keepIds([], live), []);
});
