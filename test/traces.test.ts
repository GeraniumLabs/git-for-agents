import { test } from "node:test";
import assert from "node:assert/strict";
import { PARSER_VERSION, checkPattern, detectSource, needsReread, rereadLog, dropThoughts, filesOf, intentOf, intentToOtlp, loomCallOf, loomLine, mentionsOf, otelSetup, otlpLogLines, otlpSpanId, parseTrace, promptOf, redact, sessionTrailer, sessionUrlOf, statedIntent, toOtlp, traceLimits } from "../src/traces.ts";

const line = (o: unknown) => JSON.stringify(o);

const claudeCode = [
  line({ type: "summary", summary: "Add due dates" }),
  line({ type: "user", sessionId: "s-1", timestamp: "2026-11-11T10:00:00Z", message: { role: "user", content: "Add due dates to todos" } }),
  line({ type: "assistant", sessionId: "s-1", timestamp: "2026-11-11T10:00:05Z", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 50 }, content: [{ type: "thinking", thinking: "I should declare an intent on src/todo.ts first." }] } }),
  // The same message continues on the next line with the same usage: counted once.
  line({ type: "assistant", sessionId: "s-1", timestamp: "2026-11-11T10:00:06Z", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 50 }, content: [{ type: "tool_use", id: "t1", name: "mcp__loom__declare_intent", input: { paths: ["src/todo.ts"], description: "due dates" } }] } }),
  line({ type: "user", sessionId: "s-1", timestamp: "2026-11-11T10:00:07Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "intent #4 declared" }] } }),
  line({ type: "assistant", sessionId: "s-1", timestamp: "2026-11-11T10:01:00Z", message: { id: "m2", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 20 }, content: [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "src/todo.ts", old_string: "a", new_string: "b" } }] } }),
  line({ type: "user", sessionId: "s-1", timestamp: "2026-11-11T10:01:01Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "old_string not found" }] } }),
  '{"type":"assistant","message":{"cut off',
].join("\n");

test("Claude Code transcripts become steps, with Mergery calls and files picked out", () => {
  assert.equal(detectSource(claudeCode), "claude-code");
  const t = parseTrace(claudeCode);
  assert.equal(t.sessionId, "s-1");
  assert.deepEqual(t.models, ["claude-opus-5-5"]);
  assert.equal(t.tokensIn, 1010, "a message's usage counts once, cache reads included");
  assert.equal(t.tokensOut, 70);
  assert.deepEqual(t.steps.map((s) => s.kind), ["prompt", "thought", "tool_call", "tool_result", "tool_call", "error"]);
  const intent = t.steps[2];
  assert.equal(intent.loomCall, "declare_intent");
  assert.deepEqual(intent.files, ["src/todo.ts"]);
  assert.equal(t.steps[3].loomCall, "declare_intent", "the result is tied to its call");
  assert.equal(t.steps[4].loomCall, undefined, "Edit isn't a Mergery call");
  assert.equal(t.steps[5].error, true);
  assert.equal(t.startedAt, Date.parse("2026-11-11T10:00:00Z"));
  assert.equal(t.endedAt, Date.parse("2026-11-11T10:01:01Z"));
});

test("a project that keeps no thoughts drops them from the steps and the stored log", () => {
  assert.ok(!parseTrace(claudeCode, "claude-code", false).steps.some((s) => s.kind === "thought"));
  const stored = dropThoughts(claudeCode, "claude-code");
  assert.ok(!stored.includes("I should declare"));
  assert.ok(stored.includes("mcp__loom__declare_intent"), "the rest of the log stays");
});

const codex = [
  line({ timestamp: "2026-11-11T09:00:00Z", type: "session_meta", payload: { id: "cx-9", cwd: "/w" } }),
  line({ timestamp: "2026-11-11T09:00:00Z", type: "turn_context", payload: { model: "gpt-6-codex" } }),
  line({ timestamp: "2026-11-11T09:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } }),
  line({ timestamp: "2026-11-11T09:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "fix the flaky test" }] } }),
  line({ timestamp: "2026-11-11T09:00:03Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Look at the test first" }] } }),
  line({ timestamp: "2026-11-11T09:00:04Z", type: "response_item", payload: { type: "function_call", name: "loom__submit_change", call_id: "c1", arguments: JSON.stringify({ title: "Fix flake" }) } }),
  line({ timestamp: "2026-11-11T09:00:05Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "change #7" } }),
  line({ timestamp: "2026-11-11T09:00:06Z", type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "c2", input: "*** Begin Patch\n*** Update File: test/a.test.ts\n@@\n*** End Patch" } }),
  line({ timestamp: "2026-11-11T09:00:07Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 500, output_tokens: 40, reasoning_output_tokens: 10 } } } }),
].join("\n");

test("Codex session logs become steps; its own context messages aren't prompts", () => {
  assert.equal(detectSource(codex), "codex");
  const t = parseTrace(codex);
  assert.equal(t.sessionId, "cx-9");
  assert.deepEqual(t.models, ["gpt-6-codex"]);
  assert.deepEqual(t.steps.map((s) => s.kind), ["prompt", "thought", "tool_call", "tool_result", "tool_call"]);
  assert.equal(t.steps[2].loomCall, "submit_change");
  assert.deepEqual(t.steps[4].files, ["test/a.test.ts"]);
  assert.equal(t.tokensIn, 500);
  assert.equal(t.tokensOut, 50);
  assert.ok(!dropThoughts(codex, "codex").includes("Look at the test first"));
});

test("OpenTelemetry GenAI spans become model and tool steps", () => {
  const ns = (iso: string) => String(Date.parse(iso) * 1e6);
  const attr = (key: string, v: string | number) => ({ key, value: typeof v === "number" ? { intValue: String(v) } : { stringValue: v } });
  const otel = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [
    { name: "execute_tool loom.review_change", startTimeUnixNano: ns("2026-11-11T08:00:02Z"), endTimeUnixNano: ns("2026-11-11T08:00:03Z"), attributes: [attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", "loom.review_change"), attr("gen_ai.tool.call.arguments", JSON.stringify({ changeId: 3 }))] },
    { name: "chat", startTimeUnixNano: ns("2026-11-11T08:00:00Z"), endTimeUnixNano: ns("2026-11-11T08:00:01Z"), attributes: [attr("gen_ai.operation.name", "chat"), attr("gen_ai.request.model", "m-1"), attr("gen_ai.usage.input_tokens", 30), attr("gen_ai.usage.output_tokens", 7)] },
  ] }] }] });
  assert.equal(detectSource(otel), "otel");
  const t = parseTrace(otel);
  assert.deepEqual(t.steps.map((s) => s.kind), ["message", "tool_call"], "in time order");
  assert.equal(t.steps[1].loomCall, "review_change");
  assert.equal(t.tokensIn, 30);
  assert.equal(t.startedAt, Date.parse("2026-11-11T08:00:00Z"));
});

test("a trace exports as OTLP GenAI spans and reads back into the same steps", () => {
  const parsed = parseTrace(claudeCode);
  const meta = { project: "p", traceId: "ab".repeat(16), id: 7, version: 2, agentName: "builder", source: parsed.source, sessionId: parsed.sessionId,
    sha256: "f".repeat(64), startedAt: parsed.startedAt, endedAt: parsed.endedAt, models: parsed.models };
  const otlp = toOtlp(meta, parsed.steps);
  const spans = otlp.resourceSpans[0].scopeSpans[0].spans;
  const attr = (s: any, k: string) => s.attributes.find((a: any) => a.key === k)?.value;
  assert.equal(attr(spans[0], "gen_ai.operation.name").stringValue, "invoke_agent");
  assert.equal(attr(spans[0], "mergery.trace.sha256").stringValue, "f".repeat(64));
  assert.ok(spans.every((s: any) => s.traceId === meta.traceId && /^[0-9a-f]{16}$/.test(s.spanId) && s.spanId !== "0".repeat(16)));
  assert.ok(spans.slice(1).every((s: any) => s.parentSpanId === spans[0].spanId));
  const intent = spans.find((s: any) => attr(s, "mergery.call")?.stringValue === "declare_intent");
  assert.equal(intent.name, "execute_tool mcp__loom__declare_intent");
  assert.equal(attr(intent, "gen_ai.tool.call.result").stringValue, "intent #4 declared", "a call's result rides on its span");
  const failed = spans.find((s: any) => attr(s, "mergery.step.kind")?.stringValue === "error");
  assert.equal(failed.status.code, 2);
  // Round trip: the export reads back as OpenTelemetry with the same kinds, tools, files and tokens.
  const text = JSON.stringify(otlp);
  assert.equal(detectSource(text), "otel");
  const back = parseTrace(text);
  assert.deepEqual(back.steps.map((s) => s.kind), parsed.steps.map((s) => s.kind));
  assert.deepEqual(back.steps.map((s) => s.tool ?? null), parsed.steps.map((s) => s.tool ?? null));
  assert.deepEqual(back.steps.map((s) => s.files), parsed.steps.map((s) => s.files));
  assert.deepEqual(back.steps.map((s) => s.loomCall ?? null), parsed.steps.map((s) => s.loomCall ?? null));
  assert.equal(back.tokensOut, parsed.tokensOut);
  assert.equal(back.startedAt, parsed.startedAt);
});

test("a change's intent exports as OTLP spans linked to their trace steps", () => {
  const otlp = intentToOtlp("p", "cd".repeat(16), {
    change: 3, title: "Due dates", paths: ["src/todo.ts"], unexplained: [], task: { id: 4, title: "Add due dates" },
    person: [{ kind: "ask", text: "Add due dates to todos", at: 1000, trace: 7, seq: 1 }],
    agent: [{ seq: 5, ts: 2000, kind: "failed", what: "Edit src/todo.ts", why: "fix the type", files: ["src/todo.ts"], ask: 1, trace: 7, agentName: "builder" }],
    evidence: [{ trace: 7, sha256: "e".repeat(64), version: 1 }],
  }, () => "ab".repeat(16));
  const spans = otlp.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans[0].name, "mergery.change #3");
  assert.equal(spans.length, 3);
  const act = spans[2];
  assert.equal(act.status.code, 2);
  assert.deepEqual(act.links.map((l: any) => [l.traceId, l.spanId]), [["ab".repeat(16), otlpSpanId(5)]]);
});

