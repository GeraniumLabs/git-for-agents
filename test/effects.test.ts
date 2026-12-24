import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type EffectBody, type EffectMessage, type EffectReport, Final, MESSAGE_MAX, REDO_UNREPORTED, Retry,
  consumeDeadEffects, consumeEffects, messageBytes, modelRetryable, retryDelaySeconds, retryable, runEffect,
} from "../src/effects.ts";
import { seal } from "../src/secrets.ts";
import { signBody } from "../src/standin.ts";

const env = { LOOM_SECRET_KEY: "test-secret" } as any;

function recorder(status: number | (() => never)) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const f = (async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: init.body });
    if (typeof status === "function") status();
    return new Response(status === 200 ? "ok" : "nope", { status: status as number });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const sealedRow = async (plain: string) => {
  const s = await seal(env, "p", plain);
  return { ct: s.ct, iv: s.iv, sealed_by: s.by };
};

function hook(over: Partial<Extract<EffectBody, { kind: "webhook" }>> = {}): Extract<EffectBody, { kind: "webhook" }> {
  return { kind: "webhook", target: "runner", ref: "h1", url: "https://example.com/hook", body: '{"work":[]}', headers: { "content-type": "application/json" }, secret: null, auth: null, items: 1, event: "work", ...over };
}

test("retries back off from 30 s and stop growing at 15 min", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(retryDelaySeconds), [30, 60, 120, 240, 480, 900, 900]);
});

test("only a down, busy or slow far side is worth another try", () => {
  for (const s of [null, 408, 429, 500, 502, 503]) assert.equal(retryable(s), true, String(s));
  for (const s of [400, 401, 403, 404, 410, 422]) assert.equal(retryable(s), false, String(s));
});

test("a webhook is signed and authorized from its sealed secrets, unsealed only in the consumer", async () => {
  const { f, calls } = recorder(200);
  const b = hook({ secret: await sealedRow("s3cret"), auth: await sealedRow("Bearer gh_x") });
  assert.ok(!JSON.stringify(b).includes("s3cret") && !JSON.stringify(b).includes("gh_x"), "the message carries no secret in the clear");
  const r = await runEffect(env, "p", null, b, { fetch: f }) as any;
  assert.equal(r.status, 200);
  assert.equal(calls[0].headers["x-loom-signature"], `sha256=${await signBody("s3cret", b.body)}`);
  assert.equal(calls[0].headers.authorization, "Bearer gh_x");
});

test("a webhook's 5xx is tried again, its 4xx is final, and both carry the delivery to record", async () => {
  await assert.rejects(runEffect(env, "p", null, hook(), { fetch: recorder(503).f }), (e: any) => e instanceof Retry && e.result.status === 503);
  await assert.rejects(runEffect(env, "p", null, hook(), { fetch: recorder(404).f }), (e: any) => e instanceof Final && e.result.status === 404);
  await assert.rejects(runEffect(env, "p", null, hook(), { fetch: recorder(() => { throw new Error("ECONNRESET"); }).f }), (e: any) => e instanceof Retry && e.result.status === null);
});

test("a secret the Worker can't unseal any more is final, not retried", async () => {
  const b = hook({ secret: await sealedRow("s3cret") });
  await assert.rejects(runEffect({ LOOM_SECRET_KEY: "rotated" } as any, "p", null, b, { fetch: recorder(200).f }), Final);
});

test("email: no binding is final, a failed send is tried again", async () => {
  const mail: EffectBody = { kind: "email", to: "a@b.c", from: "m@mergery.dev", mail: { subject: "s", text: "t" } };
  await assert.rejects(runEffect({} as any, "p", null, mail), Final);
  const flaky = { EMAIL: { send: async () => { throw new Error("quota"); } } } as any;
  await assert.rejects(runEffect(flaky, "p", null, mail), Retry);
  const sent: any[] = [];
  const ok = { EMAIL: { send: async (m: any) => { sent.push(m); return { messageId: "m1" }; } } } as any;
  assert.deepEqual(await runEffect(ok, "p", null, mail), { messageId: "m1" });
  assert.equal(sent[0].to, "a@b.c");
  assert.equal(sent[0].subject, "s");
});

