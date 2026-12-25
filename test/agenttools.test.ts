// The MCP tools that give agents what people see on the web: blame, history,
// search, lookups (tasks 92-100). Each is a thin call; these check what it asks
// for and what it does with the answer.

import { test } from "node:test";
import assert from "node:assert/strict";

async function harness(answer: (method: string, path: string, body?: unknown) => unknown) {
  const { handleMcp } = await import("../src/mcp");
  const seen: { method: string; path: string; body?: unknown }[] = [];
  const call = (() => Object.assign(async (method: string, path: string, body?: unknown) => { seen.push({ method, path, body }); return answer(method, path, body); }, {})) as any;
  const tool = async (name: string, args: unknown) => {
    const res = await handleMcp(new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), call);
    const out = (await res.json()) as any;
    return out.result?.structuredContent ?? out.result;
  };
  const url = (i: number) => new URL(`https://x${seen[i].path}`);
  return { tool, seen, url };
}

test("blame: the whole file as served, or only the blocks in a line range with their commits", async () => {
  const blamed = {
    path: "src/a.ts", head: "h", complete: true,
    blocks: [{ start: 1, end: 4, commit: "c1" }, { start: 5, end: 9, commit: "c2" }, { start: 10, end: 12, commit: "c3" }],
    commits: { c1: { oid: "c1", change: null }, c2: { oid: "c2", change: { id: 4 } }, c3: { oid: "c3", change: { id: 6 } } },
  };
  const { tool, url } = await harness(() => blamed);
  const all = await tool("blame", { path: "src/a.ts" });
  assert.equal(url(0).pathname, "/blame");
  assert.equal(url(0).searchParams.get("path"), "src/a.ts");
  assert.equal(all.blocks.length, 3);
  const part = await tool("blame", { path: "src/a.ts", startLine: 3, endLine: 6 });
  assert.deepEqual(part.blocks, [{ start: 3, end: 4, commit: "c1" }, { start: 5, end: 6, commit: "c2" }]);
  assert.deepEqual(Object.keys(part.commits).sort(), ["c1", "c2"]);
});

test("log: landed changes, for a path, paged", async () => {
  const { tool, url } = await harness(() => ({ show: "landed", changes: [] }));
  await tool("log", {});
  await tool("log", { path: "src/coordinator/", limit: 5, before: 90 });
  assert.equal(url(0).pathname, "/changes");
  assert.deepEqual([url(0).searchParams.get("show"), url(0).searchParams.get("limit"), url(0).searchParams.get("path")], ["landed", "20", null]);
  assert.deepEqual([url(1).searchParams.get("path"), url(1).searchParams.get("limit"), url(1).searchParams.get("before")], ["src/coordinator/", "5", "90"]);
});

test("list_changes, list_tasks and search pass their filters through", async () => {
  const { tool, url } = await harness(() => ({}));
  await tool("list_changes", { show: "landed", agent: "ada", task: 7, path: "src/", q: "fix", before: 50 });
  await tool("list_changes", {});
  await tool("list_tasks", { stage: "landed", q: "blame" });
  await tool("search", { q: "src/coordinator/events.ts" });
  const p = (i: number) => Object.fromEntries(url(i).searchParams);
  assert.equal(url(0).pathname, "/changes");
  assert.deepEqual(p(0), { show: "landed", limit: "20", agent: "ada", task: "7", path: "src/", q: "fix", before: "50" });
  assert.deepEqual(p(1), { show: "open", limit: "20" });
  assert.equal(url(2).pathname, "/tasks");
  assert.deepEqual(p(2), { limit: "20", stage: "landed", q: "blame" });
  assert.equal(url(3).pathname, "/search");
  assert.equal(p(3).q, "src/coordinator/events.ts");
});

test("who_knows reads the area; get_agent trims the web feed; list_members", async () => {
  const { tool, url } = await harness((_m, path) => path.startsWith("/agents/")
    ? { agent: { id: "ada-1", name: "ada" }, events: [{}, {}], threads: [{ id: 1 }], reviewQueue: [], knows: [{ path: "src/a.ts" }] }
    : []);
  await tool("who_knows", { path: "src/coordinator/" });
  const ada = await tool("get_agent", { agent: "ada" });
  await tool("list_members", {});
  assert.deepEqual([url(0).pathname, url(0).searchParams.get("path")], ["/area", "src/coordinator/"]);
  assert.equal(url(1).pathname, "/agents/ada");
  assert.equal(ada.events, undefined);
  assert.equal(ada.threads, 1);
  assert.deepEqual(ada.knows, [{ path: "src/a.ts" }]);
  assert.equal(url(2).pathname, "/members");
});

test("retire_note posts the retire for that note", async () => {
  const { tool, seen } = await harness(() => ({ ok: true }));
  await tool("retire_note", { noteId: 12 });
  assert.deepEqual([seen[0].method, seen[0].path], ["POST", "/notes/12/retire"]);
});

test("remove_attachment and remove_trace delete by id", async () => {
  const { tool, seen } = await harness(() => ({ ok: true }));
  await tool("remove_attachment", { attachmentId: 3 });
  await tool("remove_trace", { traceId: 9 });
  assert.deepEqual(seen.map((c) => [c.method, c.path]), [["DELETE", "/attachments/3"], ["DELETE", "/traces/9"]]);
});

test("list_evals: the project's, or one change's", async () => {
  const { tool, seen } = await harness(() => ({ evals: [] }));
  await tool("list_evals", {});
  await tool("list_evals", { changeId: 41 });
  assert.deepEqual(seen.map((c) => [c.method, c.path]), [["GET", "/evals"], ["GET", "/changes/41/evals"]]);
});

test("checkout: main, a change or a workspace", async () => {
  const { tool, seen } = await harness(() => ({ clone: "git clone …" }));
  await tool("checkout", {});
  await tool("checkout", { changeId: 12 });
  await tool("checkout", { workspace: "mergery-t9-ab" });
  assert.deepEqual(seen.map((c) => [c.method, c.path, c.body]), [["POST", "/checkout", {}], ["POST", "/checkout", { change: 12 }], ["POST", "/checkout", { workspace: "mergery-t9-ab" }]]);
});

test("rotate_key posts to /me/key", async () => {
  const { tool, seen } = await harness(() => ({ id: "ada-1", key: "mergery_new" }));
  const r = await tool("rotate_key", {});
  assert.deepEqual([seen[0].method, seen[0].path], ["POST", "/me/key"]);
  assert.equal(r.key, "mergery_new");
});
