import { test } from "node:test";
import assert from "node:assert/strict";
import { EMAIL_KIND_KEYS, needsPerson, parseEmailKinds, wantsEmail } from "../src/notify";
import { itemText } from "../src/standin";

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

test("only stuck work a person has to fix needs a person; the rest waits on agents and says what happens next", () => {
  assert.equal(needsPerson({ kind: "question" }), true);
  const directive = { kind: "stuck", reason: "directive not acknowledged", detail: "“not yet”", agents: ["a1"], next: "Those agents see it at the top of every call until they acknowledge it." };
  assert.equal(needsPerson(directive), false, "a directive waiting for acks asks nothing of the person");
  const cutOff = { kind: "stuck", reason: "merge cut off partway", detail: "#7", forYou: true, owners: true, todo: "Check main and finish it, or withdraw it from the queue." };
  assert.equal(needsPerson(cutOff), true);
  assert.equal(needsPerson(cutOff, false), false, "only an owner can finish a merge");
  assert.equal(needsPerson({ kind: "stuck", reason: "no other agent to review it", forYou: true }, false), true);
  const name = (id: string | null) => (id === "a1" ? "builder-1" : id);
  assert.match(itemText(directive, name), /Nothing for you to do: Those agents see it/);
  assert.match(itemText(cutOff, name), /To do: Check main and finish it/);
});
