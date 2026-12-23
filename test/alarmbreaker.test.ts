import { test } from "node:test";
import assert from "node:assert/strict";
import { BREAKER_AFTER, BREAKER_MAX_MS, newBreaker, nextAlarm } from "../src/alarmbreaker";

test("a future deadline arms the alarm for it, and nothing due arms nothing", () => {
  const b = newBreaker();
  assert.deepEqual(nextAlarm(b, { a: 5_000, b: 9_000, c: null }, 0, 10), { at: 5_000 });
  assert.deepEqual(nextAlarm(b, { a: null, b: Infinity }, 0, 10), { at: null });
});

test("a deadline that stays due backs off after a streak of quick alarms, and says which one once", () => {
  const b = newBreaker();
  let now = 1_000_000;
  const waits: number[] = [];
  const trips: string[] = [];
  for (let i = 0; i < BREAKER_AFTER + 15; i++) {
    const r = nextAlarm(b, { workspaceSweep: now - 50_000, question: now + 3_600_000 }, now - 5, now);
    waits.push(r.at! - now);
    if (r.trip) trips.push(r.trip);
    now = r.at!;
  }
  assert.ok(waits.slice(0, BREAKER_AFTER).every((w) => w === 100));
  assert.deepEqual(waits.slice(BREAKER_AFTER, BREAKER_AFTER + 4), [1_000, 2_000, 4_000, 8_000]);
  assert.equal(waits.at(-1), BREAKER_MAX_MS);
  assert.deepEqual(trips, ["workspaceSweep"]);
});

test("the breaker resets once the deadline moves on", () => {
  const b = newBreaker();
  let now = 0;
  for (let i = 0; i < BREAKER_AFTER + 3; i++) now = nextAlarm(b, { x: now }, now, now).at!;
  assert.ok(b.streak > BREAKER_AFTER);
  assert.deepEqual(nextAlarm(b, { x: now + 60_000 }, now, now), { at: now + 60_000 });
  assert.equal(b.streak, 0);
  assert.equal(nextAlarm(b, { x: now }, now, now).at, now + 100);
});

test("a long alarm (a merge pass) that re-arms at once never counts toward the streak", () => {
  const b = newBreaker();
  let now = 0;
  for (let i = 0; i < BREAKER_AFTER * 3; i++) {
    const r = nextAlarm(b, { mergeRetry: now - 1 }, now - 60_000, now);
    assert.equal(r.at, now + 100);
    now += 60_000;
  }
  assert.equal(b.streak, 0);
});