test("a queued retract waits for its remember, and skips a note Trust never had", async () => {
  const admin = await sealedRow("adm");
  const space = { url: "https://trust.test", own: true, id: "sp1", admin };
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(new URL(url).pathname);
    if (url.endsWith("/sessions")) return new Response(JSON.stringify({ id: "s1", token: "t1", token_expires_at: Date.now() + 3_600_000 }));
    return new Response(JSON.stringify({ id: "e1", retracted: ["e1"] }));
  }) as unknown as typeof fetch;
  const job: EffectBody = { kind: "trust", space, op: "retract", local: "note:3", agent: "a", reason: "r", entry: null };
  await assert.rejects(runEffect(env, "p", null, job, { fetch: f, trustEntry: async () => ({ entry: null, pending: true }) }), Retry);
  assert.deepEqual(await runEffect(env, "p", null, job, { fetch: f, trustEntry: async () => ({ entry: null, pending: false }) }), { skipped: "never mirrored" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await runEffect(env, "p", null, job, { fetch: f, trustEntry: async () => ({ entry: "e1", pending: false }) }), { retracted: "e1" });
  // A remember reports the entry, for the object to link.
  const rem: EffectBody = { kind: "trust", space, op: "remember", local: "note:4", agent: "a", memory: { title: "t", body: "b", kind: "fact", sources: [], derivation: "observed" } };
  assert.deepEqual(await runEffect(env, "p", null, rem, { fetch: f }), { entry: "e1" });
  // Sessions are kept across messages: one session call for three writes as the same agent.
  assert.equal(calls.filter((p) => p.endsWith("/sessions")).length, 1);
});

function batch(bodies: EffectMessage[], queue = "loom-effects") {
  const acks: number[] = [], retries: { id: number; delay?: number }[] = [];
  return {
    acks, retries,
    b: {
      queue,
      messages: bodies.map((body) => ({ body, attempts: 2, ack: () => acks.push(body.id), retry: (o?: { delaySeconds?: number }) => retries.push({ id: body.id, delay: o?.delaySeconds }) })),
    } as unknown as MessageBatch<unknown>,
  };
}

test("the consumer acks what ran or can't run, retries the rest with a delay, and reports every try", async () => {
  const flaky = { EMAIL: { send: async () => { throw new Error("down"); } } } as any;
  const mail = (id: number): EffectMessage => ({ project: "p", id, kind: "email", jurisdiction: null, body: { kind: "email", to: "a@b.c", from: "m@x.y", mail: { subject: "s", text: "t" } } });
  const reports: [number, EffectReport][] = [];
  const { b, acks, retries } = batch([mail(1), { project: "p", id: 2, kind: "email", jurisdiction: null }]);
  await consumeEffects(flaky, b, async (m, r) => { reports.push([m.id, r]); });
  assert.deepEqual(retries, [{ id: 1, delay: 60 }]);
  assert.deepEqual(acks, [2], "a job with no body is final");
  assert.equal(reports.find(([id]) => id === 1)![1].ok, false);
  assert.equal((reports.find(([id]) => id === 1)![1] as any).final, false);
  assert.equal((reports.find(([id]) => id === 2)![1] as any).final, true);
});

test("a run the object never heard about is redone for reviews, Trust and the mirror, never for email", async () => {
  assert.ok(REDO_UNREPORTED.has("review") && REDO_UNREPORTED.has("trust") && REDO_UNREPORTED.has("mirror"));
  assert.ok(!REDO_UNREPORTED.has("email") && !REDO_UNREPORTED.has("webhook"));
  const ok = { EMAIL: { send: async () => ({ messageId: "m" }) } } as any;
  const { b, acks, retries } = batch([{ project: "p", id: 7, kind: "email", jurisdiction: null, body: { kind: "email", to: "a@b.c", from: "m@x.y", mail: { subject: "s", text: "t" } } }]);
  await consumeEffects(ok, b, async () => { throw new Error("object unreachable"); });
  assert.deepEqual(acks, [7]);
  assert.deepEqual(retries, []);
});

test("the dead-letter handler marks each job dead, and retries a report that didn't land", async () => {
  const seen: EffectReport[] = [];
  const { b, acks } = batch([{ project: "p", id: 9, kind: "mirror", jurisdiction: null }], "loom-effects-dlq");
  await consumeDeadEffects(b, async (_m, r) => { seen.push(r); });
  assert.deepEqual(acks, [9]);
  assert.equal((seen[0] as any).dead, true);
  const again = batch([{ project: "p", id: 10, kind: "mirror", jurisdiction: null }], "loom-effects-dlq");
  await consumeDeadEffects(again.b, async () => { throw new Error("down"); });
  assert.deepEqual(again.retries, [{ id: 10, delay: 60 }]);
});

test("a body past a message's size is measured, so it can go to R2 instead", () => {
  const big: EffectMessage = { project: "p", id: 1, kind: "webhook", jurisdiction: null, body: hook({ body: "x".repeat(MESSAGE_MAX) }) };
  assert.ok(messageBytes(big) > MESSAGE_MAX);
  assert.ok(messageBytes({ ...big, body: hook() }) < 1000);
});

test("a model that was down is tried again; one that answered badly is the result", () => {
  assert.ok(modelRetryable("Claude unavailable (529: Overloaded)"));
  assert.ok(modelRetryable("Claude unavailable (network: fetch failed)"));
  assert.ok(modelRetryable("Workers AI unavailable (InferenceUpstreamError)"));
  assert.ok(!modelRetryable("Claude unavailable (401: invalid x-api-key)"));
  assert.ok(!modelRetryable("Claude's review wasn't valid JSON"));
  assert.ok(!modelRetryable("GLM 5.3 on Workers AI returned no verdict"));
});