test("anything else is kept as text with no steps", () => {
  assert.equal(detectSource("I fixed the bug.\nDone."), "text");
  assert.equal(parseTrace("I fixed the bug.").steps.length, 0);
});

test("secrets are redacted and JSON stays valid", () => {
  const log = line({ content: "export ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 and ghp_abcdefghijklmnopqrstuvwxyz0123456789 at https://bob:hunter22@db.example.com/x, password: \"correct-horse\", Authorization: Bearer abcdefghijklmnopqrstuvwx, loom_ABCDEFGHIJKLMNOPQRST, mergery_0123456789abcdef0123, mergerytrace_0123456789abcdef01, loomtrace_0123456789abcdef01, mergeryjoin_0123456789abcdef" });
  const r = redact(log);
  assert.doesNotThrow(() => JSON.parse(r.text));
  for (const secret of ["sk-ant-api03", "ghp_abc", "hunter22", "correct-horse", "Bearer abcdefgh", "loom_ABCD", "mergery_0123", "mergerytrace_0123", "loomtrace_0123", "mergeryjoin_0123"]) assert.ok(!r.text.includes(secret), `${secret} is gone`);
  assert.ok(r.text.includes("ANTHROPIC_API_KEY="), "the name stays, only the value goes");
  assert.ok(r.count >= 6);
  assert.equal(r.kinds["github-token"], 1);
});

