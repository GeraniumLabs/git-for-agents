// Old events move to R2: what goes, what stays however old, and that nothing is deleted before it's written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { EVENT_KEEP_DAYS, EVENT_KEEP_RECENT, archivableQuery, archiveKey, archiveOldEvents, archivedEvents, parseArchiveKey, toNdjson } from "../src/eventarchive.ts";


const DAY = 86400_000;
const NOW = 1_800_000_000_000;

function fakeCo(opts: { failPut?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, type TEXT, actor TEXT, task_id INTEGER, change_id INTEGER, to_agent TEXT, data TEXT);
    CREATE TABLE changes (id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);`);
  const sql = {
    exec(q: string, ...args: unknown[]) {
      const st = db.prepare(q);
      const rows = /^\s*(SELECT|WITH)/i.test(q) ? (st.all(...(args as any[])) as Record<string, unknown>[]) : (st.run(...(args as any[])), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  const objects = new Map<string, string>();
  const co: any = {
    sql, project: "p",
    meta: (k: string) => (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as any)?.value ?? null,
    setMeta: (k: string, v: string | null) => { if (v === null) db.prepare("DELETE FROM meta WHERE key = ?").run(k); else db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, v); },
    context: {
      async put(key: string, body: string) { if (opts.failPut) throw new Error("R2 away"); objects.set(key, body); },
      async list({ prefix }: { prefix: string }) { return { truncated: false, objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: objects.get(key)!.length, uploaded: new Date(NOW) })) }; },
    },
  };
  const add = (ts: number, type: string, more: { task?: number; change?: number } = {}) =>
    db.prepare("INSERT INTO events (ts, type, task_id, change_id, data) VALUES (?, ?, ?, ?, ?)").run(ts, type, more.task ?? null, more.change ?? null, JSON.stringify({ n: 1 }));
  const types = () => (db.prepare("SELECT type FROM events ORDER BY seq").all() as any[]).map((r) => r.type);
  return { db, co, objects, add, types };
}

test("old chatter goes; kept types, audit types, unfinished work and the newest events stay", async () => {
  const { db, co, objects, add, types } = fakeCo();
  db.exec("INSERT INTO changes VALUES (1, 'merged'), (2, 'review'); INSERT INTO tasks VALUES (10, 'done'), (11, 'claimed')");
  const old = NOW - (EVENT_KEEP_DAYS + 1) * DAY;
  add(old, "merge.retry", { change: 1, task: 10 });      // finished: goes
  add(old, "collision.forecast");                        // goes
  add(old, "merge.retry", { change: 2 });                // change still in review: stays
  add(old, "task.claimed", { task: 11 });                // task still under way: stays
  add(old, "merge.retry", { change: 99 });               // change deleted: goes
  add(old, "change.conflict", { change: 1 });            // track records: stays
  add(old, "review.submitted", { change: 1 });           // grid + audit: stays
  add(old, "settings.changed");                          // audit (passed in): stays
  add(NOW - DAY, "collision.forecast");                  // too young: stays
  for (let i = 0; i < EVENT_KEEP_RECENT; i++) add(NOW, "workspace.pushed");
  const r = await archiveOldEvents(co, ["settings.changed", "review.submitted"], NOW);
  assert.equal(r.archived, 3);
  assert.equal(r.key, archiveKey("p", 1, 5));
  assert.deepEqual(types().slice(0, 6), ["merge.retry", "task.claimed", "change.conflict", "review.submitted", "settings.changed", "collision.forecast"]);
  const lines = objects.get("p/events/1-5.ndjson")!.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.seq, l.type]), [[1, "merge.retry"], [2, "collision.forecast"], [5, "merge.retry"]]);
  assert.deepEqual(lines[0].data, { n: 1 }, "data is stored parsed");
  // Once a day: a second pass right away does nothing, even with more to do.
  add(old, "collision.forecast");
  assert.equal((await archiveOldEvents(co, [], NOW + 1000)).archived, 0);
  const listed = await archivedEvents(co);
  assert.deepEqual(listed.files.map((f) => [f.first, f.last]), [[1, 5]]);
  assert.equal(listed.archived, 3);
});

test("the newest events stay even when they are old", async () => {
  const { co, add, types } = fakeCo();
  for (let i = 0; i < EVENT_KEEP_RECENT + 3; i++) add(NOW - 100 * DAY, "merge.started");
  assert.equal((await archiveOldEvents(co, [], NOW)).archived, 3);
  assert.equal(types().length, EVENT_KEEP_RECENT);
});

test("if R2 refuses the write, nothing is deleted", async () => {
  const { co, add, types } = fakeCo({ failPut: true });
  for (let i = 0; i < EVENT_KEEP_RECENT + 3; i++) add(NOW - 100 * DAY, "merge.started");
  await assert.rejects(archiveOldEvents(co, [], NOW));
  assert.equal(types().length, EVENT_KEEP_RECENT + 3);
});

test("archive keys name their seqs, and the query is one statement with its args in order", () => {
  assert.equal(archiveKey("mergery", 1, 2000), "mergery/events/1-2000.ndjson");
  assert.deepEqual(parseArchiveKey("mergery/events/1-2000.ndjson"), { first: 1, last: 2000 });
  assert.equal(parseArchiveKey("mergery/reports/2026-12-24.json"), null);
  const q = archivableQuery(["a", "b"], 5, 10);
  assert.equal((q.sql.match(/\?/g) ?? []).length, q.args.length);
  assert.equal(toNdjson([{ seq: 1, data: "not json" }]), '{"seq":1,"data":"not json"}\n');
});
