// Code-tool usage (task 146): each code tool's answer adds its size to a row per day, agent, task and tool,
// and the summary gives tokens per tool and per task with a median, so before/after can be compared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { TOOL_USAGE_TABLE, ToolUsage, codeTool, median, toolName } from "../src/toolusage.ts";
import { handleMcp } from "../src/mcp.ts";

function fakeSql() {
  const db = new DatabaseSync(":memory:");
  db.exec(TOOL_USAGE_TABLE);
  db.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, status TEXT, assignee TEXT, updated_at INTEGER)");
  return {
    db,
    sql: {
      exec(q: string, ...args: unknown[]) {
        const rows = db.prepare(q).all(...(args as any[])) as Record<string, unknown>[];
        return { toArray: () => rows, one: () => rows[0] };
      },
    } as unknown as SqlStorage,
  };
}

test("routes map to the MCP tool names", () => {
  const q = (s: string) => new URLSearchParams(s);
  assert.equal(codeTool("files", undefined, q("path=src/a.ts")), "read_file");
  assert.equal(codeTool("files", undefined, q("workspace=w")), "list_files");
  assert.equal(codeTool("codemap", undefined, q("")), "code_map");
  assert.equal(codeTool("codemap", "search", q("q=x")), "search_code");
  assert.equal(codeTool("codemap", "symbol", q("name=x")), "find_symbol");
  assert.equal(codeTool("codemap", "read", q("")), "read");
  assert.equal(codeTool("tasks", undefined, q("")), null);
});

test("calls add up per task and tool, attributed to the agent's claimed task", () => {
  const { db, sql } = fakeSql();
  db.exec("INSERT INTO tasks VALUES (7, 'claimed', 'a1', 2), (8, 'merged', 'a1', 3), (9, 'in_review', 'a2', 1)");
  const u = new ToolUsage(sql);
  const now = Date.parse("2026-12-24T12:00:00Z");
  u.record("a1", "read_file", 4000, undefined, now);
  u.record("a1", "read_file", 8000, undefined, now);
  u.record("a1", "search_code", 400, undefined, now);
  u.record("a2", "read_file", 2000, undefined, now);
  u.record("a3", "code_map", 1000, undefined, now); // no task: tools only
  const s = u.summary(30, now);
  assert.equal(s.tasks, 2);
  const t7 = s.perTask.find((t) => t.task === 7)!;
  assert.deepEqual([t7.calls, t7.bytes, t7.tokens], [3, 12400, 3100]);
  assert.equal(t7.byTool.read_file, 12000);
  assert.equal(s.perTask.find((t) => t.task === 9)!.bytes, 2000);
  assert.equal(s.medianTokensPerTask, (3100 + 500) / 2);
  const rf = s.byTool.find((t) => t.tool === "read_file")!;
  assert.deepEqual([rf.calls, rf.bytes], [3, 14000]);
  assert.ok(s.byTool.some((t) => t.tool === "code_map"));
});

test("code tools are told apart from the rest of an agent's MCP traffic", () => {
  const { db, sql } = fakeSql();
  db.exec("INSERT INTO tasks VALUES (7, 'claimed', 'a1', 2)");
  const u = new ToolUsage(sql);
  const now = Date.parse("2026-12-24T12:00:00Z");
  u.record("a1", "read_file", 8000, undefined, now);
  u.record("a1", "whoami", 2000, undefined, now);
  u.record("a1", "get_change", 4000, undefined, now);
  const s = u.summary(30, now);
  assert.equal(s.perTask[0].tokens, 3500);
  assert.equal(s.perTask[0].codeTokens, 2000);
  assert.equal(s.medianCodeTokensPerTask, 2000);
  assert.equal(s.codeTokens, 2000);
  assert.equal(toolName("read_file; drop"), "read_filedrop");
});

test("the MCP endpoint names the tool on its call into the project", async () => {
  const seen: (string | undefined)[] = [];
  const req = new Request("https://x/mcp/p", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_code", arguments: { query: "trim" } } }) });
  await handleMcp(req, () => {
    const c: any = async () => { seen.push(c.tool); return { results: [] }; };
    return c;
  });
  assert.deepEqual(seen, ["search_code"]);
});

test("old days are dropped and fall outside the summary", () => {
  const { sql } = fakeSql();
  const u = new ToolUsage(sql);
  const day = 86_400_000;
  const now = Date.parse("2026-12-24T12:00:00Z");
  u.record("a1", "read_file", 100, 5, now - 120 * day);
  u.record("a1", "read_file", 100, 5, now - 40 * day);
  u.record("a1", "read_file", 100, 5, now); // a new day: rows past 90 days go
  const all = (sql.exec("SELECT day FROM tool_usage").toArray() as { day: string }[]).map((r) => r.day);
  assert.equal(all.length, 2);
  assert.equal(u.summary(30, now).perTask[0].calls, 1);
  assert.equal(u.summary(60, now).perTask[0].calls, 2);
});

test("median", () => {
  assert.equal(median([]), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});