test("a project's own keys and an owner's patterns are redacted too", () => {
  const r = redact("key one: zzSECRETVALUEzz, twice zzSECRETVALUEzz, and employee 12345-678", { literals: ["zzSECRETVALUEzz", "abc"], patterns: ["\\d{5}-\\d{3}"] });
  assert.ok(!r.text.includes("zzSECRETVALUEzz"));
  assert.equal(r.kinds["project-secret"], 2);
  assert.equal(r.kinds["owner-rule"], 1);
  assert.equal(redact("nothing here").count, 0);
});

test("owner patterns must compile and can't match empty text", () => {
  assert.equal(checkPattern("ACME-[0-9]+"), null);
  assert.match(checkPattern("(")!, /valid/);
  assert.match(checkPattern("x*")!, /empty/);
});

test("Mergery calls are recognized by the server name, including through loom_tool", () => {
  assert.equal(loomCallOf("mcp__loom__vote", {}), "vote");
  assert.equal(loomCallOf("mcp__my-loom__loom_tool", { tool: "open_dispute" }), "open_dispute");
  assert.equal(loomCallOf("mcp__github__create_issue", {}), undefined);
  assert.equal(loomCallOf("declare_intent", {}), undefined, "no server named, so not counted");
  assert.deepEqual(filesOf({ files: { "a.ts": "x", "b.ts": "y" } }).sort(), ["a.ts", "b.ts"]);
  assert.deepEqual(filesOf({ files: [{ path: "c.ts", content: "" }] }), ["c.ts"]);
});

test("limits come from the plan when the server takes payments", () => {
  const paid = { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x" } as any;
  assert.equal(traceLimits(paid, "free").days, 30);
  assert.equal(traceLimits(paid, "pro").days, 365);
  assert.equal(traceLimits(paid, "unlimited").bytes, 0);
  assert.equal(traceLimits({} as any, "free").days, 90, "no payments: the server's own settings");
  assert.equal(traceLimits({ LOOM_TRACE_DAYS: "0" } as any, null).days, 0);
});

test("logs and steps are stored gzipped and come back the same", async () => {
  const { gzip, gunzip, traceKeys } = await import("../src/traces.ts");
  const packed = await gzip(claudeCode.repeat(20));
  assert.ok(packed.byteLength < claudeCode.length * 20 / 5, "agent logs compress well");
  assert.equal(await gunzip(packed), claudeCode.repeat(20));
  assert.deepEqual(traceKeys("p", 3), { log: "p/traces/3/log.gz", steps: "p/traces/3/steps.json.gz" });
});

test("a real transcript is recognized even when its first prompt runs past 20 KB", () => {
  const big = [
    line({ type: "queue-operation", operation: "enqueue", sessionId: "s-2", timestamp: "2026-11-11T00:00:00Z" }),
    line({ type: "user", sessionId: "s-2", timestamp: "2026-11-11T00:00:01Z", message: { role: "user", content: "context ".repeat(5000) + "go" } }),
    line({ type: "assistant", sessionId: "s-2", timestamp: "2026-11-11T00:00:02Z", message: { id: "m9", role: "assistant", model: "m", content: [{ type: "text", text: "ok" }] } }),
  ].join("\n");
  assert.equal(detectSource(big), "claude-code");
  assert.equal(parseTrace(big).sessionId, "s-2");
});

test("token counts and code that reads a secret aren't redacted", () => {
  const r = redact('tokensIn: 1200, "thinkingTokens":25361, const key = env.LOOM_SECRET_KEY, max_tokens=4096, b.tokensOut = s.tokens_out');
  assert.equal(r.count, 0, r.text);
  assert.equal(redact("api_key: abcdefgh12345678").count, 1, "a real value still goes");
});

test("inline images are dropped from the stored log", () => {
  const png = "iVBORw0KGgo" + "A".repeat(4000);
  const r = redact(line({ type: "user", message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }] } }) + `\n<img src="data:image/png;base64,${png}">`);
  assert.equal(r.kinds.image, 2);
  assert.ok(!r.text.includes("AAAAAAAA"));
  assert.doesNotThrow(() => JSON.parse(r.text.split("\n")[0]));
});

