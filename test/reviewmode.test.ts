import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalsNeeded, describeMode, effectiveMode, parseModeSetting, readModeSetting, TURBO_DEFAULT_MS } from "../src/reviewmode";

const now = Date.parse("2026-12-24T12:00:00Z");

test("modes parse from a name or an object; anything else is refused", () => {
  assert.equal(parseModeSetting("cautious", "jo", now).mode, "cautious");
  assert.equal(parseModeSetting({ mode: "Auto" }, "jo", now).mode, "auto");
  assert.equal(parseModeSetting("auto", "jo", now).until, null);
  assert.throws(() => parseModeSetting("yolo", "jo", now), /cautious, auto or turbo/);
  assert.throws(() => parseModeSetting(null, "jo", now), /cautious, auto or turbo/);
});

test("Turbo always ends: 4 hours by default, at most 24, never in the past", () => {
  assert.equal(parseModeSetting("turbo", "jo", now).until, now + TURBO_DEFAULT_MS);
  assert.equal(parseModeSetting({ mode: "turbo", minutes: 30 }, "jo", now).until, now + 30 * 60_000);
  assert.equal(parseModeSetting({ mode: "turbo", until: "2026-12-24T18:00:00Z" }, "jo", now).until, Date.parse("2026-12-24T18:00:00Z"));
  assert.throws(() => parseModeSetting({ mode: "turbo", minutes: 25 * 60 }, "jo", now), /at most 24 hours/);
  assert.throws(() => parseModeSetting({ mode: "turbo", until: now - 1 }, "jo", now), /future/);
  assert.throws(() => parseModeSetting({ mode: "turbo", until: "soon" }, "jo", now), /a time/);
});

test("a Turbo whose end time passed reads as auto", () => {
  const t = parseModeSetting({ mode: "turbo", minutes: 10 }, "jo", now);
  assert.equal(effectiveMode(t, now + 5 * 60_000).mode, "turbo");
  const later = effectiveMode(t, now + 11 * 60_000);
  assert.equal(later.mode, "auto");
  assert.equal(later.expired, true);
  assert.equal(effectiveMode(null, now).mode, "auto");
});

test("stored settings round-trip and garbage reads as nothing", () => {
  const t = parseModeSetting("turbo", "jo", now);
  assert.deepEqual(readModeSetting(JSON.stringify(t)), t);
  assert.equal(readModeSetting("{"), null);
  assert.equal(readModeSetting(JSON.stringify({ mode: "fast" })), null);
});

test("approvals needed per mode", () => {
  assert.equal(approvalsNeeded("cautious", 1, false), 2);
  assert.equal(approvalsNeeded("cautious", 3, true), 3, "cautious ignores no-review paths");
  assert.equal(approvalsNeeded("auto", 1, false), 1);
  assert.equal(approvalsNeeded("auto", 1, true), 0);
  assert.equal(approvalsNeeded("turbo", 2, false), 0);
});

test("the description says what each mode means", () => {
  assert.match(describeMode({ mode: "cautious", until: null }), /a person approves every change/);
  assert.match(describeMode({ mode: "turbo", until: now }, "team"), /team's review mode is Turbo until 2026-12-24 12:00 UTC/);
  assert.match(describeMode({ mode: "auto", until: null }), /protected paths need a person/);
});
