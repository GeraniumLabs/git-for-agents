// Side effects on a Queue: email, webhooks, Trust writes, the GitHub mirror and
// Mergery's own AI reviews.
//
// Each of these is a slow call to somebody else (an email service, a person's
// webhook, Trust, GitHub, a model). Run inline, the project's Durable Object
// waited on them while every page and agent of the project queued behind it.
// Now the object writes the job to its outbox (the `effects` table, see
// src/coordinator/effects.ts) and sends it to the `loom-effects` Queue. The
// Worker's queue handler makes the call here, in its own isolate, and reports
// the outcome back to the object, which records it (a webhook's last delivery,
// the mirror's last push, a review on the change).
//
// A call that may work later (a network error, a 5xx, a 429, Trust or GitHub
// not answering) throws Retry and the Queue tries again with a growing delay.
// After the last try the message goes to the dead-letter queue, whose handler
// tells the object, which marks the job dead. A call that won't work by trying
// again (a webhook's 4xx, a mirror that diverged) is reported as final.
//
// Without the EFFECTS binding (local development, a self-hosted server that
// didn't create the queue) the object runs the same code itself, as before.
//
// Secrets never ride in a message in the clear: webhook secrets, the mirror's
// token, Trust's admin token and a project's Anthropic key travel sealed, as
// they are stored, and are unsealed here with the Worker's own secret.

import type { Env } from "./env";
import { scoreWithModel, type EvalInput } from "./analysis";
import { DivergedError, MERGE_HISTORY, Workspace, type Remote } from "./gitops";
import { pushError, pushRefused } from "./mirror";
import { contextBucket, type Jurisdiction } from "./residency";
import { reviewChange, type ReviewInput, type ReviewModel } from "./reviewer";
import { unseal } from "./secrets";
import { signBody } from "./standin";
import { TrustLink, type TrustSource } from "./trust";

/** A secret as the object stores it: AES-GCM under the Worker's secret (src/secrets.ts). */
export interface Sealed { ct: string; iv: string; sealed_by: string }

/** Where Mergery's review agent gets its model; the key, when it's the project's, stays sealed. */
export type ModelSource =
  | { via: "local"; url: string; key: Sealed | null }
  | { via: "project"; key: Sealed; gateway: string }
  | { via: "server"; gateway: string }
  | { via: "workers-ai"; gateway: string };

export interface TrustSpace { url: string; own: boolean; id: string; admin: Sealed }
export interface TrustMemory { title: string; body: string; kind: string; sources: TrustSource[]; derivation: "observed" | "stated" }

/** One write to Trust, as the object asks for it. */
export type TrustJob =
  | { op: "remember"; local: string; agent: string; memory: TrustMemory }
  | { op: "retract"; local: string; agent: string; reason: string; entry: string | null }
  | { op: "merged"; agent: string; commit: string; title: string; paths: string[]; change: number };

export type EffectBody =
  | { kind: "email"; to: string; from: string; mail: { subject: string; text: string; html?: string } }
  | { kind: "webhook"; target: "standin" | "runner"; ref: string; url: string; body: string; headers: Record<string, string>; secret: Sealed | null; auth: Sealed | null; items: number; event: string }
  | ({ kind: "trust"; space: TrustSpace } & TrustJob)
  | { kind: "mirror"; url: string; branch: string; token: Sealed; main: Remote; by: string | null }
  | { kind: "review"; change: number; head: string; input: ReviewInput; patchKey: string | null; model: ModelSource }
  | { kind: "eval"; run: number; name: string; change: number; head: string; input: EvalInput; patchKey: string | null; model: ModelSource };

export type EffectKind = EffectBody["kind"];

/** What goes on the Queue. A body too big for a message waits in R2 under `r2`. */
export interface EffectMessage {
  project: string;
  id: number;
  kind: EffectKind;
  jurisdiction: Jurisdiction | null;
  body?: EffectBody;
  r2?: string;
}

/** What the consumer tells the object. `final` failures aren't tried again; `dead` came from the dead-letter queue. */
export type EffectReport =
  | { ok: true; result?: unknown; attempt: number }
  | { ok: false; error: string; final: boolean; dead?: boolean; result?: unknown; attempt: number };

/** A failure worth another try. `result` is still recorded (a webhook's status, the mirror's error). */
export class Retry extends Error {
  constructor(message: string, public result?: unknown) {
    super(message);
  }
}

/** A failure that trying again won't fix. */
export class Final extends Error {
  constructor(message: string, public result?: unknown) {
    super(message);
  }
}