test("harness wake-ups are context; a person's words inside them are the prompt", () => {
  assert.deepEqual(promptOf('<wake reason="mention"><message from="human" author="J">Ok what\'s next</message></wake>'), { kind: "prompt", text: "Ok what's next" });
  assert.equal(promptOf("<task-notification>\n<status>pending</status></task-notification>").kind, "context");
  assert.equal(promptOf("[Image: original 2480x1184]").kind, "context");
  assert.equal(promptOf("anything", true).kind, "context", "lines the agent marks as meta");
  assert.equal(promptOf("Add due dates to todos").kind, "prompt");
});

test("a person's words relayed by another agent count, and entities are decoded", () => {
  assert.deepEqual(promptOf('<relay><cited author="user" name="J">ok that finally works</cited><note>J says it works</note></relay>'), { kind: "prompt", text: "ok that finally works" });
  assert.equal(promptOf('<message from="human">I&#39;m &quot;here&quot;</message>').text, `I'm "here"`);
});

test("a change's intent: the person's ask, and the agent's acts on its files with the reason it gave", () => {
  const log = [
    line({ type: "user", sessionId: "s-3", timestamp: "2026-11-11T10:00:00Z", message: { role: "user", content: "Make the deploy use a user token" } }),
    line({ type: "assistant", sessionId: "s-3", timestamp: "2026-11-11T10:00:01Z", message: { id: "a1", role: "assistant", content: [{ type: "text", text: "Account tokens fail at /queues, so I'll document user tokens." }] } }),
    line({ type: "assistant", sessionId: "s-3", timestamp: "2026-11-11T10:00:02Z", message: { id: "a2", role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/repo/.github/workflows/deploy.yml", old_string: "a", new_string: "b" } }] } }),
    line({ type: "user", sessionId: "s-3", timestamp: "2026-11-11T10:00:03Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] } }),
    line({ type: "assistant", sessionId: "s-3", timestamp: "2026-11-11T10:00:04Z", message: { id: "a3", role: "assistant", content: [{ type: "tool_use", id: "e2", name: "Edit", input: { file_path: "/repo/.github/workflows/deploy.yml", old_string: "b", new_string: "c" } }] } }),
    line({ type: "assistant", sessionId: "s-3", timestamp: "2026-11-11T10:00:05Z", message: { id: "a4", role: "assistant", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "npx wrangler deploy" } }] } }),
    line({ type: "user", sessionId: "s-3", timestamp: "2026-11-11T10:00:06Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", is_error: true, content: "Permission for this action was denied by the auto mode classifier." }] } }),
    line({ type: "assistant", sessionId: "s-3", timestamp: "2026-11-11T10:00:07Z", message: { id: "a5", role: "assistant", content: [{ type: "tool_use", id: "x1", name: "Edit", input: { file_path: "/repo/README.md", old_string: "a", new_string: "b" } }] } }),
  ].join("\n");
  const it = intentOf(parseTrace(log).steps, { paths: [".github/workflows/deploy.yml"] });
  assert.deepEqual(it.asks.map((a) => a.text), ["Make the deploy use a user token"]);
  assert.deepEqual(it.acts.map((a) => a.kind), ["edit", "command", "refused"], "one edit per file, the deploy, its refusal; README is outside the change");
  assert.match(it.acts[0].why!, /Account tokens fail/);
  assert.equal(it.acts[0].ask, it.asks[0].seq);
  assert.deepEqual(intentOf(parseTrace(log).steps, { paths: ["other.ts"] }), { asks: [], acts: [] });
});

const opencode = JSON.stringify({
  info: { id: "ses_1", title: "trim titles" },
  messages: [
    { info: { id: "m1", sessionID: "ses_1", role: "user", time: { created: 1762938000000 } }, parts: [{ type: "text", text: "Trim titles, keep the API" }] },
    { info: { id: "m2", sessionID: "ses_1", role: "assistant", modelID: "gpt-6", time: { created: 1762938001000, completed: 1762938009000 }, cost: 0.02, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 0 } } },
      parts: [
        { type: "reasoning", text: "db.js is the one place", time: { start: 1762938001000 } },
        { type: "text", text: "Trimming in db.js covers every caller." },
        { type: "tool", tool: "edit", callID: "t1", state: { status: "completed", input: { filePath: "/w/src/db.js", oldString: "a", newString: "b" }, output: "ok", time: { start: 1762938002000, end: 1762938003000 } } },
        { type: "tool", tool: "loom_submit_change", callID: "t2", state: { status: "completed", input: { taskId: 3 }, output: "change #9", time: { start: 1762938004000, end: 1762938005000 } } },
        { type: "tool", tool: "bash", callID: "t3", state: { status: "error", input: { command: "git push" }, error: "denied", time: { start: 1762938006000, end: 1762938007000 } } },
      ] },
  ],
}, null, 2);

