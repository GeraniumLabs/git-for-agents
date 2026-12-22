import { test } from "node:test";
import assert from "node:assert/strict";
import { EMAIL_KIND_KEYS, parseEmailKinds, wantsEmail } from "../src/notify";

test("email kinds: a chosen list, or null for all; unknown kinds are refused", () => {
  assert.equal(parseEmailKinds(null), null);
  assert.equal(parseEmailKinds(undefined), null);
  assert.equal(parseEmailKinds([...EMAIL_KIND_KEYS]), null, "every kind is stored as all, so kinds added later are on");
  assert.deepEqual(parseEmailKinds(["stuck", "questions", "questions"]), ["questions", "stuck"]);
  assert.deepEqual(parseEmailKinds([]), []);
  assert.throws(() => parseEmailKinds(["spam"]), /unknown kinds spam/);
  assert.throws(() => parseEmailKinds("questions"), /is a list/);
});

test("a person's kinds decide which Needs a person items email them", () => {
  assert.equal(wantsEmail(null, "approval"), true);
  assert.equal(wantsEmail(["questions"], "question"), true);
  assert.equal(wantsEmail(["questions"], "dispute"), true);
  assert.equal(wantsEmail(["questions"], "approval"), false);
  assert.equal(wantsEmail(["approvals"], "brief"), true);
  assert.equal(wantsEmail([], "stuck"), false);
  assert.equal(wantsEmail([], "something_new"), true, "a kind no choice covers still goes");
});
