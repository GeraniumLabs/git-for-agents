import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { maskSecrets } from "../src/mask";

// src/checks.ts extends DurableObject from cloudflare:workers, which isn't available under Node.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject {}", shortCircuit: true };
    return next(specifier, context);
  },
});

const { isOomKill } = await import("../src/checks");

test("check output never shows a secret: plain, base64 or URL-encoded, longest first", () => {
  const out = maskSecrets("tok=abc/def+1 b64=" + btoa("abc/def+1") + " url=" + encodeURIComponent("abc/def+1") + " short=xy", { TOKEN: "abc/def+1", SHORT: "xy" });
  assert.equal(out, "tok=[secret TOKEN] b64=[secret TOKEN] url=[secret TOKEN] short=xy");
  assert.equal(maskSecrets("pre-abcdef-post", { A: "abcd", B: "abcdef" }), "pre-[secret B]-post");
});

test("isOomKill detects exit 137 with no output beyond the [Mergery] header", () => {
  assert.equal(isOomKill({ ok: false, exitCode: 137, output: "[Mergery] 42 files at abc1234, a fresh copy with nothing installed; ran `npm test`\n" }), true);
  assert.equal(isOomKill({ ok: false, exitCode: 137, output: "" }), true);
  assert.equal(isOomKill({ ok: false, exitCode: 137, output: "   \n  " }), true);
  assert.equal(isOomKill({ ok: false, exitCode: 137, output: "[Mergery] 42 files at abc1234\nFAIL test/foo.test.ts\n" }), false);
  assert.equal(isOomKill({ ok: false, exitCode: 1, output: "[Mergery] 42 files at abc1234\n" }), false);
  assert.equal(isOomKill({ ok: true, exitCode: 0, output: "[Mergery] 42 files at abc1234\n" }), false);
});

const { RunLine, replacedResult } = await import("../src/checks");

test("separate runs go side by side on their own machines, then wait their turn; none stops another", async () => {
  const line = new RunLine(2);
  const never = () => { throw new Error("a separate run must not be stopped"); };
  const a = { caller: "agent:a:task:1", stop: never };
  const b = { caller: "agent:b:task:2", stop: never };
  assert.equal(await line.enter(a, 1000), "go");
  assert.equal(await line.enter(b, 1000), "go");
  assert.deepEqual([a.lane, b.lane].sort(), [0, 1], "each on its own machine");
  const c = { caller: "merge" } as { caller: string; lane?: number };
  const cTurn = line.enter(c, 1000);
  assert.equal(line.waiting.length, 1, "past the cap, c waits");
  line.leave(b);
  assert.equal(await cTurn, "go");
  assert.equal(c.lane, b.lane, "c takes the machine b left");
  line.leave(a);
  line.leave(c);
  assert.equal(line.running.length, 0);
});

test("a rerun from the same caller replaces its older run, running or waiting", async () => {
  const line = new RunLine(1);
  let stopped = 0;
  const first = { caller: "agent:a:task:1", stop: () => { stopped++; } };
  assert.equal(await line.enter(first, 1000), "go");
  const other = { caller: "merge" };
  const otherTurn = line.enter(other, 1000);
  const second = { caller: "agent:a:task:1" };
  const secondTurn = line.enter(second, 1000);
  assert.equal(stopped, 1, "the running run from the same caller is stopped");
  assert.equal((first as any).replaced, true);
  // A third run from the same caller replaces the second while it waits.
  const third = { caller: "agent:a:task:1" };
  const thirdTurn = line.enter(third, 1000);
  assert.equal(await secondTurn, "replaced");
  line.leave(first);
  assert.equal(await otherTurn, "go", "the separate run keeps its place in line");
  line.leave(other);
  assert.equal(await thirdTurn, "go");
  assert.equal(stopped, 1);
});

test("a replacement with a free machine starts at once beside the run it stops", async () => {
  const line = new RunLine(2);
  let stopped = 0;
  const first = { caller: "merge", stop: () => { stopped++; } };
  await line.enter(first, 1000);
  const next = { caller: "merge" };
  assert.equal(await line.enter(next, 1000), "go");
  assert.equal(stopped, 1);
});

test("a waiter promoted just after its wait ran out still goes, so its machine isn't lost", async () => {
  const line = new RunLine(1);
  const a = { caller: "a" };
  await line.enter(a, 1000);
  // Hold the waiter's timer so it can fire first, then the machine frees before the waiter looks.
  const real = globalThis.setTimeout;
  let fire: (() => void) | undefined;
  (globalThis as any).setTimeout = (cb: () => void) => { fire = cb; return 0; };
  const b = { caller: "b" };
  const bTurn = line.enter(b, 5);
  (globalThis as any).setTimeout = real;
  fire!();
  line.leave(a);
  assert.equal(await bTurn, "go");
  assert.deepEqual(line.running, [b]);
  line.leave(b);
  assert.equal(line.running.length, 0, "the machine is free again");
});

test("a run that waits past its limit gives up as busy and leaves the line", async () => {
  const line = new RunLine(1);
  const a = { caller: "a" };
  await line.enter(a, 1000);
  assert.equal(await line.enter({ caller: "b" }, 10), "busy");
  assert.equal(line.waiting.length, 0);
  line.leave(a);
  assert.equal(line.running.length, 0);
});

test("a replaced run says so and is not read as a memory kill", () => {
  const r = replacedResult();
  assert.equal(r.replaced, true);
  assert.notEqual(r.exitCode, 137);
  assert.equal(isOomKill(r), false);
  assert.match(r.output, /replaced/);
});