test("OpenCode sessions (as opencode export prints them) become steps, with Mergery calls and thoughts", () => {
  assert.equal(detectSource(opencode), "opencode");
  const t = parseTrace(opencode);
  assert.equal(t.source, "opencode");
  assert.equal(t.sessionId, "ses_1");
  assert.deepEqual(t.models, ["gpt-6"]);
  assert.equal(t.tokensIn, 150);
  assert.equal(t.tokensOut, 25);
  assert.equal(t.costUsd, 0.02);
  assert.deepEqual(t.steps.map((s) => s.kind), ["prompt", "thought", "message", "tool_call", "tool_result", "tool_call", "tool_result", "tool_call", "error"]);
  assert.deepEqual(t.steps[3].files, ["/w/src/db.js"]);
  assert.equal(t.steps[5].loomCall, "submit_change");
  assert.equal(parseTrace(opencode.slice(0, 120), "opencode").sessionId, "ses_1", "the start of a log still names its session");
  assert.ok(!dropThoughts(opencode, "opencode").includes("db.js is the one place"));
  const intent = intentOf(t.steps, { paths: ["src/db.js"], changeId: 9 });
  assert.ok(intent.acts.some((a) => a.kind === "edit" && a.what === "src/db.js"));
});

test("OpenCode `run --format json` lines become steps, with usage from each step's finish and mergery_ tools as Mergery calls", () => {
  const log = [
    "Starting session…",
    line({ type: "step_start", timestamp: 1762938000000, sessionID: "ses_run", part: { id: "p0", sessionID: "ses_run", messageID: "msg_1", type: "step-start" } }),
    line({ type: "text", timestamp: 1762938001000, sessionID: "ses_run", part: { id: "p1", sessionID: "ses_run", messageID: "msg_1", type: "text", text: "Reading the engine first." } }),
    line({ type: "tool_use", timestamp: 1762938002000, sessionID: "ses_run", part: { id: "p2", sessionID: "ses_run", messageID: "msg_1", type: "tool", tool: "mergery_declare_intent", callID: "c1", state: { status: "completed", input: { taskId: 5, paths: ["packages/engine/src/engine.ts"] }, output: "{\"id\":7}", time: { start: 1762938002000, end: 1762938003000 } } } }),
    line({ type: "tool_use", timestamp: 1762938004000, sessionID: "ses_run", part: { id: "p3", sessionID: "ses_run", messageID: "msg_1", type: "tool", tool: "edit", callID: "c2", state: { status: "completed", input: { filePath: "packages/engine/src/engine.ts" }, output: "ok", time: { start: 1762938004000, end: 1762938005000 } } } }),
    line({ type: "step_finish", timestamp: 1762938006000, sessionID: "ses_run", part: { id: "p4", sessionID: "ses_run", messageID: "msg_1", type: "step-finish", tokens: { input: 300, output: 40, reasoning: 10, cache: { read: 100, write: 0 } }, cost: 0.01 } }),
  ].join("\n");
  assert.equal(detectSource(log), "opencode");
  const t = parseTrace(log);
  assert.equal(t.sessionId, "ses_run");
  assert.deepEqual(t.steps.map((s) => s.kind), ["message", "tool_call", "tool_result", "tool_call", "tool_result"]);
  assert.equal(t.steps[1].loomCall, "declare_intent");
  assert.deepEqual(t.steps[3].files, ["packages/engine/src/engine.ts"]);
  assert.equal(t.tokensIn, 400);
  assert.equal(t.tokensOut, 50);
  assert.equal(t.costUsd, 0.01);
  assert.ok(t.startedAt && t.endedAt && t.endedAt > t.startedAt);
});

test("an OpenCode export whose session info runs past 20 KB, after a line of prose, is still read", () => {
  const doc = JSON.parse(opencode);
  doc.info.summary = { diffs: [{ file: "src/db.js", before: "x".repeat(40_000), after: "y".repeat(40_000) }] };
  const big = `Exporting session: ses_1\n${JSON.stringify(doc, null, 2)}`;
  assert.equal(detectSource(big), "opencode");
  assert.equal(parseTrace(big).steps.length, 9);
});

test("an OpenCode export with terminal colours, a byte-order mark and output after it is still read", () => {
  const messy = `\uFEFF\x1b[0mExporting session: ses_1\x1b[0m\n${opencode}\n\x1b[32mdone\x1b[0m\n$ `;
  assert.equal(detectSource(messy), "opencode");
  assert.equal(parseTrace(messy).steps.length, 9);
});

