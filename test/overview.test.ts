import { test } from "node:test";
import assert from "node:assert/strict";
import { OVERVIEW_EVERY_MS, OverviewCoalescer } from "../src/overview.ts";

/** A project with a fake clock and N open pages. */
function project(pages: number) {
  let now = 0;
  let seq = 0;
  let timers: { at: number; fn: () => void }[] = [];
  const received: number[] = Array(pages).fill(0);
  const o = new OverviewCoalescer({
    compute: () => ({ seq }),
    seq: () => seq,
    now: () => now,
    later: (fn, ms) => { timers.push({ at: now + ms, fn }); },
    subscribers: () => pages,
    push: () => { for (let i = 0; i < pages; i++) received[i]++; },
  });
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.fn();
    }
    now = until;
  };
  const event = () => { seq++; o.changed(); };
  return { o, advance, event, received, setPages: (n: number) => { pages = n; } };
}

test("N open pages cost one overview per second, however many events arrive", () => {
  const p = project(50);
  for (let s = 0; s < 10; s++) {
    for (let i = 0; i < 20; i++) { p.event(); p.advance(OVERVIEW_EVERY_MS / 20); }
  }
  // 200 events over 10 seconds to 50 pages: about one overview a second, not 50 per burst.
  assert.ok(p.o.computed <= 10, `computed ${p.o.computed}`);
  assert.ok(p.o.computed >= 9, `computed ${p.o.computed}`);
  // Every page got every push.
  assert.ok(p.received.every((n) => n === p.o.computed));
});

test("pages asking directly share the copy until an event makes it stale", () => {
  const p = project(0);
  for (let i = 0; i < 30; i++) p.o.get();
  assert.equal(p.o.computed, 1);
  p.event();
  assert.deepEqual(p.o.get(), { seq: 1 }, "a page never gets an overview from before an event it has seen");
  assert.equal(p.o.computed, 2);
  p.advance(OVERVIEW_EVERY_MS);
  p.o.get();
  assert.equal(p.o.computed, 3, "presence moves without events, so a copy lasts at most a second");
});

test("nothing is computed when no page is listening", () => {
  const p = project(0);
  for (let i = 0; i < 100; i++) { p.event(); p.advance(100); }
  assert.equal(p.o.computed, 0);
});

test("a page that unsubscribed before the push costs nothing", () => {
  const p = project(3);
  p.event();
  p.setPages(0);
  p.advance(OVERVIEW_EVERY_MS * 2);
  assert.equal(p.o.computed, 0);
});

test("a burst is pushed a second after it starts, and the pushed copy serves direct asks", () => {
  const p = project(2);
  p.event();
  p.advance(OVERVIEW_EVERY_MS - 1);
  assert.equal(p.o.computed, 0);
  p.advance(1);
  assert.equal(p.o.computed, 1);
  assert.deepEqual(p.received, [1, 1]);
  p.o.get();
  assert.equal(p.o.computed, 1);
});
