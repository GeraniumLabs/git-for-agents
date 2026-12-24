// The outbox: side effects the project hands to the `loom-effects` Queue.
// Moved out of nothing: new in task 120. The consumer side is ../effects.ts.
//
// sendEffect() writes the job to the `effects` table and sends it to the Queue.
// The Worker makes the outside call and reports back (POST https://do/effects/<id>,
// see onReport), and the report is recorded where the old inline code recorded
// it. A job whose send failed is sent again by the alarm (sweepEffects). Without
// the EFFECTS binding the object runs the job itself, once, as it used to.
//
// Rows: status queued (waiting to be sent) -> sent -> done | failed (final) | dead
// (dead-letter queue); running for a job the object runs itself. Done rows lose
// their body and are pruned after a week.

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { onMirrorRun } from "./mirror";
import { applyAgentEval, applyAgentReview } from "./reviews";
import { type EffectBody, type EffectMessage, type EffectReport, Final, MESSAGE_MAX, Retry, effectKey, messageBytes, runEffect } from "../effects";

export const EFFECTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS effects (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT, body TEXT, r2 TEXT,
    status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, error TEXT,
    created_at INTEGER NOT NULL, sent_at INTEGER, done_at INTEGER);
  CREATE INDEX IF NOT EXISTS effects_open ON effects (status, kind, key);`;

/** A job whose send failed waits this long before the alarm sends it again. */
export const RESEND_MS = 60_000;
/** Finished jobs are kept this long, for Settings and for debugging. */
const KEEP_MS = 7 * 24 * 3600_000;
/** A mirror push that never reported counts as gone after this, and the next one may start. */
export const MIRROR_OUTSTANDING_MS = 30 * 60_000;

export function queued(co: Coord): boolean {
  return !!co.env.EFFECTS;
}

/**
 * Hand a side effect to the Queue (or, without one, run it here). `key`
 * names what it's for, so a later job can ask whether one is still on its way
 * ("remember:note:12", "mirror"). Returns the job's id.
 */
export function sendEffect(co: Coord, body: EffectBody, key: string | null = null): number {
  const now = Date.now();
  const id = co.sql.exec("INSERT INTO effects (kind, key, body, status, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
    body.kind, key, JSON.stringify(body), queued(co) ? "queued" : "running", now).one().id as number;
  co.waitUntil(queued(co) ? send(co, id, body) : runHere(co, id, body));
  return id;
}

/** Put a job on the Queue; a body past a message's size waits in R2. A failed send is tried again by the alarm. */
async function send(co: Coord, id: number, body: EffectBody) {
  const msg: EffectMessage = { project: co.project, id, kind: body.kind, jurisdiction: co.jurisdiction, body };
  try {
    if (messageBytes(msg) > MESSAGE_MAX) {
      const key = effectKey(co.project, id);
      await co.context.put(key, JSON.stringify(body));
      delete msg.body;
      msg.r2 = key;
      co.sql.exec("UPDATE effects SET r2 = ? WHERE id = ?", key, id);
    }
    await co.env.EFFECTS!.send(msg, { contentType: "json" });
    co.sql.exec("UPDATE effects SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'queued'", Date.now(), id);
  } catch (e: any) {
    console.error("effect send", body.kind, id, e);
    co.sql.exec("UPDATE effects SET sent_at = ?, error = ? WHERE id = ? AND status = 'queued'", Date.now(), `couldn't queue: ${String(e?.message ?? e).slice(0, 200)}`, id);
    await co.armAlarm(Date.now() + RESEND_MS);
  }
}

/** No Queue: run the job here, once, and record it the same way. */
async function runHere(co: Coord, id: number, body: EffectBody) {
  try {
    const result = await runEffect(co.env, co.project, co.jurisdiction, body, { trustEntry: async (local) => trustEntry(co, local) });
    await onReport(co, id, { ok: true, result, attempt: 1 });
  } catch (e: any) {
    const result = e instanceof Retry || e instanceof Final ? e.result : undefined;
    await onReport(co, id, { ok: false, error: String(e?.message ?? e).slice(0, 500), final: true, result, attempt: 1 });
  }
}

/** Whether a job for this key is still on its way. */
export function pending(co: Coord, kind: string, key: string, since = 0): boolean {
  return co.sql.exec("SELECT 1 FROM effects WHERE kind = ? AND key = ? AND status IN ('queued','sent','running') AND created_at > ? LIMIT 1", kind, key, since).toArray().length > 0;
}

/** For a queued retract: the Trust entry of a note, and whether its remember is still on the queue. */
export function trustEntry(co: Coord, local: string) {
  const entry = (co.sql.exec("SELECT entry FROM trust_links WHERE local = ?", local).toArray()[0]?.entry as string) ?? null;
  return { entry, pending: !entry && pending(co, "trust", `remember:${local}`) };
}

/** What the consumer said about one job: record it, then do what follows from it. */
export async function onReport(co: Coord, id: number, r: EffectReport) {
  const row = co.sql.exec("SELECT * FROM effects WHERE id = ?", id).toArray()[0];
  if (!row) return { ok: false, reason: "no such job" };
  // A message can arrive twice; a job already finished stays as it is.
  if (["done", "failed", "dead"].includes(row.status as string)) return { ok: true, already: row.status };
  const body = JSON.parse((row.body as string) ?? "null") as EffectBody | null;
  const now = Date.now();
  if (r.ok) co.sql.exec("UPDATE effects SET status = 'done', done_at = ?, tries = ?, error = NULL, body = NULL WHERE id = ?", now, r.attempt, id);
  else if (r.final) co.sql.exec("UPDATE effects SET status = ?, done_at = ?, tries = ?, error = ?, body = NULL WHERE id = ?", r.dead ? "dead" : "failed", now, r.attempt, r.error, id);
  else co.sql.exec("UPDATE effects SET tries = ?, error = ? WHERE id = ?", r.attempt, r.error, id);
  const finished = r.ok || r.final;
  if (finished && row.r2) co.waitUntil(co.context.delete(row.r2 as string).catch(() => {}));
  if (body) {
    try {
      await apply(co, body, r, finished);
    } catch (e) {
      console.error("effect apply", body.kind, id, e);
    }
  }
  return { ok: true };
}