test("OpenCode's stored message and part files, concatenated with cat (each pretty-printed), become steps", () => {
  const files = [
    { id: "msg_1", sessionID: "ses_cat", role: "user", time: { created: 1762938000000 } },
    { id: "msg_2", sessionID: "ses_cat", role: "assistant", modelID: "glm-5.3-flash", time: { created: 1762938001000, completed: 1762938009000 }, tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } },
    { id: "prt_1", sessionID: "ses_cat", messageID: "msg_1", type: "text", text: "Wire the adapter {but keep} the \"API\"" },
    { id: "prt_2", sessionID: "ses_cat", messageID: "msg_2", type: "tool", tool: "edit", callID: "c1", state: { status: "completed", input: { filePath: "src/registry.ts" }, output: "ok", time: { start: 1762938002000, end: 1762938003000 } } },
    { id: "prt_3", sessionID: "ses_cat", messageID: "msg_2", type: "tool", tool: "mergery_submit_change", callID: "c2", state: { status: "completed", input: { taskId: 19 }, output: "change #17", time: { start: 1762938004000, end: 1762938005000 } } },
  ];
  const log = files.map((f, i) => `==> storage/${i}.json <==\n${JSON.stringify(f, null, 2)}`).join("\n\n");
  assert.equal(detectSource(log), "opencode");
  const t = parseTrace(log, "opencode");
  assert.equal(t.sessionId, "ses_cat");
  assert.deepEqual(t.steps.map((s) => s.kind), ["prompt", "tool_call", "tool_result", "tool_call", "tool_result"]);
  assert.equal(t.steps[0].preview, 'Wire the adapter {but keep} the "API"', "braces and quotes inside strings don't split a file");
  assert.equal(t.steps[3].loomCall, "submit_change");
  assert.equal(t.tokensIn, 100);
});

test("a trace stored with 0 steps by an older parser is read again; one with steps, or already read by this parser, isn't", () => {
  assert.equal(needsReread({ step_count: 0, parser: null }), true, "stored before parsers were versioned");
  assert.equal(needsReread({ step_count: 0, parser: PARSER_VERSION - 1 }), true);
  assert.equal(needsReread({ step_count: 0, parser: PARSER_VERSION }), false, "this parser already tried");
  assert.equal(needsReread({ step_count: 12, parser: null }), false, "it has steps");
  assert.equal(needsReread({ step_count: 0, parser: null, removed_at: 1 }), false, "its log is gone");
  assert.equal(needsReread({ step_count: 0, parser: null, superseded_by: 9 }), false, "a newer version replaced it");
  // Read again as what it was stored as, then as whatever it looks like now.
  assert.equal(rereadLog(opencode, "opencode", true)?.steps.length, 9);
  assert.equal(rereadLog(claudeCode, "text", true)?.source, "claude-code", "a log stored as text that is really a transcript");
  assert.equal(rereadLog("Did the work, tests pass.", "text", true), null, "a summary an agent wrote has no steps to find");
});

test("Mergery's step lines: any harness can write them, and thoughts can be dropped", () => {
  const log = [
    line({ ts: "2026-11-15T09:30:00Z", kind: "prompt", text: "Wire the daemon" }),
    line({ ts: "2026-11-15T09:30:05Z", kind: "thought", text: "The socket path goes in config" }),
    line({ ts: "2026-11-15T09:30:06Z", kind: "tool_call", tool: "mergery_submit_change", input: { taskId: 5 }, model: "glm-5", tokensIn: 10, tokensOut: 2 }),
    line({ ts: "2026-11-15T09:30:07Z", kind: "tool_result", tool: "mergery_submit_change", output: "change #6" }),
    line({ ts: "2026-11-15T09:30:08Z", kind: "tool_call", tool: "write", input: { path: "src/daemon.ts" } }),
  ].join("\n");
  assert.equal(detectSource(log), "steps");
  const t = parseTrace(log);
  assert.equal(t.source, "steps");
  assert.deepEqual(t.steps.map((s) => s.kind), ["prompt", "thought", "tool_call", "tool_result", "tool_call"]);
  assert.equal(t.steps[2].loomCall, "submit_change");
  assert.deepEqual(t.steps[4].files, ["src/daemon.ts"]);
  assert.deepEqual(t.models, ["glm-5"]);
  assert.ok(!dropThoughts(log, "steps").includes("socket path"));
});

test("a summary written as prose stays plain text", () => {
  assert.equal(detectSource("## What I did\n- built the daemon\n- ran 145 tests\nses_e234aea74ffeC9SWwzuLeHBVPR"), "text");
});

test("intent: Mergery's own calls read as plain lines, even when the preview was cut short", () => {
  assert.equal(loomLine("claim_task", '{"taskId":3}'), "Claimed task #3");
  assert.equal(loomLine("declare_intent", '{"taskId":3,"paths":["src/a.ts","src/b.ts"],"description":"x"}'), "Said it would touch 2 files: src/a.ts, src/b.ts");
  assert.equal(loomLine("write_files", '{"workspace":"w","files":["a","b","c","d","e"],"message":"m"}'), "Wrote 5 files: a, b, c, d, …");
  assert.equal(loomLine("submit_change", '{"taskId":3,"title":"Add a \\"sliding\\" limiter","summary":"Adds…'), "Submitted the change “Add a \"sliding\" limiter”");
  assert.equal(loomLine("ask_human", '{"taskId":3,"question":"Must it be exact? Sliding log or…'), "Asked a person: “Must it be exact? Sliding log or…”");
  assert.equal(loomLine("review_change", '{"changeId":4,"verdict":"request_changes"}'), "Reviewed change #4: request changes");
  assert.equal(loomLine("run_checks", "{}"), "Ran the project's checks");
});

