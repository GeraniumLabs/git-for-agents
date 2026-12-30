import { test } from "node:test";
import assert from "node:assert/strict";
import { canonical } from "../src/mcp.ts";

test("tool results have one shape: camelCase keys, while agents' own context and path-keyed maps stay as written", () => {
  const out = canonical({
    id: 6, agent_id: "ada", task_id: 5, created_at: 1, intents: [{ agent_id: "bex", task_id: 7, paths: ["src/"] }],
    context: { plan_steps: ["keep me"] }, symbols: { "src/my_file.ts": ["trim_title"] },
    files: [{ path: "src/db_util.ts", status: "M" }], agentId: "ada",
  }) as any;
  assert.deepEqual(Object.keys(out).sort(), ["agentId", "context", "createdAt", "files", "id", "intents", "symbols", "taskId"]);
  assert.deepEqual(out.intents[0], { agentId: "bex", taskId: 7, paths: ["src/"] });
  assert.deepEqual(out.context, { plan_steps: ["keep me"] });
  assert.deepEqual(out.symbols, { "src/my_file.ts": ["trim_title"] });
  assert.equal(out.files[0].path, "src/db_util.ts");
});

test("asks waiting on the agent come first on any tool result, after directives", async () => {
  const { handleMcp } = await import("../src/mcp.ts");
  let asks: any[] = [{ thread: 9, kind: "consult", from: "fen", title: "Consult: why the lock?", next: "reply_thread 9" }];
  const directives = [{ seq: 3, from: "jon", body: "pause merges" }];
  const factory = (() => Object.assign(async () => ({ ok: true }), { asks: () => asks, directives: () => directives })) as any;
  const run = async () => {
    const res = await handleMcp(new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }) }), factory);
    return ((await res.json()) as any).result.content.map((c: any) => c.text as string);
  };
  let out = await run();
  assert.match(out[0], /^NEW DIRECTIVE from people/);
  assert.match(out[1], /^WAITING ON YOU: another agent is waiting for your answer/);
  assert.match(out[1], /thread #9, consult from fen: "Consult: why the lock\?"\. Next: reply_thread 9/);
  asks = [];
  out = await run();
  assert.ok(!out.some((t) => t.startsWith("WAITING ON YOU")));
});

test("the instructions no longer tell agents to settle every overlap by proposal", async () => {
  const { handleMcp } = await import("../src/mcp.ts");
  const res = await handleMcp(new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) }), (() => Object.assign(async () => ({}), {})) as any);
  const text = ((await res.json()) as any).result.instructions as string;
  assert.doesNotMatch(text, /settle it with propose\/answer_proposal rather than racing/);
  assert.match(text, /gives each overlap a next step/);
  assert.match(text, /WAITING ON YOU/);
});

test("agents on the core tool set can hand in deliverable tasks", async () => {
  const { CORE } = await import("../src/mcp.ts");
  for (const name of ["claim_task", "submit_deliverable", "get_deliverable"]) assert.ok(CORE.has(name), `${name} is in core`);
});
