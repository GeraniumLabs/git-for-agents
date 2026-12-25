// Asks waiting on an agent (consults, proposals, disputes, discussions to it),
// and the overlap advice declare_intent gives. Dec 2026: in 6,000 events agents
// never consulted or proposed; the advice contradicted the instructions and an
// ask reached its agent only if it happened to be long-polling.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ASK_TTL, anyOpenAsks, askHeader, askTodo, asksFor } from "../src/asks.ts";
import { forecastNext, intentNext, overlapAdvice, pendingNext } from "../src/overlaps.ts";

function fakeSql() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE threads (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL DEFAULT 'discussion', task_id INTEGER, change_id INTEGER,
             title TEXT, created_by TEXT, to_agent TEXT, status TEXT DEFAULT 'open', terms TEXT, created_at INTEGER);
           CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER, author TEXT, body TEXT, created_at INTEGER);`);
  const sql = {
    exec(q: string, ...args: unknown[]) {
      const rows = db.prepare(q).all(...(args as any[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  let clock = 1_000_000;
  const thread = (kind: string, from: string, to: string | null, title: string, terms?: unknown, at = clock++) => {
    const id = (db.prepare("INSERT INTO threads (kind, title, created_by, to_agent, terms, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .get(kind, title, from, to, terms ? JSON.stringify(terms) : null, at) as any).id as number;
    db.prepare("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)").run(id, from, title, at);
    return id;
  };
  const reply = (id: number, author: string) => db.prepare("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, 'r', ?)").run(id, author, clock++);
  const close = (id: number) => db.prepare("UPDATE threads SET status = 'resolved' WHERE id = ?").run(id);
  return { sql, thread, reply, close, now: () => clock };
}

const names = (id: string) => id.replace(/-\w+$/, "");

test("a consult waits on the agent asked until it replies, and comes back when the asker follows up", () => {
  const f = fakeSql();
  const t = f.thread("discussion", "fen-1", "ada-1", "Consult: why is the lock taken before the read?");
  let asks = asksFor(f.sql, "ada-1", names, f.now());
  assert.equal(asks.length, 1);
  assert.equal(asks[0].kind, "consult");
  assert.equal(asks[0].from, "fen");
  assert.match(askTodo(asks[0]), /^fen consulted you \(thread #1: "Consult: why is the lock/);
  assert.match(asks[0].next, /^reply_thread 1/);
  assert.deepEqual(asksFor(f.sql, "fen-1", names, f.now()), [], "the asker isn't waiting on itself");
  f.reply(t, "ada-1");
  assert.deepEqual(asksFor(f.sql, "ada-1", names, f.now()), [], "answered");
  f.reply(t, "fen-1");
  assert.equal(asksFor(f.sql, "ada-1", names, f.now()).length, 1, "a follow-up question waits on ada again");
  f.close(t);
  assert.deepEqual(asksFor(f.sql, "ada-1", names, f.now()), []);
});

test("a proposal waits until answered; a dispute until the other side states its position", () => {
  const f = fakeSql();
  f.thread("proposal", "bo-1", "ada-1", "Order: task #4 lands first, then #7");
  const d = f.thread("dispute", "bo-1", "humans", "Dispute: keep the cache?", { parties: ["bo-1", "ada-1"], positions: { "bo-1": "drop it" } });
  const asks = asksFor(f.sql, "ada-1", names, f.now());
  assert.deepEqual(asks.map((a) => a.kind), ["proposal", "dispute"]);
  assert.match(asks[0].next, /^answer_proposal 1/);
  assert.match(asks[1].next, new RegExp(`^state_position ${d}`));
  assert.deepEqual(asksFor(f.sql, "bo-1", names, f.now()), [], "bo already stated its position");
});

test("old asks stop chasing; review threads and questions for people aren't asks", () => {
  const f = fakeSql();
  f.thread("discussion", "fen-1", "ada-1", "Consult: stale", undefined, 1);
  f.thread("review", "rev-1", "ada-1", "nit: rename");
  f.thread("question", "ada-1", "humans", "Which DB?");
  assert.deepEqual(asksFor(f.sql, "ada-1", names, 1 + ASK_TTL + 1), []);
  assert.equal(anyOpenAsks(f.sql, 1 + ASK_TTL + 1), false);
  f.thread("discussion", "fen-1", "ada-1", "Consult: fresh");
  assert.equal(anyOpenAsks(f.sql, f.now()), true);
});

test("the header carries the oldest three, short, and decodes to what the MCP notice prints", () => {
  const f = fakeSql();
  for (let i = 0; i < 5; i++) f.thread("discussion", `a${i}-1`, "ada-1", `Consult: q${i} ${"x".repeat(200)}`);
  const decoded = JSON.parse(decodeURIComponent(askHeader(asksFor(f.sql, "ada-1", names, f.now()))));
  assert.equal(decoded.length, 3);
  assert.equal(decoded[0].from, "a0");
  assert.ok(decoded[0].title.length <= 120);
});

test("many agents at once: each sees only the asks addressed to it, and the lookup stays cheap", () => {
  const f = fakeSql();
  const AGENTS = 200, ASKS = 2000;
  const want = new Map<string, number>();
  for (let i = 0; i < ASKS; i++) {
    const from = `ag${i % AGENTS}-1`, to = `ag${(i * 7 + 3) % AGENTS}-1`;
    if (from === to) continue;
    const id = f.thread(i % 5 === 0 ? "proposal" : "discussion", from, to, `Consult: ${i}`);
    if (i % 3 === 0 && i % 5 !== 0) f.reply(id, to); // answered
    else want.set(to, (want.get(to) ?? 0) + 1);
  }
  const start = performance.now();
  let total = 0;
  for (let a = 0; a < AGENTS; a++) {
    const id = `ag${a}-1`;
    const asks = asksFor(f.sql, id, names, f.now());
    assert.equal(asks.length, want.get(id) ?? 0, id);
    total += asks.length;
  }
  const perAgent = (performance.now() - start) / AGENTS;
  assert.equal(total, [...want.values()].reduce((x, y) => x + y, 0));
  assert.ok(perAgent < 20, `asksFor took ${perAgent.toFixed(1)} ms per agent`);
});

test("every overlap gets a next step an agent can take alone, and the advice no longer says 'message them' for all", () => {
  const o = { intent: 1, agent: "bo-1", agentName: "bo", task: 7, description: "", paths: ["src/coordinator.ts"] };
  const p = { change: 12, agent: "cy-1", agentName: "cy", title: "Faster reads", files: ["src/coordinator.ts", "src/a.ts", "src/b.ts", "src/c.ts"] };
  assert.match(intentNext(o), /^bo \(task #7\) plans to touch src\/coordinator\.ts too\. Usually nothing to do/);
  assert.match(intentNext(o), /propose an order/);
  assert.match(pendingNext(p), /stack on it \(submit_change with baseChangeId 12\)/);
  assert.match(pendingNext(p), /src\/coordinator\.ts, src\/a\.ts, src\/b\.ts and 1 more/);
  assert.match(forecastNext("ada", o.paths), /^ada will also touch src\/coordinator\.ts\. Nothing to do unless/);
  assert.equal(overlapAdvice([], []), "Clear: no one else has declared these paths.");
  const advice = overlapAdvice([o], [p]);
  assert.match(advice, /^1 change in flight already edits these paths: stack on one you build on/);
  assert.match(advice, /1 other agent plans to touch them: usually nothing to do/);
  assert.doesNotMatch(advice, /to split the work/);
});