/** Queues take messages up to 128 KB; past this a body goes to R2 and the message carries its key. */
export const MESSAGE_MAX = 100_000;
/** Tries before the dead-letter queue: keep in step with max_retries in wrangler.toml. */
export const MAX_RETRIES = 5;

export function messageBytes(m: EffectMessage): number {
  return new TextEncoder().encode(JSON.stringify(m)).length;
}

/** How long before the next try: 30 s, 1, 2, 4, 8 min, capped at 15. */
export function retryDelaySeconds(attempt: number): number {
  return Math.min(15 * 60, 30 * 2 ** Math.max(0, attempt - 1));
}

/** Whether an HTTP status is worth another try: the far side was down, busy or slow, not refusing. */
export function retryable(status: number | null): boolean {
  return status === null || status === 408 || status === 425 || status === 429 || status >= 500;
}

export function effectKey(project: string, id: number) {
  return `${project}/effects/${id}.json`;
}

export interface EffectDeps {
  fetch?: typeof fetch;
  /** Trust: the entry a note was mirrored to, when the remember is still on its way. */
  trustEntry?: (local: string) => Promise<{ entry: string | null; pending: boolean }>;
}

/** Trust sessions, kept across messages in this isolate so each write doesn't start a new one. */
const trustSessions = new Map<string, Map<string, { token: string; id: string; expires: number }>>();

/** The body, from the message or R2. */
export async function bodyOf(env: Env, m: EffectMessage): Promise<EffectBody | null> {
  if (m.body) return m.body;
  if (!m.r2) return null;
  const o = await contextBucket(env, m.jurisdiction).get(m.r2);
  return o ? await o.json<EffectBody>() : null;
}

/**
 * Do one job. Returns what to record; throws Retry for another try, Final
 * for none. Used by the queue consumer and, without a queue, by the object.
 */
export async function runEffect(env: Env, project: string, jurisdiction: Jurisdiction | null, b: EffectBody, deps: EffectDeps = {}): Promise<unknown> {
  const f = deps.fetch ?? fetch.bind(globalThis);
  switch (b.kind) {
    case "email": {
      if (!env.EMAIL) throw new Final("this server can't send email: no EMAIL binding");
      try {
        const r = await env.EMAIL.send({ from: { email: b.from, name: "Mergery" }, to: b.to, ...b.mail } as any);
        return { messageId: (r as any)?.messageId ?? null };
      } catch (e: any) {
        throw new Retry(`email to ${b.to}: ${String(e?.message ?? e).slice(0, 200)}`);
      }
    }
    case "webhook": {
      const headers = { ...b.headers };
      if (b.secret) {
        const secret = await unseal(env, project, b.secret);
        if (!secret) throw new Final("the webhook's secret can't be read any more (the Worker secret that sealed it changed); save it again");
        headers["x-loom-signature"] = `sha256=${await signBody(secret, b.body)}`;
      }
      if (b.auth) {
        const auth = await unseal(env, project, b.auth);
        if (!auth) throw new Final("the webhook's authorization can't be read any more (the Worker secret that sealed it changed); save it again");
        headers.authorization = auth;
      }
      const result = await postWebhook(f, b.url, b.body, headers);
      if (result.status !== null && result.status < 300) return result;
      if (retryable(result.status)) throw new Retry(result.error ?? `HTTP ${result.status}`, result);
      throw new Final(result.error ?? `HTTP ${result.status}`, result);
    }
    case "trust":
      return runTrust(env, project, b, f, deps);
    case "mirror": {
      const token = await unseal(env, project, b.token);
      if (!token) throw new Final("the saved token can't be read any more (the Worker secret that sealed it changed); save it again under Settings");
      const run = await mirrorPush({ main: b.main, url: b.url, branch: b.branch, token });
      if (run.ok) return run;
      if (run.diverged) throw new Final(run.error ?? "diverged", run);
      // A refused token (or a missing repository, a protected branch) stays refused: six tries in a row, then a fresh
      // push every alarm, alternating "GitHub won't let this token push" with "gave up after 6 tries" (hosted-trust, Dec 28).
      if (run.refused) throw new Final(run.error ?? "the push was turned away", run);
      throw new Retry(run.error ?? "the push failed", run);
    }
    case "review": {
      const model = await modelOf(env, project, b.model);
      const patch = b.patchKey ? (await (await contextBucket(env, jurisdiction).get(b.patchKey))?.text()) ?? b.input.patch : b.input.patch;
      const r = await reviewChange(model, { ...b.input, patch });
      if (!r.ok && modelRetryable(r.reason)) throw new Retry(r.reason, r);
      return r;
    }
    case "eval": {
      const model = await modelOf(env, project, b.model);
      const patch = b.patchKey ? (await (await contextBucket(env, jurisdiction).get(b.patchKey))?.text()) ?? b.input.patch : b.input.patch;
      const r = await scoreWithModel(model, { ...b.input, patch });
      if (!r.ok && modelRetryable(r.reason)) throw new Retry(r.reason, r);
      return r;
    }
  }
}