/** Where each kind of job's outcome goes: the same places the inline code wrote it. */
async function apply(co: Coord, b: EffectBody, r: EffectReport, finished: boolean) {
  const result = r.result as any;
  switch (b.kind) {
    case "email":
      if (!r.ok && finished) console.error("email", b.to, r.error);
      return;
    case "webhook": {
      const delivery = result && typeof result === "object" && "at" in result ? result : { at: Date.now(), status: null, error: r.ok ? undefined : r.error };
      if (b.target === "standin") co.sql.exec("UPDATE standins SET last_delivery = ? WHERE id = ?", JSON.stringify({ ...delivery, items: b.items }), b.ref);
      else co.sql.exec("UPDATE runner_hooks SET last_delivery = ? WHERE id = ?", JSON.stringify({ ...delivery, kind: b.event, items: b.items }), b.ref);
      return;
    }
    case "trust": {
      const label = b.op === "merged" ? `merge of #${b.change}` : `${b.op === "retract" ? "retire " : ""}${b.local.replace(":", " ")}`;
      if (!r.ok) {
        console.error("trust", label, r.error);
        // Shown once the queue gives up, not on every try in between.
        if (finished) co.setMeta("trust_error", `${label}: ${r.error.slice(0, 300)}`);
        return;
      }
      co.setMeta("trust_error", null);
      if (b.op === "remember" && result?.entry) co.sql.exec("INSERT OR REPLACE INTO trust_links (local, entry) VALUES (?, ?)", b.local, result.entry);
      if (b.op === "merged") {
        const flagged: string[] = Array.isArray(result?.flagged) ? result.flagged : [];
        co.setMeta("trust_last_merge", JSON.stringify({ change: b.change, commit: b.commit, stale: flagged.length }));
        if (flagged.length) co.sql.exec("UPDATE trust_links SET status = 'stale', note = ? WHERE entry IN (SELECT value FROM json_each(?))", `#${b.change}`, JSON.stringify(flagged));
      }
      return;
    }
    case "mirror":
      return onMirrorRun(co, b, r, finished);
    case "review":
      if (finished) return applyAgentReview(co, b.change, b.head, r.ok ? result : { ok: false, reason: r.error });
      return;
    case "eval":
      if (finished) return applyAgentEval(co, b.run, b.name, b.change, b.head, r.ok ? result : { ok: false, reason: r.error });
      return;
  }
}

/**
 * The alarm's turn: send again what didn't reach the Queue, and prune old
 * finished jobs. Returns when to look again (null: nothing waits). A send that
 * fails again moves sent_at on, so this never spins.
 */
export async function sweepEffects(co: Coord): Promise<number | null> {
  const now = Date.now();
  co.sql.exec("DELETE FROM effects WHERE status IN ('done','failed','dead') AND done_at < ?", now - KEEP_MS);
  // Run here by an object that was stopped partway: they'd never finish.
  co.sql.exec("UPDATE effects SET status = 'failed', done_at = ?, error = 'stopped before it finished', body = NULL WHERE status = 'running' AND created_at < ?", now, now - 15 * 60_000);
  if (!queued(co)) return null;
  const due = co.sql.exec("SELECT id, body FROM effects WHERE status = 'queued' AND COALESCE(sent_at, created_at) <= ? ORDER BY id LIMIT 50", now - RESEND_MS).toArray();
  for (const row of due) {
    const body = JSON.parse((row.body as string) ?? "null") as EffectBody | null;
    if (!body) { co.sql.exec("UPDATE effects SET status = 'failed', done_at = ?, error = 'no body to send' WHERE id = ?", now, row.id); continue; }
    co.sql.exec("UPDATE effects SET sent_at = ? WHERE id = ?", now, row.id);
    await send(co, row.id as number, body);
  }
  const next = co.sql.exec("SELECT MIN(COALESCE(sent_at, created_at)) AS t FROM effects WHERE status = 'queued'").one().t as number | null;
  return next == null ? null : Math.max(next + RESEND_MS, now + 1000);
}

/** For people in Settings: whether side effects go through the Queue, what waits, and what failed lately. */
export function effectsStatus(co: Coord, actor: Agent) {
  void actor;
  const counts = Object.fromEntries(co.sql.exec("SELECT status, COUNT(*) AS n FROM effects GROUP BY status").toArray().map((r) => [r.status as string, r.n as number]));
  const failed = co.sql.exec("SELECT id, kind, key, status, tries, error, created_at, done_at FROM effects WHERE status IN ('failed','dead') ORDER BY id DESC LIMIT 20").toArray()
    .map((r) => ({ id: r.id, kind: r.kind, key: r.key, status: r.status, tries: r.tries, error: r.error, createdAt: r.created_at, doneAt: r.done_at }));
  const waiting = co.sql.exec("SELECT id, kind, key, status, tries, error, created_at FROM effects WHERE status IN ('queued','sent','running') ORDER BY id LIMIT 20").toArray()
    .map((r) => ({ id: r.id, kind: r.kind, key: r.key, status: r.status, tries: r.tries, lastError: r.error, createdAt: r.created_at }));
  return { queue: queued(co), counts, waiting, failed };
}
