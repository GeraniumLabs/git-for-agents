// Inbox digests: projects push their part of people's inboxes to the registry, and the
// Worker reads a person's from there instead of asking every project on the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { DigestPusher, INBOX_MAX_BYTES, INBOX_TABLES, digestMayLeave, dropDigest, inboxOf, inboxView, putDigest, type InboxDigest } from "../src/inboxes.ts";

function fakeSql() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE projects (name TEXT PRIMARY KEY, description TEXT, created_at INTEGER, jurisdiction TEXT);");
  db.exec(INBOX_TABLES);
  return {
    db,
    exec(q: string, ...args: unknown[]) {
      const rows = db.prepare(q).all(...(args as any[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage & { db: DatabaseSync };
}

function digest(over: Partial<InboxDigest> = {}): InboxDigest {
  return {
    members: [{ identity: "github:ada", owner: true }, { identity: "github:bo", owner: false }],
    private: false, description: "d", displayName: null, archived: false,
    items: [
      { key: "approval:3", id: "a3", kind: "approval", text: "Approve #3", url: "/?project=p#change/3", youCan: null, detail: {} },
      { key: "stuck:4", id: "s4", kind: "stuck", text: "Stuck #4", url: "/?project=p#change/4", youCan: null, detail: {}, ownersOnly: true },
    ],
    stuck: { owners: 1, others: 2 },
    agentsActive: 3,
    lastLanding: { change: 2, title: "t", at: 5 },
    checks: null,
    ...over,
  };
}

test("an owner sees owners-only items, everyone else doesn't, and links get the origin", () => {
  const owner = inboxView(digest(), true, "https://mergery.dev");
  assert.deepEqual(owner.items.map((i) => i.id), ["a3", "s4"]);
  assert.equal(owner.items[0].url, "https://mergery.dev/?project=p#change/3");
  assert.ok(!("ownersOnly" in owner.items[1]));
  assert.equal(owner.summary.needsYou, 2);
  assert.equal(owner.summary.stuck, 1);
  const other = inboxView(digest(), false, "https://mergery.dev");
  assert.deepEqual(other.items.map((i) => i.id), ["a3"]);
  assert.equal(other.summary.needsYou, 1);
  assert.equal(other.summary.stuck, 2);
  assert.equal(other.owner, false);
});

test("the registry hands a person only the projects they belong to, and lists projects with no digest", () => {
  const sql = fakeSql();
  for (const n of ["p", "q", "r"]) sql.db.prepare("INSERT INTO projects (name, jurisdiction) VALUES (?, ?)").run(n, n === "r" ? "eu" : null);
  assert.equal(putDigest(sql, "p", digest(), 100), true);
  putDigest(sql, "q", digest({ members: [{ identity: "github:bo", owner: true }] }), 200);
  const ada = inboxOf(sql, "github:ada");
  assert.deepEqual(ada.digests.map((d) => [d.name, d.owner, d.at]), [["p", true, 100]]);
  assert.deepEqual(ada.missing, [{ name: "r", jurisdiction: "eu" }]);
  const bo = inboxOf(sql, "github:bo");
  assert.deepEqual(bo.digests.map((d) => [d.name, d.owner]), [["p", false], ["q", true]]);
  // A new push replaces who it's for: ada left p.
  putDigest(sql, "p", digest({ members: [{ identity: "github:bo", owner: false }] }), 300);
  assert.deepEqual(inboxOf(sql, "github:ada").digests, []);
  // A deleted project leaves nothing behind and isn't listed as missing.
  dropDigest(sql, "q");
  sql.db.prepare("DELETE FROM projects WHERE name = 'q'").run();
  assert.deepEqual(inboxOf(sql, "github:bo").digests.map((d) => d.name), ["p"]);
  assert.deepEqual(inboxOf(sql, "github:bo").missing.map((m) => m.name), ["r"]);
});

test("a digest too big to keep is dropped, so the Worker asks the project directly", () => {
  const sql = fakeSql();
  sql.db.prepare("INSERT INTO projects (name) VALUES ('p')").run();
  putDigest(sql, "p", digest());
  const big = digest({ description: "x".repeat(INBOX_MAX_BYTES) });
  assert.equal(putDigest(sql, "p", big), false);
  assert.deepEqual(inboxOf(sql, "github:ada").digests, []);
  assert.deepEqual(inboxOf(sql, "github:ada").missing.map((m) => m.name), ["p"]);
});

test("only projects with no jurisdiction send digests to the registry", () => {
  assert.equal(digestMayLeave(null), true);
  assert.equal(digestMayLeave("eu"), false);
  assert.equal(digestMayLeave("fedramp"), false);
});

test("a burst of changes is one push, an unchanged digest isn't sent again unless forced", async () => {
  let d = digest();
  const sent: InboxDigest[] = [];
  const timers: (() => void)[] = [];
  const p = new DigestPusher({ compute: () => d, send: async (x) => { sent.push(x); }, later: (fn) => { timers.push(fn); } });
  p.changed(); p.changed(); p.changed();
  assert.equal(timers.length, 1);
  timers.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 1);
  p.changed();
  timers.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 1, "same digest: nothing sent");
  await p.flush(true);
  assert.equal(sent.length, 2, "forced: sent to renew the registry's copy");
  d = digest({ agentsActive: 9 });
  await p.flush();
  assert.equal(sent.length, 3);
});

test("a failed push is tried again next time, and a project with nothing to send sends nothing", async () => {
  let fail = true, calls = 0;
  const p = new DigestPusher({ compute: () => digest(), send: async () => { calls++; if (fail) throw new Error("registry away"); }, later: () => {} });
  await assert.rejects(p.flush());
  fail = false;
  await p.flush();
  assert.equal(calls, 2);
  const none = new DigestPusher({ compute: () => null, send: async () => { throw new Error("never"); }, later: () => {} });
  await none.flush(true);
});