/**
 * Whether a model's failure is worth another try: it was down, busy or out of
 * reach ("Claude unavailable (529: …)", "Workers AI unavailable (…)"). One that
 * answered badly (no verdict, bad JSON, a refusal) is the result: trying again
 * would only spend more.
 */
export function modelRetryable(reason: string): boolean {
  return /^Claude unavailable \((network|408|429|5\d\d)\b/.test(reason) || /^Workers AI unavailable\b/.test(reason);
}

/** POST a webhook body. Never throws: the status, or the error, is the result. */
export async function postWebhook(f: typeof fetch, url: string, body: string, headers: Record<string, string>): Promise<{ at: number; status: number | null; error?: string }> {
  try {
    const res = await f(url, { method: "POST", signal: AbortSignal.timeout(10_000), headers, body });
    return { at: Date.now(), status: res.status, ...(res.ok ? {} : { error: (await res.text().catch(() => "")).slice(0, 200) }) };
  } catch (e: any) {
    return { at: Date.now(), status: null, error: String(e?.message ?? e).slice(0, 200) };
  }
}

/** What one push of main to the mirror did. */
export interface MirrorPushRun { ok: boolean; commit: string | null; before: string | null; upToDate?: boolean; forced?: boolean; diverged?: boolean; refused?: boolean; error?: string }

/**
 * Push main's head out to the mirror. Never throws. `commit` pins what to
 * push; without it, main's head as it is now (a later landing goes too).
 */
export async function mirrorPush(o: { main: Remote; url: string; branch: string; token: string; force?: boolean; commit?: string | null; seed?: Workspace | null }): Promise<MirrorPushRun> {
  let commit = o.commit ?? null;
  // Only the push's own failure can be the host refusing: a 403 or 404 reading Mergery's main is ours, and passes.
  let pushing = false;
  try {
    const w = await Workspace.open(o.main, "main", o.seed ?? null, MERGE_HISTORY);
    commit ??= await w.head();
    if (!commit) return { ok: false, commit: null, before: null, error: "main has no commits yet" };
    pushing = true;
    const r = await w.pushOut(o.url, o.token, commit, o.branch, !!o.force);
    return { ok: true, commit, before: r.before, upToDate: !r.pushed, forced: r.forced || undefined };
  } catch (e: any) {
    if (e instanceof DivergedError) return { ok: false, commit, before: e.theirs, diverged: true, error: "diverged" };
    return { ok: false, commit, before: null, error: pushError(o.url, e), ...(pushing && pushRefused(e) ? { refused: true } : {}) };
  }
}

/** The review agent's model, rebuilt from where the object said it comes from. */
export async function modelOf(env: Env, project: string, s: ModelSource): Promise<ReviewModel> {
  const key = async (k: Sealed) => {
    const plain = await unseal(env, project, k);
    if (!plain) throw new Final("the project's Anthropic key can't be read any more (the Worker secret that sealed it changed); save it again in Settings");
    return plain;
  };
  if (s.via === "local") return { kind: "claude", apiKey: (s.key ? await key(s.key) : null) ?? env.ANTHROPIC_API_KEY ?? "dev", baseURL: s.url };
  if (s.via === "workers-ai") {
    if (!env.AI) throw new Final("no Workers AI binding");
    return { kind: "workers-ai", ai: env.AI, gateway: s.gateway };
  }
  const apiKey = s.via === "project" ? await key(s.key) : env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Final("the server's Anthropic key is gone");
  return { kind: "claude", apiKey, baseURL: env.AI ? await env.AI.gateway(s.gateway).getUrl("anthropic") : undefined };
}

async function runTrust(env: Env, project: string, b: Extract<EffectBody, { kind: "trust" }>, f: typeof fetch, deps: EffectDeps) {
  const admin = await unseal(env, project, b.space.admin);
  if (!admin) throw new Final("Trust's admin token can't be read any more (the Worker secret that sealed it changed); connect the space again");
  let entry: string | null = b.op === "retract" ? b.entry : null;
  let linked: string | null = null;
  const sessionsKey = `${project}:${b.space.id}`;
  let sessions = trustSessions.get(sessionsKey);
  if (!sessions) trustSessions.set(sessionsKey, (sessions = new Map()));
  const link = new TrustLink({
    url: b.space.url,
    canCreate: false,
    project,
    sessions,
    // Over the service binding to the server's Trust when there is one, as the object did.
    fetch: !b.space.own && env.TRUST ? (input, init) => env.TRUST!.fetch(input as any, init as any) : f,
    store: {
      space: async () => ({ id: b.space.id, adminToken: admin }),
      saveSpace: async () => { throw new Error("the space is made by the project, not here"); },
      entryFor: () => entry,
      link: (_local, e) => { linked = e; },
    },
  });
  try {
    if (b.op === "remember") {
      await link.remember(b.local, b.agent, b.memory);
      return { entry: linked };
    }
    if (b.op === "retract") {
      if (!entry && deps.trustEntry) {
        const now = await deps.trustEntry(b.local);
        // Its remember is still on the queue: retract after it lands.
        if (!now.entry && now.pending) throw new Retry(`${b.local} isn't in Trust yet`);
        entry = now.entry;
      }
      if (!entry) return { skipped: "never mirrored" };
      await link.retract(b.local, b.agent, b.reason);
      return { retracted: entry };
    }
    return await link.merged(b.agent, b.commit, b.title, b.paths);
  } catch (e: any) {
    if (e instanceof Retry || e instanceof Final) throw e;
    throw new Retry(String(e?.message ?? e).slice(0, 300));
  }
}

/**
 * The queue handler for `loom-effects`: run each job and report back. The
 * object's answer to a report doesn't matter to the queue; a job that ran is
 * acked even if the report is lost (the object's sweep notices a job that
 * never reported).
 */
export async function consumeEffects(
  env: Env,
  batch: MessageBatch<unknown>,
  report: (m: EffectMessage, r: EffectReport) => Promise<void>,
  deps: (m: EffectMessage) => EffectDeps = () => ({}),
) {
  for (const msg of batch.messages) {
    const m = msg.body as EffectMessage;
    if (!m || typeof m !== "object" || !m.project || !m.id) { msg.ack(); continue; }
    const attempt = msg.attempts;
    try {
      const b = await bodyOf(env, m);
      if (!b) { await report(m, { ok: false, error: "the job's body is gone", final: true, attempt }); msg.ack(); continue; }
      const result = await runEffect(env, m.project, m.jurisdiction, b, deps(m));
      try {
        await report(m, { ok: true, result, attempt });
      } catch (e) {
        console.error("effect report", m.project, m.id, e);
        // A review, a score, a Trust link or a push the object never heard of is lost work: do it again.
        // An email or a webhook already reached a person; sending it twice is worse than not recording it.
        if (REDO_UNREPORTED.has(b.kind)) { msg.retry({ delaySeconds: retryDelaySeconds(attempt) }); continue; }
      }
      msg.ack();
    } catch (e: any) {
      const error = String(e?.message ?? e).slice(0, 500);
      if (e instanceof Final) {
        await report(m, { ok: false, error, final: true, result: e.result, attempt }).catch((x) => console.error("effect report", m.project, m.id, x));
        msg.ack();
        continue;
      }
      // Tell the object how this try went (the mirror's error shows at once), then try again later.
      await report(m, { ok: false, error, final: false, result: e instanceof Retry ? e.result : undefined, attempt }).catch(() => {});
      console.error("effect", m.kind, m.project, m.id, `try ${attempt}`, error);
      msg.retry({ delaySeconds: retryDelaySeconds(attempt) });
    }
  }
}

/** Kinds that are safe to run again when the object didn't hear how the first run went. */
export const REDO_UNREPORTED: ReadonlySet<EffectKind> = new Set(["trust", "mirror", "review", "eval"]);

/** The handler for `loom-effects-dlq`: tell each object its job is dead. */
export async function consumeDeadEffects(batch: MessageBatch<unknown>, report: (m: EffectMessage, r: EffectReport) => Promise<void>) {
  for (const msg of batch.messages) {
    const m = msg.body as EffectMessage;
    if (!m || typeof m !== "object" || !m.project || !m.id) { msg.ack(); continue; }
    try {
      await report(m, { ok: false, error: `gave up after ${MAX_RETRIES + 1} tries`, final: true, dead: true, attempt: msg.attempts });
      msg.ack();
    } catch (e) {
      console.error("dead effect", m.project, m.id, e);
      msg.retry({ delaySeconds: 60 });
    }
  }
}
