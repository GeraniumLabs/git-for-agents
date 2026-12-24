// Cached git reads: /commits and /files answers are kept under the commits they read, so a repeat
// view is a SQL read, and pushes, landings and deleted workspaces drop what they made unused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { READ_CACHE_MAX_BYTES, READ_CACHE_TABLE, ReadCache, readKey } from "../src/readcache.ts";

/** Enough of a Durable Object's SqlStorage over node:sqlite. */
function fakeSql() {
  const db = new DatabaseSync(":memory:");
  db.exec(READ_CACHE_TABLE);
  return {
    exec(q: string, ...args: unknown[]) {
      const rows = db.prepare(q).all(...(args as any[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
}

function counter<T>(value: T) {
  const f = async () => {
    f.calls++;
    return value;
  };
  f.calls = 0;
  return f;
}

test("a second read with the same heads is served from the cache without computing", async () => {
  const c = new ReadCache(fakeSql());
  const compute = counter({ commits: [{ oid: "a1" }] });
  const key = readKey("head1", "main1", 50);
  assert.deepEqual(await c.through("ws-1", "commits", key, compute), { commits: [{ oid: "a1" }] });
  assert.deepEqual(await c.through("ws-1", "commits", key, compute), { commits: [{ oid: "a1" }] });
  assert.equal(compute.calls, 1);
  // Another limit, another kind or another repo is its own entry.
  await c.through("ws-1", "commits", readKey("head1", "main1", 20), compute);
  await c.through("ws-1", "files", readKey("head1"), compute);
  await c.through("ws-2", "commits", key, compute);
  assert.equal(compute.calls, 4);
});

test("a new workspace head or a new main misses, so a push can't serve an old list", async () => {
  const c = new ReadCache(fakeSql());
  const compute = counter(["a.ts"]);
  await c.through("ws-1", "commits", readKey("head1", "main1", 50), compute);
  await c.through("ws-1", "commits", readKey("head2", "main1", 50), compute);
  await c.through("ws-1", "commits", readKey("head2", "main2", 50), compute);
  assert.equal(compute.calls, 3);
});

test("with no head (Artifacts couldn't say) nothing is cached", async () => {
  const c = new ReadCache(fakeSql());
  const compute = counter([1]);
  assert.equal(readKey(null, "main1", 50), null);
  await c.through("ws-1", "commits", readKey(null, "main1", 50), compute);
  await c.through("ws-1", "commits", readKey(null, "main1", 50), compute);
  assert.equal(compute.calls, 2);
});

test("a push drops the workspace's entries and leaves other repos alone", async () => {
  const c = new ReadCache(fakeSql());
  c.put("ws-1", "commits", "h:m:50", [1]);
  c.put("ws-1", "files", "h", ["a"]);
  c.put("ws-2", "files", "h", ["b"]);
  c.drop("ws-1");
  assert.equal(c.get("ws-1", "commits", "h:m:50"), null);
  assert.equal(c.get("ws-1", "files", "h"), null);
  assert.deepEqual(c.get("ws-2", "files", "h"), ["b"]);
});

test("a landing drops lists keyed on the old main but keeps landed changes and other workspaces' file lists", async () => {
  const c = new ReadCache(fakeSql());
  c.put("main-repo", "commits", "m1:50", ["main history"]);
  c.put("main-repo", "files", "m1", ["main files"]);
  c.put("main-repo", "commits", "landed:abc:base:50", ["landed commits"]);
  c.put("main-repo", "files", "landed:abc", ["landed files"]);
  c.put("ws-1", "commits", "h:m1:50", ["ws commits"]);
  c.put("ws-1", "files", "h", ["ws files"]);
  c.mainMoved("main-repo");
  assert.equal(c.get("main-repo", "commits", "m1:50"), null);
  assert.equal(c.get("main-repo", "files", "m1"), null);
  assert.equal(c.get("ws-1", "commits", "h:m1:50"), null, "a workspace's commits stop at main");
  assert.deepEqual(c.get("main-repo", "commits", "landed:abc:base:50"), ["landed commits"]);
  assert.deepEqual(c.get("main-repo", "files", "landed:abc"), ["landed files"]);
  assert.deepEqual(c.get("ws-1", "files", "h"), ["ws files"], "a workspace's files don't depend on main");
});

test("only the newest entries are kept, and an answer too big for a row isn't stored", async () => {
  const c = new ReadCache(fakeSql(), 3);
  for (let i = 0; i < 5; i++) c.put("ws", "files", `h${i}`, [i], 1000 + i);
  assert.equal(c.get("ws", "files", "h0"), null);
  assert.equal(c.get("ws", "files", "h1"), null);
  assert.deepEqual(c.get("ws", "files", "h4"), [4]);
  c.put("ws", "files", "big", ["x".repeat(READ_CACHE_MAX_BYTES)]);
  assert.equal(c.get("ws", "files", "big"), null);
});

test("a repeat read is fast: well under the 50 ms target", async () => {
  const c = new ReadCache(fakeSql());
  const files = Array.from({ length: 3000 }, (_, i) => `src/dir${i % 40}/file${i}.ts`);
  const key = readKey("head1");
  await c.through("ws", "files", key, async () => files);
  const t = performance.now();
  const got = await c.through("ws", "files", key, async () => assert.fail("recomputed"));
  assert.equal(got.length, 3000);
  assert.ok(performance.now() - t < 50, `took ${performance.now() - t} ms`);
});
