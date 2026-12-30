// The mirror stops keeping up when the host refuses the push (an expired or revoked token, a missing repository, a
// protected branch), instead of six queue tries, "gave up after 6 tries", and a fresh push on every alarm (hosted-trust,
// Dec 28-30). Saving a new token, or a push that works, starts it again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mirrorStopped, pushRefused, type MirrorConfig, type MirrorRun } from "../src/mirror.ts";

// src/coordinator/mirror.ts reaches classes from cloudflare:workers, which isn't available under Node.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject {} export class WorkflowEntrypoint {}", shortCircuit: true };
    return next(specifier, context);
  },
});
const { mirrorCatchUp, mirrorSoon, onMirrorRun, queueMirror } = await import("../src/coordinator/mirror.ts");

const url = "https://github.com/acme/copy.git";
const config: MirrorConfig = { url, branch: "main", auto: true, setBy: "o", setAt: 1 };
const refusal = "GitHub won't let this token push to acme/copy. Use a fine-grained token with Contents: read and write on that repository";

function fakeCo(last: MirrorRun | null, over: Record<string, string | null> = {}) {
  const meta: Record<string, string | null> = { mirror: JSON.stringify(config), mirror_last: last ? JSON.stringify(last) : null, main_head: "c2", ...over };
  const events: { type: string; data: any }[] = [];
  const background: Promise<unknown>[] = [];
  const co: any = {
    env: {},
    project: "p",
    meta: (k: string) => meta[k] ?? null,
    setMeta: (k: string, v: string | null) => { meta[k] = v; },
    emit: (type: string, e: any) => { events.push({ type, data: e.data }); },
    waitUntil: (p: Promise<unknown>) => { background.push(p); },
    get mirrorConfig() { return JSON.parse(meta.mirror ?? "null"); },
    get mirrorLast() { return JSON.parse(meta.mirror_last ?? "null"); },
    mirrorQueued: false,
    mirrorChain: Promise.resolve(),
    // Any git or queue call means a push was attempted: the tests below expect none.
    sql: { exec: () => { throw new Error("tried to push"); } },
  };
  return { co, meta, events, background };
}

const failed = (over: Partial<MirrorRun> = {}): MirrorRun => ({ url, branch: "main", commit: "c1", before: null, ok: false, error: refusal, by: null, at: 1, ...over });

test("a token, repository or branch the host turns away counts as refused; a cut-off push doesn't", () => {
  assert.ok(pushRefused(new Error("HTTP Error: 401 Unauthorized")));
  assert.ok(pushRefused(new Error("HTTP Error: 403 Forbidden")));
  assert.ok(pushRefused(new Error("remote: Repository not found.")));
  assert.ok(pushRefused(new Error("remote: error: GH006: Protected branch update failed")));
  assert.ok(!pushRefused(new Error("HTTP Error: 502 Bad Gateway")));
  assert.ok(!pushRefused(new Error("fetch failed: ECONNRESET")));
  assert.ok(!pushRefused(new Error("pack a4030b1 too large")), "a number inside a hash isn't a status");
});

test("the mirror waits for a person only when the last push to the saved copy diverged or was refused", () => {
  assert.ok(mirrorStopped(config, failed({ refused: true })));
  assert.ok(mirrorStopped(config, failed({ diverged: true })));
  assert.ok(!mirrorStopped(config, failed()), "a push that was cut off is tried again");
  assert.ok(!mirrorStopped(config, failed({ refused: true, url: "https://github.com/acme/old.git" })), "a refusal from another repository doesn't count");
  assert.ok(!mirrorStopped(config, { ...failed(), ok: true }));
  assert.ok(!mirrorStopped(null, failed({ refused: true })));
});

test("after a refusal, neither the alarm, a landing, nor the queue sends another push", async () => {
  const { co, background } = fakeCo(failed({ refused: true }), { mirror_catchup_tries: "3" });
  assert.equal(await mirrorCatchUp(co), null, "the alarm doesn't come back for it");
  assert.equal(co.meta("mirror_catchup_tries"), null);
  mirrorSoon(co);
  assert.equal(background.length, 0);
  assert.equal(co.mirrorQueued, false);
  co.env.EFFECTS = {};
  await queueMirror(co);
});

test("a refused queued push is recorded as refused and doesn't send the push a later landing asked for", async () => {
  const { co, events } = fakeCo({ ...failed(), ok: true, error: undefined }, { mirror_again: "1" });
  co.env.EFFECTS = {};
  await onMirrorRun(co, { url, branch: "main", by: null }, { ok: false, error: refusal, final: true, result: { ok: false, commit: "c2", before: null, refused: true, error: refusal }, attempt: 1 }, true);
  assert.equal(co.mirrorLast.refused, true);
  assert.equal(co.mirrorLast.error, refusal);
  assert.deepEqual(events.map((e) => e.type), ["mirror.failed"]);
});

test("the dead-letter report keeps the last try's reason instead of 'gave up after 6 tries'", async () => {
  const cutOff = "couldn't push to acme/copy: fetch failed";
  const { co, events } = fakeCo(failed({ error: cutOff }));
  await onMirrorRun(co, { url, branch: "main", by: null }, { ok: false, error: "gave up after 6 tries", final: true, dead: true, attempt: 6 }, true);
  assert.equal(co.mirrorLast.error, cutOff);
  assert.equal(events.length, 0, "the same failure isn't news again");
});