test("stated intent: the agent's plan, a reason per file and its summary, with no trace", () => {
  const acts = statedIntent({
    intents: [{ paths: '["src/db.js","src/api.js"]', description: "Trim titles where they are saved", created_at: 10 }, { paths: '["README.md"]', description: "", created_at: 20 }],
    explained: { "src/db.js": "Trim before insert so every caller is covered" },
    paths: ["src/db.js", "src/api.js"],
    summary: "Titles are trimmed before saving.\n\n## What changed\n- db.js",
    changeId: 7, submittedAt: 30, agentName: "ada",
  });
  assert.deepEqual(acts.map((a) => [a.kind, a.what, a.why ?? null, !!a.bookkeeping]), [
    ["loom", "Planned to change src/db.js, src/api.js", "Trim titles where they are saved", false],
    ["loom", "Planned to change README.md", null, true],
    ["edit", "src/db.js", "Trim before insert so every caller is covered", false],
    ["loom", "Submitted change #7", "Titles are trimmed before saving.", false],
  ]);
  assert.ok(acts.every((a) => a.stated && !("trace" in a) && a.agentName === "ada"));
  assert.deepEqual(acts.map((a) => a.seq), [1, 2, 3, 4], "each has its own number, so the page can link to it");
  // A file a trace already shows being edited isn't stated twice.
  const traced = statedIntent({ intents: [], explained: { "src/db.js": "why" }, paths: ["src/db.js"], summary: null, changeId: 7, submittedAt: 30, traced: ["/w/src/db.js"] });
  assert.deepEqual(traced.map((a) => a.what), ["Submitted change #7"]);
  assert.equal(traced[0].bookkeeping, true, "a submit with no summary only keeps the books");
});

/** An OTLP/JSON logs request as Claude Code sends it: event name in the body and in event.name, values as typed AnyValues. */
const kv = (key: string, v: unknown) => ({ key, value: typeof v === "number" ? { intValue: String(v) } : typeof v === "boolean" ? { boolValue: v } : { stringValue: String(v) } });
const ccRecord = (name: string, ms: number, seq: number, attrs: Record<string, unknown>) => ({
  timeUnixNano: String(ms * 1e6), observedTimeUnixNano: String(ms * 1e6), body: { stringValue: `claude_code.${name}` },
  attributes: [kv("session.id", "sess-1"), kv("event.name", name), kv("event.sequence", seq), ...Object.entries(attrs).map(([k, v]) => kv(k, v))],
});
const ccLogs = (records: unknown[]) => ({ resourceLogs: [{ resource: { attributes: [kv("service.name", "claude-code"), kv("service.version", "2.1.355")] }, scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events" }, logRecords: records }] }] });

test("OpenTelemetry logs from Claude Code become steps the Intent view reads", () => {
  const t0 = Date.parse("2026-12-23T03:00:00Z");
  const doc = ccLogs([
    // As captured from Claude Code 2.1.355 (attributes trimmed).
    ccRecord("user_prompt", t0, 29, { prompt: "Trim titles before saving", prompt_length: "25", "prompt.id": "p1" }),
    ccRecord("api_request", t0 + 500, 30, { model: "claude-opus-5-5", input_tokens: 1200, output_tokens: 80, cost_usd: 0.01 }),
    ccRecord("assistant_response", t0 + 1000, 31, { response: "Trimming in db.js covers every caller.", model: "claude-opus-5-5" }),
    ccRecord("tool_result", t0 + 2000, 32, { tool_name: "Edit", success: "true", tool_input: JSON.stringify({ file_path: "/w/src/db.js", old_string: "a", new_string: "b" }) }),
    ccRecord("tool_result", t0 + 3000, 33, { tool_name: "mcp_tool", success: "true", tool_parameters: JSON.stringify({ mcp_server_name: "mergery", mcp_tool_name: "submit_change" }), tool_input: JSON.stringify({ taskId: 7, summary: "Trim" }) }),
    ccRecord("tool_result", t0 + 4000, 34, { tool_name: "Bash", success: "false", error: "exit 1", tool_input: JSON.stringify({ command: "npm test" }) }),
    ccRecord("plugin_loaded", t0, 1, { plugin: "x" }),
  ]);
  const lines = otlpLogLines(doc);
  assert.deepEqual(lines.map((l) => JSON.parse(l.line).kind), ["prompt", "message", "tool_call", "tool_call", "tool_call", "error"]);
  assert.ok(lines.every((l) => l.session === "sess-1" && l.agent === "claude-code"));
  const text = lines.map((l) => l.line).join("\n");
  const parsed = parseTrace(text, "steps");
  assert.equal(parsed.sessionId, "sess-1");
  assert.equal(parsed.tokensIn, 1200, "usage rides on the batch's last line");
  assert.equal(parsed.steps.find((x) => x.tool === "mcp__mergery__submit_change")?.loomCall, "submit_change");
  const it = intentOf(parsed.steps, { paths: ["src/db.js"], taskId: 7 });
  assert.equal(it.asks[0].text, "Trim titles before saving");
  assert.equal(it.acts[0].kind, "edit");
  assert.match(it.acts[0].why ?? "", /covers every caller/);
  assert.deepEqual(mentionsOf(text), { tasks: [7], changes: [] });
  // Without OTEL_LOG_USER_PROMPTS the prompt is redacted: the step says how to turn it on.
  const quiet = otlpLogLines(ccLogs([ccRecord("user_prompt", t0, 1, { prompt: "<REDACTED>" })]));
  assert.match(JSON.parse(quiet[0].line).text, /OTEL_LOG_USER_PROMPTS=1/);
});

test("OpenTelemetry logs from Codex: conversation.id, arguments and output", () => {
  const rec = (name: string, ms: number, attrs: Record<string, unknown>) => ({ timeUnixNano: String(ms * 1e6), attributes: [kv("event.name", `codex.${name}`), kv("conversation.id", "conv-9"), ...Object.entries(attrs).map(([k, v]) => kv(k, v))] });
  const lines = otlpLogLines({ resourceLogs: [{ resource: { attributes: [kv("service.name", "codex_cli_rs")] }, scopeLogs: [{ logRecords: [
    rec("user_prompt", 1000, { prompt: "Fix the flaky test" }),
    rec("tool_result", 2000, { tool_name: "apply_patch", arguments: JSON.stringify({ input: "*** Begin Patch\n*** Update File: test/a.test.ts\n" }), output: "Done", success: "true", mcp_server: "" }),
    rec("tool_result", 3000, { tool_name: "update_change", arguments: JSON.stringify({ changeId: 12 }), output: "{}", success: "true", mcp_server: "mergery" }),
    rec("agent_response", 4000, { response: "Fixed: the test waited on a real timer." }),
  ] }] }] });
  assert.ok(lines.every((l) => l.agent === "codex" && l.session === "conv-9"));
  assert.deepEqual(lines.map((l) => [JSON.parse(l.line).kind, JSON.parse(l.line).tool ?? null]), [
    ["prompt", null], ["tool_call", "apply_patch"], ["tool_result", "apply_patch"], ["tool_call", "mcp__mergery__update_change"], ["tool_result", "mcp__mergery__update_change"], ["message", null]]);
  assert.deepEqual(mentionsOf(lines.map((l) => l.line).join("\n")).changes, [12]);
});

test("otelSetup: environment variables for Claude Code, an [otel] block for Codex", () => {
  const cc = otelSetup("https://mergery.dev", "acme", "claude-code", "$MERGERY_KEY") as any;
  assert.equal(cc.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, "https://mergery.dev/api/projects/acme/otlp/v1/logs");
  assert.equal(cc.env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL, "http/json");
  assert.equal(cc.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS, "Authorization=Bearer $MERGERY_KEY");
  assert.match(cc.shell, /^export CLAUDE_CODE_ENABLE_TELEMETRY="1"$/m);
  const named = otelSetup("https://mergery.dev", "acme", "claude-code", "k", "builder-2") as any;
  assert.equal(named.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS, "Authorization=Bearer k,X-Loom-Agent=builder-2");
  const cx = otelSetup("https://mergery.dev", "acme", "codex", "k") as any;
  assert.match(cx.toml, /^\[otel\]\nlog_user_prompt = true\n/);
  assert.match(cx.toml, /endpoint = "https:\/\/mergery\.dev\/api\/projects\/acme\/otlp\/v1\/logs", protocol = "json", headers = \{ "Authorization" = "Bearer k" \}/);
});

test("session links: https only, and an Agent-Session commit trailer (or Claude Code's Claude-Session) names one", () => {
  assert.equal(sessionUrlOf(undefined), undefined);
  assert.equal(sessionUrlOf(""), null);
  assert.equal(sessionUrlOf(null), null);
  assert.equal(sessionUrlOf(" https://claude.ai/code/session_01Abc "), "https://claude.ai/code/session_01Abc");
  assert.throws(() => sessionUrlOf("javascript:alert(1)"), /https link/);
  assert.throws(() => sessionUrlOf("http://example.com/s"), /https link/);
  assert.throws(() => sessionUrlOf(`https://x.dev/${"a".repeat(600)}`), /500/);
  const msg = "Trim titles\n\nBody text.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01Abc\n";
  assert.equal(sessionTrailer(msg), "https://claude.ai/code/session_01Abc");
  assert.equal(sessionTrailer("Fix\n\nAgent-Session: https://ci.example.com/runs/7"), "https://ci.example.com/runs/7");
  assert.equal(sessionTrailer("no trailer here"), null);
  assert.equal(sessionTrailer("Claude-Session: javascript:alert(1)"), null);
});
