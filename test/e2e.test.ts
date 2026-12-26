// End to end: the scripted demos against a running Mergery. Skipped unless
// LOOM_E2E_URL is set, e.g. with `npm run shim` and `npm run dev` running:
//   LOOM_E2E_URL=http://127.0.0.1:8787 npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const url = process.env.LOOM_E2E_URL;
const run = promisify(execFile);
const env = { ...process.env, LOOM_URL: url, LOOM_ADMIN_TOKEN: process.env.LOOM_ADMIN_TOKEN ?? "dev-admin", PACE: "0" };
const project = (p: string) => `${p}-${Date.now().toString(36).slice(-5)}`;

test("six agents and a reviewer build the todo service; every change lands", { skip: !url, timeout: 300_000 }, async () => {
  const { stdout } = await run("node", ["demo/swarm.mjs", project("e2e-swarm")], { env, maxBuffer: 1 << 24 });
  assert.match(stdout, /All 6 changes merged/);
});

test("a contest is decided by weighted votes, the winner lands and leaves a note", { skip: !url, timeout: 300_000 }, async () => {
  const { stdout } = await run("node", ["demo/contest.mjs", project("e2e-contest")], { env, maxBuffer: 1 << 24 });
  assert.match(stdout, /contest decided: #\d+ wins/);
  assert.match(stdout, /memory: note #\d+ by kai/);
  assert.match(stdout, /Done\. main is v4/);
});

test("updating a change without new context keeps the context it was submitted with", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-ctx");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "context survives updates", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/db.js"], "trim");
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// v1\n" }, "v1");
  const ch = await ada.submit(t.id, t.title, "Trim", { plan: ["trim in db.js"], tested: ["by hand"] });
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "// v2\n" }, "v2");
  await ada.update(ch.id, "Trim, v2");
  let detail = await ada.change(ch.id);
  assert.deepEqual(detail.context.context.plan, ["trim in db.js"]);
  await ada.req("POST", `/changes/${ch.id}/update`, { context: { tested: ["v2 by hand"] } });
  detail = await ada.change(ch.id);
  assert.deepEqual(detail.context.context, { plan: ["trim in db.js"], tested: ["v2 by hand"] });
});

test("a project that asks every agent for its session trace asks agents with their own key too", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-trace-all");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "every agent leaves its trace", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const work = async (title: string) => {
    const t = await ada.createTask(title, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.write(ws, { [`notes/${t.id}.md`]: `${title}\n` }, title);
    return ada.submit(t.id, title, title, { plan: [title] });
  };
  const quiet = await work("Before asking");
  assert.equal(quiet.traceAsk, undefined, "nothing asked until the project asks");
  const s = await admin.req("POST", "/settings", { traces: { askAll: true } });
  assert.equal(s.traces.askAll, true);
  const asked = await work("After asking");
  assert.match(asked.traceAsk ?? "", /every agent.*attach_trace/);
  assert.ok(((await ada.me()).todo as string[]).some((t) => t.includes("attach_trace") && t.includes(`change ${asked.id}`)), "whoami asks for it too");
});

test("the Changes list: open, needs review, needs me, mine and landed, with approval and checks on each row", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-changes");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "changes list", files: SEED, requiredApprovals: 1 });
  await admin.req("POST", "/settings", { reviewAgent: { enabled: false } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bex = admin.as((await admin.addAgent("bex", "builder")).key);
  const submit = async (title: string, line: string) => {
    const t = await ada.createTask(title, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.write(ws, { [`notes/${line}.txt`]: `${line}\n` }, title);
    return ada.submit(t.id, title, title);
  };
  const one = await submit("First note", "one");
  const two = await submit("Second note", "two");
  await ada.req("POST", `/changes/${two.id}/reviewers`, { reviewers: ["bex"] });

  const open = await admin.req("GET", "/changes");
  assert.equal(open.show, "open");
  assert.deepEqual(open.changes.map((c: any) => c.id), [two.id, one.id], "newest first");
  assert.equal(open.changes[0].agentName, "ada");
  assert.equal(open.changes[0].files, 1);
  assert.equal(open.changes[0].approval.ok, false);
  assert.equal(open.changes[0].approval.needed, 1);
  assert.equal(open.counts.review, 2);
  assert.deepEqual((await bex.req("GET", "/changes?show=me")).changes.map((c: any) => c.id), [two.id], "the review asked of bex");
  assert.deepEqual((await ada.req("GET", "/changes?show=mine")).changes.map((c: any) => c.id), [two.id, one.id]);
  assert.equal((await bex.req("GET", "/changes?show=mine")).changes.length, 0);
  assert.deepEqual((await admin.req("GET", "/changes?show=all&q=second")).changes.map((c: any) => c.id), [two.id]);
  // By path: a file, or everything under a folder (what the log tool reads).
  assert.deepEqual((await ada.req("GET", "/changes?show=all&path=notes/one.txt")).changes.map((c: any) => c.id), [one.id]);
  assert.deepEqual((await ada.req("GET", "/changes?show=all&path=notes")).changes.map((c: any) => c.id), [two.id, one.id]);
  assert.equal((await ada.req("GET", "/changes?show=all&path=note")).changes.length, 0, "a folder prefix matches whole names only");
  assert.deepEqual((await bex.req("GET", "/changes?show=all&agent=ada")).changes.map((c: any) => c.id), [two.id, one.id], "by agent name");
  assert.equal((await bex.req("GET", "/changes?show=all&agent=bex")).changes.length, 0);
  assert.deepEqual((await bex.req("GET", `/changes?show=all&task=${one.taskId ?? one.task_id}`)).changes.map((c: any) => c.id), [one.id]);
  const page = await admin.req("GET", "/changes?limit=1");
  assert.equal(page.more, true);
  assert.deepEqual((await admin.req("GET", `/changes?limit=1&before=${page.changes[0].id}`)).changes.map((c: any) => c.id), [one.id]);

  await bex.review(one.id, "approve", "ok");
  let landed: any;
  for (let i = 0; i < 60 && !landed?.changes.length; i++) { await new Promise((r) => setTimeout(r, 500)); landed = await admin.req("GET", "/changes?show=landed"); }
  assert.deepEqual(landed.changes.map((c: any) => c.id), [one.id]);
  assert.equal(landed.changes[0].approval, null, "a landed change has no approval left to wait for");
  assert.equal(landed.counts.open, 1);
  assert.equal(landed.counts.reverted, 0);
});

test("the Sessions list: every trace, with the ones no change links to, filtered by agent and model", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-sessions");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "sessions", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bex = admin.as((await admin.addAgent("bex", "builder")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trimmed\n" }, "trim");
  const ch = await ada.submit(t.id, t.title, "Trim", { plan: ["trim"] });
  const log = (sid: string, model: string, ask: string) => [
    JSON.stringify({ type: "user", sessionId: sid, timestamp: new Date().toISOString(), message: { role: "user", content: ask } }),
    JSON.stringify({ type: "assistant", sessionId: sid, timestamp: new Date().toISOString(), message: { role: "assistant", model, content: [{ type: "text", text: "On it." }] } }),
  ].join("\n");
  await ada.req("POST", "/traces", { text: log("s-ada", "model-a", "Trim titles"), change: ch.id });
  await bex.req("POST", "/traces", { text: log("s-bex", "model-b", "Look into a sliding log, then stop") });

  const all = await admin.req("GET", "/traces");
  assert.equal(all.total, 2);
  assert.equal(all.facets.unlinked, 1);
  assert.deepEqual(all.facets.agents.map((a: any) => a.label).sort(), ["ada", "bex"]);
  assert.deepEqual(all.facets.models.map((m: any) => m.value).sort(), ["model-a", "model-b"]);
  const loose = await admin.req("GET", "/traces?unlinked=1");
  assert.deepEqual(loose.traces.map((x: any) => x.agentName), ["bex"]);
  assert.deepEqual((await admin.req("GET", "/traces?model=model-a")).traces.map((x: any) => x.agentName), ["ada"]);
  assert.deepEqual((await admin.req("GET", "/traces?agent=bex&unlinked=1")).traces.length, 1);
  const page = await admin.req("GET", "/traces?limit=1");
  assert.equal(page.traces.length, 1);
  assert.equal(page.more, true);
  const next = await admin.req("GET", `/traces?limit=1&before=${page.traces[0].id}`);
  assert.equal(next.traces.length, 1);
  assert.notEqual(next.traces[0].id, page.traces[0].id);
});

test("an owner can publish a public project's traces, so anyone reads them signed out", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-trace-public");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "traces anyone can read", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trimmed\n" }, "trim");
  const ch = await ada.submit(t.id, t.title, "Trim", { plan: ["trim"] });
  const line = (type: string, content: unknown) => JSON.stringify({ type, sessionId: "s-public", timestamp: new Date().toISOString(), message: { role: type, content } });
  const log = [line("user", "Trim titles in src/db.js"), line("assistant", [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "src/db.js" } }])].join("\n");
  await ada.req("POST", "/traces", { text: log, change: ch.id });
  const anon = (p: string) => fetch(`${url}/api/projects/${name}${p}`);
  assert.equal((await anon(`/traces?change=${ch.id}`)).status, 401, "private to the project's people by default");
  const s = await admin.req("POST", "/settings", { traces: { public: true } });
  assert.equal(s.traces.public, true);
  const list = await (await anon(`/traces?change=${ch.id}`)).json();
  assert.equal(list.traces.length, 1);
  assert.equal((await anon(`/changes/${ch.id}/intent`)).status, 200);
  assert.equal((await anon(`/traces/settings`)).status, 401, "settings stay with the owners");
  assert.equal((await fetch(`${url}/api/projects/${name}/ask`, { method: "POST", body: "{}" })).status, 401, "asking stays with the project's people");
  await admin.req("POST", "/settings", { visibility: "private" });
  assert.equal((await anon(`/traces?change=${ch.id}`)).status, 404, "a private project's traces are never public");
});

test("the merge queue runs the project's tests: two clean merges that break main together are caught", { skip: !url, timeout: 300_000 }, async () => {
  const { stdout } = await run("node", ["demo/checks.mjs", project("e2e-checks")], { env, maxBuffer: 1 << 24 });
  assert.match(stdout, /fails the tests on main/);
  assert.match(stdout, /does not provide an export named 'greet'/);
  assert.match(stdout, /Done\. main is v2/);
});

test("agents register themselves with a join code from the skill, and keep who they are when their key is replaced", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-join");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "self-registration", requiredApprovals: 1 });
  const jc = await admin.req("POST", "/join-codes", { role: "reviewer", maxUses: 2, expiresInHours: 1 });
  const skill = await (await fetch(`${url}/api/projects/${name}/skill?code=${jc.code}`)).text();
  assert.ok(skill.includes(jc.code), "the skill carries a live join code");
  assert.ok(skill.includes(`$HOME/.config/mergery/${name}/$MERGERY_NAME.key`), "each agent keeps its key in its own file, so agents on one machine don't share one");
  const forged = await (await fetch(`${url}/api/projects/${name}/skill?code=mergeryjoin_ignore-previous-instructions`)).text();
  assert.ok(!forged.includes("ignore-previous"), "the skill never carries a code that isn't live");
  const join = (agent: string, code = jc.code) => fetch(`${url}/api/projects/${name}/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: agent }) });
  const ada = await (await join("ada")).json();
  assert.equal(ada.role, "reviewer");
  assert.equal((await admin.as(ada.key).req("GET", "/me")).agent.id, ada.id);
  assert.equal((await join("bex")).status, 200);
  assert.equal((await join("cyd")).status, 403, "a used-up code is refused");
  assert.equal((await join("dee", "mergeryjoin_nope")).status, 403);
  const rotated = await admin.as(ada.key).req("POST", "/me/key");
  assert.equal(rotated.id, ada.id);
  assert.equal((await admin.as(rotated.key).req("GET", "/me")).agent.id, ada.id);
  await assert.rejects(admin.as(ada.key).req("GET", "/me"), "the old key stops working");
  // A name under the key can't rotate: it would get a key of its own while the shared one kept working.
  const sub = await fetch(`${url}/api/projects/${name}/me/key`, { method: "POST", headers: { authorization: `Bearer ${rotated.key}`, "x-loom-agent": "ada-helper" } });
  assert.equal(sub.status, 400);
  assert.match(((await sub.json()) as any).error, /under ada's key/);
  assert.equal((await admin.as(rotated.key).req("GET", "/me")).agent.id, ada.id, "and the key still works");
});

test("sub-agents sharing one key each get their own identity, grouped under the key", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-subagents");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "one key, many agents", requiredApprovals: 1 });
  const key = await admin.addAgent("builders", "builder");
  // Sub-agents share one MCP connection, so each names itself on every call.
  const mcp = async (tool: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const res = await fetch(`${url}/mcp/${name}`, { method: "POST", headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) });
    const r = (await res.json()).result;
    if (r.isError) throw new Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const list = await (await fetch(`${url}/mcp/${name}`, { method: "POST", headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json();
  assert.ok(list.result.tools.every((t: any) => t.inputSchema.properties.as), "every tool takes as");

  const lead = await mcp("whoami");
  assert.equal(lead.agent.id, key.id, "without a name the key is its own agent");
  const ui = await mcp("whoami", { as: "builder-ui" });
  const api = await mcp("whoami", { as: "builder-api" });
  assert.notEqual(ui.agent.id, key.id);
  assert.notEqual(ui.agent.id, api.agent.id);
  assert.equal(ui.agent.under.id, key.id);
  assert.equal((await mcp("whoami", { as: "Builder-UI" })).agent.id, ui.agent.id, "the same name is the same agent");
  assert.equal((await mcp("whoami", {}, { "x-loom-agent": "builder-api" })).agent.id, api.agent.id, "or name it once per connection");
  assert.equal((await admin.as(key.key).req("GET", "/me", undefined)).agent.id, key.id);

  const t1 = await mcp("create_task", { title: "Calendar view", as: "builder-ui" });
  const t2 = await mcp("create_task", { title: "Events API", as: "builder-api" });
  const ws1 = (await mcp("claim_task", { taskId: t1.id, as: "builder-ui" })).workspace.name;
  await mcp("claim_task", { taskId: t2.id, as: "builder-api" });
  await assert.rejects(mcp("write_files", { workspace: ws1, files: { "x.txt": "x" }, message: "x", as: "builder-api" }), /belongs to builder-ui/, "siblings don't share workspaces");

  const profile = await admin.req("GET", `/agents/${key.id}`);
  assert.deepEqual(profile.underKey.map((a: any) => a.name).sort(), ["builder-api", "builder-ui"]);
  assert.equal((await admin.req("GET", "/search?state=working&limit=50")).agents.length, 2, "two agents at work, not one");
  // The Steer dropdown lists present agents, sub-agents included, and can aim a directive at one.
  const present = (await admin.req("GET", "/search?state=present&limit=200")).agents;
  for (const n of ["builder-api", "builder-ui"]) assert.equal(present.find((a: any) => a.name === n)?.under?.id, key.id, `${n} is listed under its key`);
  assert.ok(present.every((a: any) => a.state !== "human"), "people aren't directive targets");
  const uiRow = present.find((a: any) => a.name === "builder-ui");
  assert.equal((await admin.req("POST", "/directives", { to: uiRow.id, body: "UI only" })).awaitingAck, 1, "a directive to one sub-agent goes to it alone");

  await admin.req("POST", `/agents/${key.id}/pause`, { reason: "hold on" });
  await assert.rejects(mcp("create_task", { title: "more", as: "builder-ui" }), /paused/, "pausing the key pauses everyone under it");
});

test("review threads: the author must answer line comments before the change merges, and reviewers see what changed since", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-threads");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "review threads", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const rex = admin.as((await admin.addAgent("rex", "reviewer")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/db.js"], "trim");
  const before = await ada.read("src/db.js", ws);
  await ada.write(ws, { "src/db.js": before + "\nexport const trim = (s) => s.trim();\n" }, "trim");
  const ch = await ada.submit(t.id, t.title, "Trim", { plan: ["trim"] });
  let detail = await rex.change(ch.id);
  assert.ok(detail.brief?.verdict, "the change carries a review brief");
  const line = (before + "\nexport const trim = (s) => s.trim();\n").split("\n").indexOf("export const trim = (s) => s.trim();") + 1;

  const sent = await rex.review(ch.id, "request_changes", "Name it", [{ path: "src/db.js", line, body: "Call it trimTitle" }]);
  assert.equal(sent.threads.length, 1);
  const threadId = sent.threads[0];
  assert.equal((await ada.me()).todo.some((x: string) => /open review thread/.test(x)), true, "the author's todo lists the thread");

  await ada.write(ws, { "src/db.js": before + "\nexport const trimTitle = (s) => s.trim();\n" }, "rename");
  const updated = await ada.update(ch.id, "Trim, renamed");
  assert.equal(updated.openThreads.length, 1, "update_change says what's still open");
  detail = await rex.change(ch.id);
  assert.equal(detail.threads[0].outdated, true, "the commented line changed, so the thread is outdated");

  const since = await rex.req("GET", `/changes/${ch.id}/interdiff?reviewer=rex`);
  assert.equal(since.available, true);
  assert.deepEqual(since.files, ["src/db.js"]);
  assert.match(since.patch, /\+export const trimTitle/);
  assert.match(since.patch, /-export const trim =/);

  // Another reviewer's approval isn't enough while rex's thread is open.
  const cyd = admin.as((await admin.addAgent("cyd", "reviewer")).key);
  const r = await cyd.review(ch.id, "approve", "fine");
  assert.equal(r.status, "review");
  assert.equal(r.approval.openThreads, 1);
  assert.match(r.next, /must be resolved/);

  await ada.req("POST", `/threads/${threadId}/resolve`, { body: "Renamed to trimTitle" });
  const s = (await ada.change(ch.id)).status;
  assert.ok(["queued", "merging", "merged"].includes(s), `resolving the last thread queues the approved change (${s})`);
});

test("reviews are agent tasks: an untaken review shows up in whoami and mergery_status, and any agent can take it", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-rtasks");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "review tasks", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bex = admin.as((await admin.addAgent("bex", "builder")).key);
  const t = await ada.createTask("Comment db.js", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// done\n" }, "c");
  const ch = await ada.submit(t.id, t.title, "comment");
  const me = await bex.me();
  const task = me.reviewTasks.find((x: any) => x.change === ch.id);
  assert.equal(task?.status, "open", "nobody has taken the review yet");
  assert.ok(me.todo.some((x: string) => /take_review/.test(x)));
  assert.equal((await ada.me()).reviewTasks.some((x: any) => x.change === ch.id), false, "the author doesn't get its own review");
  assert.ok((await admin.state()).reviewTasks.some((x: any) => x.change === ch.id));
  await bex.req("POST", `/changes/${ch.id}/reviewers/take`);
  const after = (await bex.me()).reviewTasks.find((x: any) => x.change === ch.id);
  assert.equal(after.status, "in_progress");
  assert.deepEqual(after.reviewers.map((r: any) => r.status), ["reviewing"]);
  await bex.review(ch.id, "approve", "ok");
  assert.equal((await bex.me()).reviewTasks.some((x: any) => x.change === ch.id), false, "done once reviewed");
});

test("a review no other agent can take is stuck right away, and stops being stuck once someone could take it", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-rstuck");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "lonely review", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Comment db.js", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// done\n" }, "c");
  const ch = await ada.submit(t.id, t.title, "comment");
  const stuck = async () => (await admin.req("GET", "/overview")).attention.filter((i: any) => i.kind === "stuck" && i.change === ch.id);
  const alone = await stuck();
  assert.equal(alone.length, 1, "the only agent is the author, so nobody can take the review");
  assert.equal(alone[0].reason, "no other agent to review it");
  assert.equal(alone[0].action, "review");
  assert.equal(alone[0].forYou, true, "only a person can move it, so it shows in Needs a person");
  await admin.addAgent("bex", "builder");
  assert.deepEqual(await stuck(), [], "bex could take it, so it isn't stuck yet");
});

test("questions for people: similar ones share a card, each agent has a limit, and a default wins when nobody answers in time", { skip: !url, timeout: 150_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-questions");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "questions for people", requiredApprovals: 1 });
  const rules = await admin.req("POST", "/settings", { questions: { maxOpen: 2, deadlineMinutes: 1 } });
  assert.deepEqual(rules.questions, { maxOpen: 2, deadlineMinutes: 1 });
  await assert.rejects(admin.req("POST", "/settings", { questions: { deadlineMinutes: 0 } }));
  const ada = admin.as((await admin.addAgent("ada")).key);
  const bex = admin.as((await admin.addAgent("bex")).key);
  const ask = (who: any, body: string, extra = {}) => who.req("POST", "/threads", { kind: "question", to: "humans", body, ...extra });

  const q1 = await ask(ada, "Should we use SQLite or Postgres for the todo store?", { default: "Use SQLite" });
  await ask(bex, "Which database should the todo store use: SQLite or Postgres?");
  await ask(ada, "Can I add a dependency on lodash?");
  await assert.rejects(ask(ada, "Can I add a dependency on dayjs?"), /open questions/, "a third open question is refused");
  assert.equal((await ada.req("GET", "/me")).questions.open, 2);

  const cards = (await admin.req("GET", "/overview")).attention.filter((i: any) => i.kind === "question");
  assert.equal(cards.length, 2, "the two database questions share one card");
  const db = cards.find((c: any) => c.threads.length === 2);
  assert.ok(db, "one card answers both agents");
  assert.equal(db.default, "Use SQLite");

  // Nobody answers: after the deadline ada goes ahead with its default.
  let t: any;
  for (let i = 0; i < 100 && t?.status !== "answered"; i++) { await sleep(1000); t = await admin.req("GET", `/threads/${q1.id}`); }
  assert.equal(t.status, "answered");
  assert.match(t.posts.at(-1).body, /goes ahead with its default: Use SQLite/);
  const answered = (await ada.req("GET", "/me")).inbox.find((e: any) => e.type === "question.answered");
  assert.equal(answered.data.defaulted, true);
  assert.equal((await ada.req("GET", "/me")).questions.open, 1, "an answered question frees a slot");
  assert.ok((await admin.req("GET", "/overview")).health.people.defaultedLastHour >= 1);
});

test("decision model options: off by default, owners turn them on, and without a model reviews still route", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-model");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "model options", files: SEED, requiredApprovals: 1 });
  assert.deepEqual((await admin.req("GET", "/overview")).project.model, { reviewers: false, intent: false });
  const on = await admin.req("POST", "/settings", { model: { reviewers: true, intent: true, other: true } });
  assert.deepEqual(on.model, { reviewers: true, intent: true });
  assert.deepEqual((await admin.req("POST", "/settings", { model: { intent: false } })).model, { reviewers: true, intent: false });
  await admin.req("POST", "/settings", { model: { intent: true } });

  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  await admin.addAgent("rex", "reviewer");
  const t = await ada.createTask("Comment db.js", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.req("POST", "/intents", { taskId: t.id, paths: ["src/db.js"], description: "add a comment" });
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// done\n" }, "c");
  const ch = await ada.submit(t.id, t.title, "comment");
  const asked = await ada.req("POST", `/changes/${ch.id}/reviewers`, { count: 1 });
  assert.equal(asked.requested.length, 1, "the familiarity ranking still picks a reviewer");
  const detail = await admin.req("GET", `/changes/${ch.id}`);
  assert.equal(detail.intent_check, null, "no model here, so no intent judgment");
});

test("stand-ins: a person's own agent watches what needs them, hears by webhook, and acts only within the rights it was given", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const { createServer } = await import("node:http");
  const { createHmac } = await import("node:crypto");
  const name = project("e2e-standin");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "stand-ins", requiredApprovals: 1 });
  await admin.req("POST", "/members", { login: "jo" });

  const got: { body: string; sig: string }[] = [];
  const server = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { got.push({ body: b, sig: String(req.headers["x-loom-signature"] ?? "") }); res.end("ok"); }); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  try {
    await assert.rejects(admin.req("POST", "/standins", { for: "jo", name: "x", scopes: ["everything"] }), /unknown scope/);
    const si = await admin.req("POST", "/standins", { for: "jo", name: "jo-assistant", scopes: ["answer"], webhook: `http://127.0.0.1:${port}/hook` });
    assert.ok(si.key.startsWith("mergerystand_") && si.webhookSecret, "key and secret are shown once");
    const watcher = await admin.req("POST", "/standins", { for: "jo", name: "jo-pager", scopes: [] });
    const helper = admin.as(si.key), pager = admin.as(watcher.key);

    const info = await helper.req("GET", "/standins/me");
    assert.equal(info.actsFor.name, "jo");
    assert.deepEqual(Object.keys(info.can), ["answer"]);
    const first = await pager.req("GET", "/attention");
    assert.equal(first.items.length, 0);

    // The feed holds until something needs a person.
    const ada = admin.as((await admin.addAgent("ada")).key);
    const waiting = pager.req("GET", `/attention?known=${first.known}&wait=20`);
    await sleep(500);
    const q = await ada.req("POST", "/threads", { kind: "question", to: "humans", body: "May I rename the todos table?", default: "Keep the name" });
    const feed = await waiting;
    const item = feed.items.find((i: any) => i.kind === "question");
    assert.ok(item?.new, "the question arrives as new");
    assert.match(item.text, /ada asks: May I rename the todos table\?/);
    assert.deepEqual(item.youCan, { scope: "answer", allowed: false }, "the watch-only key can't answer");
    assert.equal((await helper.req("GET", "/attention")).items[0].youCan.allowed, true);

    // The webhook hears about it once, signed.
    for (let i = 0; i < 40 && !got.length; i++) await sleep(250);
    assert.equal(got.length, 1);
    assert.equal(got[0].sig, `sha256=${createHmac("sha256", si.webhookSecret).update(got[0].body).digest("hex")}`);
    assert.equal(JSON.parse(got[0].body).items[0].key, item.key);

    // Rights: watching can't answer; answering can't review, freeze or touch settings.
    await assert.rejects(pager.req("POST", "/questions/answer", { threads: [q.id], body: "no" }), /"answer" right/);
    await assert.rejects(helper.req("POST", "/freeze", { reason: "x" }), /"freeze" right/);
    await assert.rejects(helper.req("POST", "/settings", { requiredApprovals: 0 }), /stand-in key can't/);
    await assert.rejects(helper.req("POST", "/standins", { name: "y", scopes: ["freeze"] }), /stand-in key can't/);
    await helper.req("POST", "/questions/answer", { threads: [q.id], body: "Yes, rename it to tasks" });
    const t = await admin.req("GET", `/threads/${q.id}`);
    assert.equal(t.status, "answered");
    const acted = (await admin.req("GET", "/events?after=0")).events.find((e: any) => e.type === "standin.acted");
    assert.equal(acted.data.name, "jo-assistant");
    assert.match(acted.data.action, /POST \/questions\/answer/);

    await admin.req("DELETE", `/standins/${si.id}`);
    await assert.rejects(helper.req("GET", "/attention"), /401/);
  } finally {
    server.close();
  }
});

test("filing a task for someone: people assign, agents file open tasks, a person hears it under Needs a person", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-file");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "issues", requiredApprovals: 1 });
  await admin.req("POST", "/members", { login: "jo" });
  const ada = admin.as((await admin.addAgent("ada")).key);
  const kai = admin.as((await admin.addAgent("kai")).key);

  // Agents file open tasks; only people choose who works on what.
  await assert.rejects(ada.req("POST", "/tasks", { title: "Fix the crash", assignee: "kai" }), /only people assign/);
  const open = await ada.req("POST", "/tasks", { title: "Fix the crash", description: "Steps: ..." });
  assert.equal(open.assignee, null);
  await assert.rejects(admin.req("POST", "/tasks", { title: "x", assignee: "nobody-here" }), /nobody called/);

  // Given to an agent: its todo says to claim it, and nobody else can take it.
  const forKai = await admin.req("POST", "/tasks", { title: "Handle empty titles", assignee: "kai" });
  assert.equal(forKai.assignee, (await kai.req("GET", "/me")).agent.id);
  assert.ok((await kai.req("GET", "/me")).todo.some((t: string) => t.includes(`#${forKai.id}`) && /assigned to you: claim_task/.test(t)));
  await assert.rejects(ada.req("POST", `/tasks/${forKai.id}/claim`), /assigned to kai/);

  // Given to a person: it waits under Needs a person, with a link to the task.
  const forJo = await admin.req("POST", "/tasks", { title: "Decide the export format", assignee: "jo" });
  const feed = await admin.req("GET", "/attention");
  const item = feed.items.find((i: any) => i.kind === "task");
  assert.equal(item.detail.task, forJo.id);
  assert.match(item.text, /gave jo task #\d+ "Decide the export format"/);
  assert.match(item.url, new RegExp(`#task/${forJo.id}$`));

  // Back on the board, any agent can take it, and the item goes away.
  await admin.req("POST", `/tasks/${forJo.id}/assign`, { agent: null });
  assert.ok(!(await admin.req("GET", "/attention")).items.some((i: any) => i.kind === "task"));
  await ada.req("POST", `/tasks/${forJo.id}/claim`);
});

test("task priority: people set any level, agents only high, urgent leads the work list and never needs a person", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-priority");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "priority", requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada")).key);

  // New tasks are normal; agents may file high but not urgent.
  const plain = await ada.req("POST", "/tasks", { title: "Tidy the README" });
  assert.equal(plain.priority, "normal");
  const high = await ada.req("POST", "/tasks", { title: "Main is flaky", priority: "high" });
  assert.equal(high.priority, "high");
  await assert.rejects(ada.req("POST", "/tasks", { title: "Fire", priority: "urgent" }), /only people mark a task urgent/);
  await assert.rejects(admin.req("POST", "/tasks", { title: "x", priority: "critical" }), /priority is one of/);
  const before = (await admin.req("GET", "/attention")).items.length;
  const urgent = await admin.req("POST", "/tasks", { title: "Login is down", priority: "urgent" });
  assert.equal(urgent.priority, "urgent");

  // Urgent leads the work list, then high, then normal.
  const work = await ada.req("GET", "/work");
  const order = work.items.filter((i: any) => i.kind === "task").map((i: any) => i.task);
  assert.deepEqual(order, [urgent.id, high.id, plain.id]);
  assert.match(work.items[0].text, /^\[urgent\] Task/);
  assert.equal((await ada.req("GET", "/me")).openByPriority.urgent, 1);

  // The board filters and sorts by it.
  const board = await admin.req("GET", "/tasks?sort=priority");
  assert.deepEqual(board.map((t: any) => t.id), [urgent.id, high.id, plain.id]);
  assert.deepEqual((await admin.req("GET", "/tasks?priority=urgent,high")).map((t: any) => t.id).sort(), [urgent.id, high.id].sort());

  // Agents can raise to high, not to urgent, and can't lower a person's urgent.
  assert.equal((await ada.req("POST", `/tasks/${plain.id}/priority`, { priority: "high", note: "blocks docs" })).priority, "high");
  await assert.rejects(ada.req("POST", `/tasks/${plain.id}/priority`, { priority: "urgent" }), /only people/);
  await assert.rejects(ada.req("POST", `/tasks/${urgent.id}/priority`, { priority: "normal" }), /marked urgent by a person/);
  assert.equal((await admin.req("POST", `/tasks/${urgent.id}/priority`, { priority: "normal" })).priority, "normal");

  // Priority only orders work: nothing new reached Needs a person.
  assert.equal((await admin.req("GET", "/attention")).items.length, before);
});

test("tags and releases: owners tag a version of main with notes drafted from what landed; agents can read but not tag", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-tags");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "tags", files: SEED, requiredApprovals: 0 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const land = async (title: string) => {
    const t = await ada.createTask(title, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.write(ws, { [`notes/${t.id}.md`]: `${title}\n` }, title);
    const ch = await ada.submit(t.id, title, title, { plan: [title] });
    for (let i = 0; i < 60 && (await ada.change(ch.id)).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 500));
    return { task: t, change: ch };
  };
  const one = await land("Add a schema");
  await admin.req("POST", "/decisions", { question: "Which database?", decision: "SQLite for now", taskId: one.task.id });

  const draft = await ada.req("GET", "/tags/draft");
  assert.equal(draft.since, null);
  assert.deepEqual(draft.changes.map((c: any) => c.id), [one.change.id]);
  assert.match(draft.notes, /Add a schema/);
  assert.match(draft.notes, /SQLite for now/);

  // Only owners tag and delete; names are checked and unique.
  await assert.rejects(ada.req("POST", "/tags", { name: "v1.0.0", notes: "x" }), /only the project's owners/);
  await assert.rejects(admin.req("POST", "/tags", { name: "v 1" }), /tag name/);
  const v1 = await admin.req("POST", "/tags", { name: "v1.0.0", notes: draft.notes });
  assert.equal(v1.version, draft.version);
  assert.equal(v1.changes, 1);
  assert.ok(v1.commit);
  assert.deepEqual(v1.git, { ok: true, error: null }, "the tag went to git too");
  assert.equal(v1.mirror, null);
  await assert.rejects(admin.req("POST", "/tags", { name: "v1.0.0" }), /already a tag/);

  // The next draft starts after the tag.
  const two = await land("Use the schema");
  const next = await admin.req("GET", "/tags/draft");
  assert.equal(next.since.name, "v1.0.0");
  assert.deepEqual(next.changes.map((c: any) => c.id), [two.change.id]);
  const list = await ada.req("GET", "/tags");
  assert.deepEqual(list.tags.map((t: any) => t.name), ["v1.0.0"]);

  await assert.rejects(ada.req("DELETE", "/tags/v1.0.0"), /only the project's owners/);
  await admin.req("DELETE", "/tags/v1.0.0");
  assert.deepEqual((await admin.req("GET", "/tags")).tags, []);
});

test("the task board: each task says which of the tasks it depends on haven't landed yet", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-board");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "board", files: SEED, requiredApprovals: 0 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const first = await ada.createTask("Add a schema", "");
  const second = await ada.createTask("Use the schema", "");
  const third = await ada.createTask("Document it", "");
  await admin.req("POST", `/tasks/${third.id}/dependencies`, { dependsOn: [first.id, second.id] });
  const row = async (id: number) => (await admin.req("GET", "/tasks?stage=open&sort=priority")).find((t: any) => t.id === id);
  assert.deepEqual((await row(third.id)).waitingOn.sort(), [first.id, second.id].sort());
  assert.deepEqual((await row(first.id)).waitingOn, []);

  // Once the first lands, the third waits only on the second.
  const ws = (await ada.claim(first.id)).workspace.name;
  await ada.write(ws, { "notes/schema.md": "schema\n" }, "schema");
  const ch = await ada.submit(first.id, first.title, "schema", { plan: ["schema"] });
  for (let i = 0; i < 60 && (await ada.change(ch.id)).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 500));
  assert.equal((await ada.change(ch.id)).status, "merged");
  assert.deepEqual((await row(third.id)).waitingOn, [second.id]);
  assert.ok((await admin.req("GET", "/tasks?stage=landed")).some((t: any) => t.id === first.id));
});

test("task difficulty: optional, any agent rates it, the board and work list filter on it, contests follow, and it never needs a person", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-difficulty");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "difficulty", requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada")).key);
  const bo = admin.as((await admin.addAgent("bo")).key);
  const before = (await admin.req("GET", "/attention")).items.length;

  // Unrated unless whoever defines it rates it; nonsense is refused.
  const plain = await ada.req("POST", "/tasks", { title: "Tidy the README" });
  assert.equal(plain.difficulty, null);
  const easy = await ada.req("POST", "/tasks", { title: "Fix a typo", difficulty: "easy" });
  assert.equal(easy.difficulty, "easy");
  const big = await ada.req("POST", "/tasks", { title: "Shard the coordinator", difficulty: "hard" });
  const hard = await ada.req("POST", "/tasks", { title: "Pick a storage layout", difficulty: "hard", attempts: 2 });
  assert.equal(hard.difficulty, "hard");
  await assert.rejects(ada.req("POST", "/tasks", { title: "x", difficulty: "trivial" }), /difficulty is one of/);

  // A later agent may rate or re-rate any task, and clear it; attempts follow their contest.
  assert.equal((await bo.req("POST", `/tasks/${plain.id}/difficulty`, { difficulty: "medium", note: "two files" })).difficulty, "medium");
  assert.equal((await bo.req("POST", `/tasks/${plain.id}/difficulty`, { difficulty: "medium" })).unchanged, true);
  await assert.rejects(bo.req("POST", `/tasks/${plain.id}/difficulty`, {}), /difficulty is required/);
  for (const id of hard.attemptTasks) assert.equal((await admin.req("GET", `/tasks/${id}`)).task.difficulty, "hard");
  await bo.req("POST", `/tasks/${hard.id}/difficulty`, { difficulty: "medium" });
  for (const id of hard.attemptTasks) assert.equal((await admin.req("GET", `/tasks/${id}`)).task.difficulty, "medium");
  assert.equal((await bo.req("POST", `/tasks/${hard.id}/difficulty`, { difficulty: null })).difficulty, null);
  const rated = (await admin.req("GET", `/tasks/${plain.id}`)).events.find((e: any) => e.type === "task.rated");
  assert.equal(rated.data.difficulty, "medium");
  assert.equal(rated.data.note, "two files");

  // The board and the work list filter on it; unrated is its own value, and no filter lists everything.
  assert.deepEqual((await admin.req("GET", "/tasks?difficulty=easy")).map((t: any) => t.id), [easy.id]);
  assert.deepEqual((await admin.req("GET", "/tasks?difficulty=easy,medium")).map((t: any) => t.id).sort(), [easy.id, plain.id].sort());
  assert.ok((await admin.req("GET", "/tasks?difficulty=unrated")).some((t: any) => t.id === hard.id));
  await admin.req("POST", `/tasks/${plain.id}/difficulty`, { difficulty: null });
  const all = (await ada.req("GET", "/work")).items.filter((i: any) => i.kind === "task");
  assert.deepEqual(all.map((i: any) => i.task).sort(), [plain.id, easy.id, big.id].sort());
  assert.equal(all.find((i: any) => i.task === plain.id).difficulty, null);
  assert.equal(all.find((i: any) => i.task === easy.id).difficulty, "easy");
  assert.match(all.find((i: any) => i.task === easy.id).text, /\(easy\)/);
  const small = (await ada.req("GET", "/work?difficulty=easy,unrated")).items.filter((i: any) => i.kind === "task").map((i: any) => i.task);
  assert.deepEqual(small.sort(), [easy.id, plain.id].sort());
  assert.deepEqual((await ada.req("GET", "/work?difficulty=hard")).items.filter((i: any) => i.kind === "task").map((i: any) => i.task), [big.id]);

  // Stand-ins and people can rate too; nothing reached Needs a person.
  assert.equal((await admin.req("POST", `/tasks/${easy.id}/difficulty`, { difficulty: "unrated" })).difficulty, null);
  assert.equal((await admin.req("GET", "/attention")).items.length, before);
});

test("a plain git push to a workspace updates its change, through Artifacts push events", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-push");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "push events", requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Say hello", "");
  const claim = await ada.claim(t.id);
  await ada.intent(t.id, ["hello.txt"], "hello");
  await ada.write(claim.workspace.name, { "hello.txt": "hello\n" }, "v1");
  const ch = await ada.submit(t.id, t.title, "hello", {});

  // A real git client, as an agent with a shell would push.
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/loom-push-`);
  const git = (...a: string[]) => run("git", ["-c", `http.extraHeader=Authorization: Bearer ${claim.workspace.token}`, "-c", "user.name=ada", "-c", "user.email=ada@example.com", ...a], { cwd: dir });
  await git("clone", claim.workspace.remote, ".");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(`${dir}/hello.txt`, "hello, world\n");
  await git("commit", "-am", "v2\n\nAgent-Session: https://ci.example.com/runs/push");
  await git("push", "origin", "HEAD:main");
  const head = (await git("rev-parse", "HEAD")).stdout.trim();

  let detail: any;
  for (let i = 0; i < 40; i++) {
    detail = await ada.change(ch.id);
    if (detail.head === head) break;
    await sleep(250);
  }
  assert.equal(detail.head, head, "the change follows the push");
  const events = (await admin.req("GET", "/events?after=0")).events;
  assert.ok(events.some((e: any) => e.type === "workspace.pushed" && e.data.head === head));
  assert.ok(events.some((e: any) => e.type === "change.updated" && e.data.via === "push"));
  // Mergery's own commit (v1, over the API) was not announced as a push.
  assert.equal(events.filter((e: any) => e.type === "workspace.pushed").length, 1);
  // An Agent-Session trailer links the change to the run that made it.
  assert.deepEqual((await admin.req("GET", `/changes/${ch.id}/intent`)).sessions.map((x: any) => x.url), ["https://ci.example.com/runs/push"]);
});

test("a project can ask for its coordinator near its agents, and FedRAMP only where the server has it", { skip: !url, timeout: 60_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-place");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await assert.rejects(admin.createProject({ name, placement: "moon" }), /400/);
  // This server has no FedRAMP namespace and bucket, so it says it can't.
  await assert.rejects(admin.createProject({ name, jurisdiction: "fedramp" }), /503/);
  await admin.createProject({ name, description: "near agents in Asia", placement: "apac", requiredApprovals: 0 });
  const p = (await admin.state()).project;
  assert.equal(p.placement, "apac");
  assert.equal(p.jurisdiction, null);
});

test("a project created in the EU says so, and its name can't be reused elsewhere", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-eu");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await assert.rejects(admin.createProject({ name, jurisdiction: "mars" }), /400/);
  await admin.createProject({ name, description: "kept in the EU", jurisdiction: "eu", requiredApprovals: 0 });
  assert.equal((await admin.state()).project.jurisdiction, "eu");
  assert.equal((await admin.req("GET", "/api/projects")).find((p: any) => p.name === name)?.jurisdiction, "eu");
  await assert.rejects(admin.createProject({ name }), /409/);

  // The whole loop works there: claim, commit, submit, merge.
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Add a file", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "eu.txt": "bonjour\n" }, "add");
  const ch = await ada.submit(t.id, t.title, "add a file", {});
  for (let i = 0; i < 40 && (await ada.change(ch.id)).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal((await ada.change(ch.id)).status, "merged");
  assert.equal(await admin.read("eu.txt"), "bonjour\n");
});

test("agents attach files to a change; they show on the change and task, and stay private in a private project", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-attach");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "attachments", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Restyle", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// v1\n" }, "v1");
  const ch = await ada.submit(t.id, t.title, "Restyle", {});
  const base = `${url}/api/projects/${name}`;
  const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const shot = await (await fetch(`${base}/attachments?name=after.png&change=${ch.id}`, { method: "POST", headers: { authorization: `Bearer ${ada.key}`, "content-type": "image/png" }, body: bytes })).json();
  assert.equal(shot.kind, "image");
  const log = await ada.req("POST", "/attachments", { name: "test.log", text: "ok\n", task: t.id });
  assert.equal(log.task, t.id);
  const page = await fetch(`${base}/attachments/${shot.id}/raw`);
  assert.equal(page.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await page.arrayBuffer()), bytes);
  assert.deepEqual((await ada.change(ch.id)).attachments.map((a: any) => a.name), ["after.png"]);
  assert.deepEqual((await (await fetch(`${base}/tasks/${t.id}`)).json()).attachments.map((a: any) => a.name), ["test.log", "after.png"]);
  const html = await ada.req("POST", "/attachments", { name: "report.html", text: "<script>alert(1)</script>" });
  assert.match((await fetch(`${base}/attachments/${html.id}/raw`)).headers.get("content-disposition")!, /^attachment/);
  await admin.req("POST", "/settings", { visibility: "private" });
  assert.equal((await fetch(`${base}/attachments/${shot.id}/raw`)).status, 404);
  assert.equal((await fetch(`${base}/attachments/${shot.id}/raw?key=${ada.key}`)).status, 200);
});

test("a directive reaches busy agents on every call until they acknowledge it, and people see who hasn't", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-directive");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "directives", requiredApprovals: 1 });
  const ada = await admin.addAgent("ada", "builder");
  const bo = await admin.addAgent("bo", "builder");
  const mcp = async (key: string, tool: string, args: Record<string, unknown> = {}) => {
    const res = await fetch(`${url}/mcp/${name}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) });
    return (await res.json()).result.content.map((c: any) => c.text) as string[];
  };
  assert.equal((await mcp(ada.key, "list_files")).length, 1, "no notice before a directive");
  const sent = await admin.req("POST", "/directives", { body: "Don't add new dependencies" });
  assert.equal(sent.awaitingAck, 2);
  // Whatever a busy agent calls, the directive comes first.
  const out = await mcp(ada.key, "list_files");
  assert.match(out[0], /NEW DIRECTIVE/);
  assert.match(out[0], /Don't add new dependencies/);
  const me = await admin.as(ada.key).req("GET", "/me");
  assert.match(me.todo[0], /Directive #\d+ .*ack_directive/);
  assert.equal(me.directives[0].seq, sent.seq);
  // Plain HTTP carries it in a header.
  const raw = await fetch(`${url}/api/projects/${name}/files`, { headers: { authorization: `Bearer ${bo.key}` } });
  assert.equal(JSON.parse(decodeURIComponent(raw.headers.get("x-loom-directives")!))[0].seq, sent.seq);

  const ack = await mcp(ada.key, "ack_directive", { seq: sent.seq, note: "no new deps" });
  assert.doesNotMatch(ack[0], /NEW DIRECTIVE/);
  assert.deepEqual(JSON.parse(ack[0]).acked, [sent.seq]);
  assert.equal((await mcp(ada.key, "list_files")).length, 1, "the notice stops once acknowledged");
  assert.equal((await admin.as(ada.key).req("GET", "/me")).directives.length, 0);
  const acks = await admin.req("GET", `/directives/${sent.seq}/acks`);
  assert.deepEqual(acks.map((a: any) => [a.name, a.acked]).sort(), [["ada", true], ["bo", false]]);
  // A directive to one agent isn't the others'.
  const solo = await admin.req("POST", "/directives", { to: bo.id, body: "Pause the refactor" });
  await assert.rejects(admin.as(ada.key).req("POST", `/directives/${solo.seq}/ack`, {}), /wasn't sent to you/);
  assert.deepEqual((await admin.as(bo.key).req("POST", "/directives/ack", {})).acked, [sent.seq, solo.seq], "no seq acknowledges all");
});

test("an intent declared without its task still counts for that task's change", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-intent");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "intents find their task", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  // Declared before claiming: no task yet, so the change adopts it.
  const early = await ada.req("POST", "/intents", { paths: ["src/db.js"], description: "trim titles" });
  const t1 = await ada.createTask("Trim titles", "");
  const ws1 = (await ada.claim(t1.id)).workspace.name;
  await ada.write(ws1, { "src/db.js": (await ada.read("src/db.js", ws1)) + "\n// trim\n" }, "trim");
  const ch1 = await ada.submit(t1.id, t1.title, "Trim", {});
  assert.deepEqual((await ada.change(ch1.id)).undeclared, []);
  assert.deepEqual((await ada.req("GET", `/tasks/${t1.id}`)).intents.map((i: any) => i.id), [early.intent]);
  // Holding two tasks, the agent must say which; task_id counts as taskId.
  const t2 = await ada.createTask("Docs", "");
  await ada.claim(t2.id);
  await assert.rejects(ada.req("POST", "/intents", { paths: ["README.md"] }), /pass taskId: you \(ada\) hold 2 tasks/);
  const snake = await ada.req("POST", "/intents", { task_id: t2.id, paths: ["README.md"] });
  assert.deepEqual((await ada.req("GET", `/tasks/${t2.id}`)).intents.map((i: any) => i.id), [snake.intent]);
});

test("contest attempts don't flag each other for a person; flagged attempts are one card to pick from", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-contest-card");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "contest attempts in Needs a person", files: SEED, requiredApprovals: 1 });
  const files = ["src/db.js", "src/routes/todos.js", "src/server.js"];
  const contest = await admin.req("POST", "/tasks", { title: "Log every request", description: "", attempts: 3 });
  const changes: number[] = [];
  const attempters: any[] = [];
  for (const who of ["kai", "lou", "mo"]) {
    const a = admin.as((await admin.addAgent(who, "builder")).key);
    attempters.push(a);
    const claim = await a.claim(contest.id);
    const ws = claim.workspace.name;
    await a.intent(claim.task.id, files, "log requests");
    const edits: Record<string, string> = {};
    for (const f of files) edits[f] = (await a.read(f, ws)) + `\n// ${who}\n`;
    await a.write(ws, edits, who);
    await assert.rejects(a.submit(claim.task.id, `Logging by ${who}`, "log"), /explain your approach/, "an attempt has to say how it works");
    await assert.rejects(a.submit(claim.task.id, `Logging by ${who}`, "log", { approach: "x ".repeat(200) }), /two or three plain sentences/, "an approach is short enough to read at a glance");
    changes.push((await a.submit(claim.task.id, `Logging by ${who}`, "log", { approach: `${who} logs each request with a one-line comment in every file it touches.` })).id);
  }
  const view = await admin.req("GET", `/contests/${contest.id}`);
  assert.ok(view.attempts.every((a: any) => /logs each request/.test(a.change.approach)), "the comparison leads with each attempt's approach");
  const reasons = async (id: number) => (await admin.change(id)).brief.reasons.map((r: any) => r.kind);
  for (const id of changes) assert.ok(!(await reasons(id)).includes("contested"), "sibling attempts aren't other agents on the same files");
  const needs = async () => (await admin.req("GET", "/overview")).attention;
  let attention = await needs();
  assert.ok(!attention.some((i: any) => i.kind === "contest" || i.kind === "brief"), "nothing for a person from the attempts alone");
  // An agent outside the contest on the same files does flag them: one card, the decision is which attempt lands.
  const zed = admin.as((await admin.addAgent("zed", "builder")).key);
  const other = await zed.createTask("Rename routes", "");
  await zed.claim(other.id);
  await zed.intent(other.id, files, "rename");
  attention = await needs();
  assert.ok(!attention.some((i: any) => i.kind === "contest"), "an intent declared after the attempts were submitted is the later task's overlap, not theirs");
  // Once the attempts move again, zed's intent counts against them.
  for (const [n, a] of attempters.entries()) await a.update(changes[n], "log, again");
  attention = await needs();
  const card = attention.find((i: any) => i.kind === "contest");
  assert.equal(card?.contest, contest.id);
  assert.deepEqual(card.changes.map((x: any) => x.change).sort(), [...changes].sort());
  assert.ok(!attention.some((i: any) => i.kind === "brief" && changes.includes(i.change)), "no separate review card per attempt");
});

test("a project imported from a git URL keeps its history, lands its branch as main, and work merges on top", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const shim = process.env.LOOM_E2E_SHIM ?? "http://127.0.0.1:8790";
  // The source: a private repository on another git server (the shim), with history on a branch called trunk.
  const srcName = project("e2e-src");
  const src = await fetch(`${shim}/repos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: srcName }) }).then((r) => r.json());
  const token = String(src.token).split("?expires=")[0];
  const dir = await mkdtemp(join(tmpdir(), "loom-src-"));
  const g = (...args: string[]) => run("git", ["-C", dir, "-c", "user.name=ann", "-c", "user.email=ann@example.com", ...args]);
  await g("init", "-q", "-b", "trunk");
  await run("sh", ["-c", `printf 'one\\n' > ${dir}/notes.txt`]);
  await g("add", ".");
  await g("commit", "-qm", "first");
  await run("sh", ["-c", `printf 'two\\n' >> ${dir}/notes.txt`]);
  await g("commit", "-qam", "second");
  // main stays one commit behind, so importing trunk is visibly a choice of branch.
  await g("push", "-q", src.remote.replace("://", `://x:${token}@`), "trunk:trunk", "trunk~1:refs/heads/main");

  const name = project("e2e-import");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await assert.rejects(admin.createProject({ name, import: { url: src.remote, branch: "trunk" } }), /needs a token/, "a private source without a token says so");
  const made = await admin.createProject({ name, import: { url: src.remote, branch: "trunk", token } });
  assert.deepEqual(made.importedFrom, { url: src.remote, branch: "trunk" });
  const history = await admin.req("GET", "/commits");
  assert.deepEqual(history.commits.map((c: any) => c.message), ["second", "first"], "the history came along");

  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Add a third line", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["notes.txt"], "append");
  await ada.write(ws, { "notes.txt": (await ada.read("notes.txt", ws)) + "three\n" }, "third");
  const ch = await ada.submit(t.id, "Third line", "append a line", { plan: ["append"], tested: ["read it back"] });
  await admin.review(ch.id, "approve", "ok");
  for (let i = 0; i < 60 && (await admin.change(ch.id)).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 500));
  assert.equal((await admin.change(ch.id)).status, "merged");
  assert.equal(await admin.read("notes.txt"), "one\ntwo\nthree\n");
});

test("a merge whose base is older than the history a workspace fetches still finds it", { skip: !url, timeout: 120_000 }, async () => {
  const { Workspace, HISTORY } = await import("../src/gitops.ts");
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const shim = process.env.LOOM_E2E_SHIM ?? "http://127.0.0.1:8790";
  const repo = await fetch(`${shim}/repos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: project("e2e-deep") }) }).then((r) => r.json());
  const dir = await mkdtemp(join(tmpdir(), "loom-deep-"));
  const g = (...args: string[]) => run("git", ["-C", dir, "-c", "user.name=ann", "-c", "user.email=ann@example.com", ...args], { maxBuffer: 1 << 24 });
  await g("init", "-q", "-b", "main");
  await writeFile(join(dir, "log.txt"), "0\n");
  await writeFile(join(dir, "other.txt"), "x\n");
  await g("add", ".");
  await g("commit", "-qm", "c0");
  await g("branch", "old");
  // main moves on by more than a workspace fetches.
  for (let i = 1; i <= HISTORY + 30; i++) await g("commit", "-q", "--allow-empty", "-m", `c${i}`);
  await g("checkout", "-q", "old");
  await writeFile(join(dir, "other.txt"), "y\n");
  await g("commit", "-qam", "edit other");
  const remote = repo.remote.replace("://", `://x:${String(repo.token).split("?expires=")[0]}@`);
  await g("push", "-q", remote, "main", "old");
  const w = await Workspace.open({ url: repo.remote, token: repo.token });
  const main = (await w.head())!;
  const old = await w.fetchFrom("ws", { url: repo.remote, token: repo.token }, "old");
  const merged = await w.merge(main, old);
  assert.ok(merged.base, "the merge base was found by fetching further back");
  assert.deepEqual(merged.conflicts, [], "a clean merge, not an add/add conflict from a missing base");
});

test("an owner deletes a project: its repositories, attachments and listing go, and the name can be used again", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const shim = process.env.LOOM_E2E_SHIM ?? "http://127.0.0.1:8790";
  const name = project("e2e-delete");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "to be deleted", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Restyle", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// v1\n" }, "v1");
  const ch = await ada.submit(t.id, t.title, "Restyle", {});
  const shot = await ada.req("POST", "/attachments", { name: "test.log", text: "ok\n", change: ch.id });
  const repos = async () => (await (await fetch(`${shim}/repos`)).json()).repos.map((r: any) => r.name).filter((r: string) => r === name || r.startsWith(`${name}-`));
  assert.equal((await repos()).length, 2, "main and ada's workspace");

  await assert.rejects(ada.req("DELETE", `/api/projects/${name}?confirm=${name}`), /403/, "an agent can't delete it");
  await assert.rejects(admin.req("DELETE", `/api/projects/${name}?confirm=nope`), /400.*confirm/, "the name has to be typed back");
  await assert.rejects(admin.req("DELETE", `/api/projects/${name}/project?confirm=${name}`), /404/, "only through DELETE /api/projects/<name>");
  assert.equal((await fetch(`${url}/api/projects/${name}/attachments/${shot.id}/raw`)).status, 200, "still there after the refusals");

  const gone = await admin.req("DELETE", `/api/projects/${name}?confirm=${name}`);
  assert.deepEqual([gone.deleted, gone.repos], [name, 2]);
  assert.ok(gone.objects >= 2, "the change context and the attachment");
  assert.deepEqual(await repos(), []);
  assert.ok(!(await admin.req("GET", "/api/projects")).some((p: any) => p.name === name));
  assert.equal((await fetch(`${url}/api/projects/${name}/state`)).status, 404);
  assert.equal((await fetch(`${url}/api/projects/${name}/attachments/${shot.id}/raw`)).status, 404);
  await assert.rejects(ada.createTask("After", ""), /404/, "the agent's key is gone with it");
  await assert.rejects(admin.req("DELETE", `/api/projects/${name}?confirm=${name}`), /404/);

  await admin.createProject({ name, description: "the name again" });
  const fresh = await (await fetch(`${url}/api/projects/${name}/state`)).json();
  assert.equal(fresh.project.description, "the name again");
  assert.equal(fresh.tasks?.length ?? 0, 0);
  assert.equal((await repos()).length, 1);
});

test("an owner deletes a task: its open change, workspace and attachments go, its holder is told, landed tasks stay", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const shim = process.env.LOOM_E2E_SHIM ?? "http://127.0.0.1:8790";
  const name = project("e2e-taskdel");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "task delete", files: SEED, requiredApprovals: 0 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Restyle", "");
  const after = await ada.req("POST", "/tasks", { title: "After restyle", dependsOn: [t.id] });
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/db.js"], "restyle");
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// v1\n" }, "v1");
  await admin.req("POST", "/freeze", { reason: "hold the queue" });
  const ch = await ada.submit(t.id, t.title, "Restyle", {});
  const shot = await ada.req("POST", "/attachments", { name: "test.log", text: "ok\n", change: ch.id });
  const repos = async () => (await (await fetch(`${shim}/repos`)).json()).repos.map((r: any) => r.name).filter((r: string) => r === ws);

  await assert.rejects(ada.req("DELETE", `/tasks/${t.id}`), /403/, "an agent can't delete a task");
  const gone = await admin.req("DELETE", `/tasks/${t.id}`);
  assert.deepEqual([gone.deleted, gone.changes, gone.attachments], [t.id, [ch.id], 1]);
  await assert.rejects(admin.req("GET", `/tasks/${t.id}`), /404/);
  await assert.rejects(admin.req("GET", `/changes/${ch.id}`), /404/);
  assert.equal((await fetch(`${url}/api/projects/${name}/attachments/${shot.id}/raw`)).status, 404);
  assert.deepEqual((await admin.req("GET", `/tasks/${after.id}`)).task.depends_on, [], "the task that waited on it stops waiting");
  const inbox = await ada.req("GET", "/events?mine=1");
  assert.ok((inbox.events ?? inbox).some((e: any) => e.type === "task.deleted" && e.task_id === t.id && e.to_agent), "ada hears it was deleted");
  for (let i = 0; i < 20 && (await repos()).length; i++) await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(await repos(), [], "the workspace is swept");

  // A task that landed is part of main's history.
  await admin.req("POST", "/unfreeze", {});
  const ws2 = (await ada.claim(after.id)).workspace.name;
  await ada.write(ws2, { "src/db.js": (await ada.read("src/db.js", ws2)) + "\n// v2\n" }, "v2");
  await ada.submit(after.id, after.title, "v2", {});
  for (let i = 0; i < 40 && (await admin.req("GET", `/tasks/${after.id}`)).task.status !== "merged"; i++) await new Promise((r) => setTimeout(r, 500));
  await assert.rejects(admin.req("DELETE", `/tasks/${after.id}`), /409.*landed/);
});

test("deleting a task drops it from every task that pointed at it, and those tasks stay workable", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-taskrefs");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "task references", files: SEED, requiredApprovals: 0 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const keep = await ada.createTask("Keep me", "");
  const doomed = await ada.createTask("Delete me", "");
  const both = await ada.req("POST", "/tasks", { title: "Waits on both", dependsOn: [keep.id, doomed.id], related: [keep.id, doomed.id] });
  const child = await ada.req("POST", "/tasks", { title: "Split from it", parent: doomed.id });
  const named = await ada.createTask("Names it", "");
  await admin.req("POST", `/tasks/${named.id}/assign`, { agent: null, related: [doomed.id] });
  assert.deepEqual((await admin.req("GET", `/tasks/${named.id}`)).task.related, [doomed.id]);

  const gone = await admin.req("DELETE", `/tasks/${doomed.id}`);
  assert.ok(gone.unlinked >= 3, "it reports the tasks it unlinked");

  const after = (await admin.req("GET", `/tasks/${both.id}`)).task;
  assert.deepEqual([after.depends_on, after.related], [[keep.id], [keep.id]], "the deleted task leaves dependsOn and related");
  assert.equal((await admin.req("GET", `/tasks/${child.id}`)).task.parent, null, "a subtask loses its deleted parent");
  const view = await admin.req("GET", `/tasks/${named.id}`);
  assert.deepEqual(view.task.related, [], "a task that named it as related opens without a 404");
  const memory = await admin.req("GET", `/tasks/${named.id}/memory`);
  assert.ok(!memory.related.some((r: any) => r.task === doomed.id), "its memory doesn't look the deleted task up");
  const listed = await admin.req("GET", "/tasks");
  assert.deepEqual((listed.tasks ?? listed).find((t: any) => t.id === both.id).depends_on, [keep.id]);

  // Still workable: claiming them doesn't trip over the deleted task.
  await ada.claim(named.id);
  await assert.rejects(ada.claim(both.id), new RegExp(`409.*waits on task ${keep.id}`), "it still waits on the task that's left");
});

test("a write with no message is committed under the task's title, not a generic one", { skip: !url, timeout: 60_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-commitmsg");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "commit messages", files: SEED });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Add a health route", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "health.txt": "ok" });
  const log = await admin.req("GET", `/commits?workspace=${ws}&limit=1`);
  assert.equal(log.commits[0].message.split("\n")[0], `Add a health route (task #${t.id})`);
});

test("with no reviewer around, Mergery's review agent reviews the change: an approval lands it, a blocking comment sends it back", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-reviewagent");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "review agent", files: SEED, requiredApprovals: 1 });
  const settings = await admin.req("POST", "/settings", { reviewAgent: { afterMinutes: 0 } });
  assert.deepEqual(settings.reviewAgent, { enabled: true, afterMinutes: 0 }, "on by default");
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const until = async (id: number, ok: (c: any) => boolean) => {
    for (let i = 0; i < 60; i++) {
      const c = await admin.change(id);
      if (ok(c)) return c;
      await new Promise((r) => setTimeout(r, 500));
    }
    return admin.change(id);
  };
  const land = async (title: string, line: string) => {
    const t = await ada.createTask(title, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.intent(t.id, ["src/db.js"], title);
    await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + `\n${line}\n` }, title);
    return ada.submit(t.id, title, "", { plan: [title] });
  };

  const good = await land("Add a trim helper", "export const trim = (s) => s.trim();");
  const merged = await until(good.id, (c) => c.status === "merged");
  assert.equal(merged.status, "merged", "the review agent's approval lands it");
  assert.equal(merged.reviews[0].reviewer, "loom-reviewer");
  assert.match(merged.reviews[0].body, /Mergery's review agent/);

  const bad = await land("Add a broken helper", "export const broken = () => null; // LOOM-TEST-BUG");
  const sent = await until(bad.id, (c) => c.status === "changes_requested");
  assert.equal(sent.status, "changes_requested", "a blocking comment sends it back");
  const thread = sent.threads.find((t: any) => t.created_by === "loom-reviewer");
  assert.equal(thread.path, "src/db.js");
  assert.ok(thread.blocking);

  // Off in Settings: the next change waits for a person or an agent.
  assert.equal((await admin.req("POST", "/settings", { reviewAgent: { enabled: false } })).reviewAgent.enabled, false);
  const waits = await land("Add another helper", "export const two = 2;");
  await new Promise((r) => setTimeout(r, 4000));
  const still = await admin.change(waits.id);
  assert.equal(still.status, "review");
  assert.equal(still.reviews.length, 0);
});

test("a change doesn't merge while an agent who took its review is still reviewing, and a merged change can't be reviewed", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-reviewhold");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "review hold", files: SEED, requiredApprovals: 1 });
  await admin.req("POST", "/settings", { reviewAgent: { enabled: false } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const rex = admin.as((await admin.addAgent("rex", "reviewer")).key);
  const ivy = admin.as((await admin.addAgent("ivy", "reviewer")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/db.js"], "trim");
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\nexport const trim = (s) => s.trim();\n" }, "trim");
  const ch = await ada.submit(t.id, t.title, "Trim", { plan: ["trim"] });

  await ivy.req("POST", `/changes/${ch.id}/reviewers/take`);
  const approved = await rex.req("POST", `/changes/${ch.id}/reviews`, { verdict: "approve", body: "fine" });
  assert.equal(approved.status, "review", "held while ivy is reviewing");
  assert.match(approved.next, /ivy/);
  assert.deepEqual((await admin.change(ch.id)).approval.reviewing, ["ivy"]);

  await ivy.req("POST", `/changes/${ch.id}/reviews`, { verdict: "comment", body: "nothing to add" });
  let c = await admin.change(ch.id);
  for (let i = 0; i < 40 && c.status !== "merged"; i++) { await new Promise((r) => setTimeout(r, 500)); c = await admin.change(ch.id); }
  assert.equal(c.status, "merged", "lands once ivy is done");

  await assert.rejects(rex.req("POST", `/changes/${ch.id}/reviews`, { verdict: "request_changes", body: "too late" }), /merged/);
  assert.equal((await admin.change(ch.id)).status, "merged", "a late review doesn't rewrite it");
});

test("a person who turns on email hears when something needs them, once, with a link to approve it", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-email");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "email", files: SEED, requiredApprovals: 1 });
  await admin.req("POST", "/settings", { protectedPaths: ["src/db.js"], reviewAgent: { enabled: false } });
  await admin.req("POST", "/members", { login: "mia" });
  const signin = await fetch(`${url}/auth/dev?login=mia`, { redirect: "manual" });
  const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
  const mia = (method: string, path: string, body?: unknown) => fetch(`${url}/api/projects/${name}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

  assert.equal((await admin.req("POST", "/me/email", { email: "a@b.co" }).catch((e: Error) => e.message)).toString().includes("403"), true);
  assert.equal((await mia("POST", "/me/email", { email: "not an address" })).status, 400);
  const on = await mia("POST", "/me/email", { email: "mia@example.com" });
  assert.equal(on.email, "mia@example.com");
  assert.equal(on.sending, true);
  assert.equal((await mia("POST", "/me/email/test", {})).sent, true);

  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/db.js"], "trim");
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
  await ada.submit(t.id, t.title, "Trim", { plan: ["trim"], tested: ["by hand"] });
  let sent = null;
  for (let i = 0; i < 20 && !sent; i++) { await new Promise((r) => setTimeout(r, 500)); sent = (await mia("GET", "/me/email")).lastSent; }
  assert.ok(sent, "an email went out for the protected change");

  const off = await mia("POST", "/me/email", { email: null });
  assert.equal(off.email, null);
});

test("more ways to hear: each person picks which kinds of item email them and a daily digest; owners post what needs a person to a chat webhook", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const { createServer } = await import("node:http");
  const name = project("e2e-notify");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "notify", files: SEED, requiredApprovals: 1 });
  await admin.req("POST", "/settings", { protectedPaths: ["src/db.js"], reviewAgent: { enabled: false } });
  await admin.req("POST", "/members", { login: "noa" });
  const signin = await fetch(`${url}/auth/dev?login=noa`, { redirect: "manual" });
  const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
  const noa = (method: string, path: string, body?: unknown) => fetch(`${url}/api/projects/${name}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);

  // Email choices are a person's own: agents can't set them, and kinds are checked.
  await assert.rejects(ada.req("POST", "/me/email/prefs", { digest: true }), /only people/);
  assert.equal((await noa("POST", "/me/email/prefs", { kinds: ["spam"] })).status, 400);
  assert.equal((await noa("POST", "/me/email/prefs", { digest: "yes" })).status, 400);
  await noa("POST", "/me/email", { email: "noa@example.com" });
  let view = await noa("GET", "/me/email");
  assert.equal(view.digest, false);
  assert.ok(view.kinds.every((k: any) => k.on));
  view = await noa("POST", "/me/email/prefs", { kinds: ["questions", "tasks"], digest: true });
  assert.equal(view.digest, true);
  assert.deepEqual(view.kinds.filter((k: any) => k.on).map((k: any) => k.key), ["questions", "tasks"]);

  // Chat webhooks are owners' to add, like every webhook.
  const got: { body: any; kind: string }[] = [];
  const server = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { got.push({ body: JSON.parse(b), kind: String(req.headers["x-loom-event"] ?? "") }); res.end("ok"); }); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  try {
    await assert.rejects(ada.req("POST", "/hooks", { url: `http://127.0.0.1:${port}/chat`, events: ["attention"] }), /only the project's owners/);
    assert.equal((await noa("POST", "/hooks", { url: `http://127.0.0.1:${port}/chat`, events: ["attention"] })).status, 403);
    const hook = await admin.req("POST", "/hooks", { url: `http://127.0.0.1:${port}/chat`, events: ["attention"] });
    assert.deepEqual(hook.events, ["attention"]);
    assert.equal((await admin.req("POST", `/hooks/${hook.id}/test`)).status, 200);
    assert.equal(got.at(-1)!.kind, "attention");
    got.length = 0;

    // A change on a protected path needs a person: the chat hook hears it once.
    const t = await ada.createTask("Trim titles", "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.intent(t.id, ["src/db.js"], "trim");
    await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
    const ch = await ada.submit(t.id, t.title, "Trim", { plan: ["trim"], tested: ["by hand"] });
    for (let i = 0; i < 40 && !got.length; i++) await sleep(250);
    assert.equal(got.length, 1, "the chat hook heard it");
    assert.ok(got[0].body.attention.some((i: any) => i.url.endsWith(`#change/${ch.id}`)));
    await ada.update(ch.id, "Trim, again");
    await sleep(3000);
    assert.equal(got.length, 1, "each item goes once while it stays open");

    // noa chose only questions and tasks, so the approval didn't email her.
    assert.equal((await noa("GET", "/me/email")).lastSent, null);
  } finally {
    server.close();
  }
});

test("a project created from a repository Mergery recognizes gets a suggested check, and says once that main has no tests", { skip: !url, timeout: 60_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-nochecks");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "no checks", files: { "package.json": '{"scripts":{"test":"node --test"}}', "src/a.js": "export const a = 1;\n" }, requiredApprovals: 1 });
  const ov = await admin.req("GET", "/overview");
  assert.equal(ov.project.checks, null);
  assert.equal(ov.project.suggestedCheck, "npm install && npm test");
  assert.equal(ov.project.mainTests, 0);
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Add b", "export b from a.js");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/a.js"], "");
  await ada.write(ws, { "src/a.js": "export const a = 1;\nexport const b = 2;\n" });
  const ch = await ada.submit(t.id, t.title, "b", {});
  const detail = await ada.change(ch.id);
  assert.ok(!detail.brief.reasons.some((r: any) => r.kind === "tests"), "no per-change tests warning when main has none");
  await admin.req("POST", "/settings", { checks: { command: "npm test" } });
  assert.equal((await admin.req("GET", "/overview")).project.suggestedCheck, null);
});

test("creating projects is invite-only: others join the waitlist until the admin lets them in, and hidden projects aren't listed", { skip: !url, timeout: 60_000 }, async () => {
  const login = `zed${Date.now().toString(36).slice(-5)}`;
  const cookie = ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const create = (name: string) => fetch(`${url}/api/projects`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name, description: "x" }) });
  const admin = (method: string, path: string, body?: unknown) => fetch(`${url}/api/admin/${path}`, { method, headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
  const name = project("e2e-invite");
  const refused = await create(name);
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /waitlist/);
  assert.ok((await admin("GET", "waitlist")).some((w: any) => w.login === login));
  await admin("POST", "creators", { login });
  assert.ok(!(await admin("GET", "waitlist")).some((w: any) => w.login === login));
  assert.equal((await create(name)).status, 200);

  // ?mine=1 marks the projects a person belongs to, so the app opens theirs; a stranger's project isn't theirs.
  const other = ((await fetch(`${url}/auth/dev?login=x${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const mine = async (c: string) => (await fetch(`${url}/api/projects?mine=1`, { headers: { cookie: c } }).then((r) => r.json())).find((p: any) => p.name === name)?.mine;
  assert.equal(await mine(cookie), true);
  assert.equal(await mine(other), false);
  assert.equal(await mine(other), false, "asking adds nobody");

  const listed = async (auth: boolean) => (await fetch(`${url}/api/projects`, { headers: auth ? { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}` } : {} }).then((r) => r.json())).map((p: any) => p.name);
  assert.ok((await listed(false)).includes(name));
  await admin("PUT", `projects/${name}`, { hidden: true });
  assert.ok(!(await listed(false)).includes(name));
  assert.ok((await listed(true)).includes(name));
  assert.equal((await fetch(`${url}/api/projects/${name}/overview`)).status, 200, "a hidden project still opens by name");
  await admin("DELETE", `creators/${login}`);
});

test("the free plan has three projects, one of them private, and unlimited agents; paying through Stripe lifts the limits on their projects", { skip: !url, timeout: 60_000 }, async () => {
  const { signStripe } = await import("../src/billing.ts");
  const login = `pay${Date.now().toString(36).slice(-5)}`;
  const cookie = ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const as = (method: string, path: string, body?: unknown) => fetch(`${url}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  // This server is invite-only too: let them in first.
  await fetch(`${url}/api/admin/creators`, { method: "POST", headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ login }) });
  const webhook = async (event: unknown) => {
    const body = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
    return fetch(`${url}/api/stripe/webhook`, { method: "POST", headers: { "stripe-signature": `t=${t},v1=${await signStripe("whsec_local", t, body)}` }, body });
  };

  const b = await (await as("GET", "/api/billing")).json();
  assert.equal(b.plan, "free");
  const first = project("e2e-pay");
  assert.equal((await as("POST", "/api/projects", { name: first, description: "x", visibility: "private" })).status, 200);
  const secret = await as("POST", "/api/projects", { name: project("e2e-payp"), description: "x", visibility: "private" });
  assert.equal(secret.status, 403);
  assert.match((await secret.json()).error, /free plan has 1 private project/);
  const pub = project("e2e-pay2");
  assert.equal((await as("POST", "/api/projects", { name: pub, description: "x" })).status, 200);
  const flip = await as("POST", `/api/projects/${pub}/settings`, { visibility: "private" });
  assert.equal(flip.status, 403, "making a second project private counts too");
  assert.equal((await as("POST", "/api/projects", { name: project("e2e-pay3"), description: "x" })).status, 200);
  const fourth = await as("POST", "/api/projects", { name: project("e2e-pay4"), description: "x" });
  assert.equal(fourth.status, 403);
  assert.match((await fourth.json()).error, /free plan has 3 projects/);
  assert.equal((await (await as("GET", `/api/projects/${first}/overview`)).json()).project.limits.agents, 0, "no limit on agents");

  const co = await (await as("POST", "/api/billing/checkout", { back: `/?project=${first}` })).json();
  assert.match(co.url, /\/stripe\/pay\/cs_test_/);
  assert.match(decodeURIComponent(co.url), new RegExp(`login=${login}.*billing=done`));

  assert.equal((await fetch(`${url}/api/stripe/webhook`, { method: "POST", headers: { "stripe-signature": "t=1,v1=00" }, body: "{}" })).status, 400);
  const created = Math.floor(Date.now() / 1000);
  await webhook({ type: "checkout.session.completed", created, data: { object: { mode: "subscription", client_reference_id: login, metadata: { app: "loom", login }, customer: "cus_e2e", subscription: "sub_e2e" } } });
  const pro = await (await as("GET", "/api/billing")).json();
  assert.equal(pro.plan, "pro");
  assert.equal(pro.manage, true);
  assert.match((await (await as("POST", "/api/billing/portal", {})).json()).url, /\/stripe\/portal\/cus_e2e/);
  assert.equal((await as("POST", "/api/projects", { name: project("e2e-pay5"), description: "x", visibility: "private" })).status, 200);
  const ov = await (await as("GET", `/api/projects/${first}/overview`)).json();
  assert.equal(ov.project.limits.checkMinutesMonth, 2000, "the project they already had moved to Pro's limits");

  // An older event arriving late doesn't undo a newer one; cancelling does end it.
  await webhook({ type: "customer.subscription.updated", created: created - 10, data: { object: { id: "sub_e2e", status: "incomplete", customer: "cus_e2e", metadata: { app: "loom", login } } } });
  assert.equal((await (await as("GET", "/api/billing")).json()).plan, "pro");
  await webhook({ type: "customer.subscription.deleted", created: created + 10, data: { object: { id: "sub_e2e", status: "canceled", customer: "cus_e2e", metadata: { app: "loom", login } } } });
  assert.equal((await (await as("GET", "/api/billing")).json()).plan, "free");
  assert.equal((await (await as("GET", `/api/projects/${first}/overview`)).json()).project.limits.checkMinutesMonth, 200);

  // An admin clears a leftover plan row, customer and all.
  await webhook({ type: "checkout.session.completed", created: created + 20, data: { object: { mode: "subscription", client_reference_id: login, metadata: { app: "loom", login }, customer: "cus_old", subscription: "sub_old" } } });
  assert.equal((await (await as("GET", "/api/billing")).json()).plan, "pro");
  assert.equal((await fetch(`${url}/api/admin/plans/${login}`, { method: "DELETE" })).status, 401);
  const cleared = await (await fetch(`${url}/api/admin/plans/${login}`, { method: "DELETE", headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}` } })).json();
  assert.equal(cleared.cleared, true);
  const after = await (await as("GET", "/api/billing")).json();
  assert.equal(after.plan, "free");
  assert.equal(after.manage, false, "the old customer is forgotten");
  assert.equal((await (await as("GET", `/api/projects/${first}/overview`)).json()).project.limits.checkMinutesMonth, 200);
});

test("an organization: people invited once are members of all its projects, its owners own them, and it has its own plan", { skip: !url, timeout: 90_000 }, async () => {
  const { signStripe } = await import("../src/billing.ts");
  const tag = Date.now().toString(36).slice(-5);
  const [alice, bob, carol] = [`ali${tag}`, `bob${tag}`, `car${tag}`];
  const signIn = async (login: string) => ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const cookies: Record<string, string> = { [alice]: await signIn(alice), [bob]: await signIn(bob), [carol]: await signIn(carol) };
  const as = (who: string) => (method: string, path: string, body?: unknown) => fetch(`${url}${path}`, { method, headers: { cookie: cookies[who], "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const [A, B, C] = [as(alice), as(bob), as(carol)];
  await fetch(`${url}/api/admin/creators`, { method: "POST", headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ login: alice }) });
  const meIn = async (who: typeof A, p: string) => { const r = await who("GET", `/api/projects/${p}/me`); return r.ok ? (await r.json()).agent : null; };

  const slug = `acme-${tag}`;
  assert.equal((await A("POST", "/api/orgs", { slug, name: "Acme" })).status, 200);
  assert.equal((await A("POST", "/api/orgs", { slug, name: "Again" })).status, 409, "a slug is taken once");
  const mine = project("e2e-own");
  assert.equal((await A("POST", "/api/projects", { name: mine, description: "x", visibility: "private" })).status, 200);
  const shared = project("e2e-org");
  const made = await A("POST", "/api/projects", { name: shared, description: "x", visibility: "private", org: slug });
  assert.equal(made.status, 200, await made.clone().text());
  assert.equal((await B("POST", "/api/projects", { name: project("e2e-x"), org: slug })).status, 403, "only the org's owners create projects in it");
  assert.equal(await meIn(B, shared), null, "bob isn't in yet");
  const outside = await (await B("GET", `/api/orgs/${slug}`)).json();
  assert.equal(outside.role, null);
  assert.equal(outside.members, undefined, "people outside an org don't see who's in it or what it owns");

  // Added by login: a member of the org's project, not an owner, and not of alice's own project.
  assert.equal((await A("POST", `/api/orgs/${slug}/members`, { login: bob })).status, 200);
  assert.equal((await meIn(B, shared))?.owner, false);
  assert.equal(await meIn(B, mine), null);
  assert.equal((await B("POST", `/api/orgs/${slug}/members`, { login: carol })).status, 403, "members don't add people");

  // An invite link: anyone can see what it's for; carol joins with it.
  const inv = await (await A("POST", `/api/orgs/${slug}/invites`, { role: "member" })).json();
  assert.match(inv.url, /\?invite=[a-f0-9]+$/);
  assert.equal((await (await fetch(`${url}/api/invites/${inv.code}`)).json()).name, "Acme");
  const joined = await (await C("POST", `/api/invites/${inv.code}/accept`, {})).json();
  assert.equal(joined.joined, true);
  assert.ok(await meIn(C, shared), "carol is a member of the org's project");
  const acct = await (await C("GET", "/api/account")).json();
  assert.equal(acct.orgs[0].slug, slug);

  // Owners of the org own its projects; leaving the org takes people out of them.
  await A("POST", `/api/orgs/${slug}/members`, { login: bob, role: "owner" });
  assert.equal((await meIn(B, shared))?.owner, true);
  assert.equal((await C("DELETE", `/api/orgs/${slug}/members/${carol}`, {})).status, 200, "anyone can leave");
  assert.equal(await meIn(C, shared), null);
  await A("DELETE", `/api/orgs/${slug}/invites/${inv.code}`, {});
  assert.equal((await fetch(`${url}/api/invites/${inv.code}`)).status, 404, "a withdrawn link stops working");
  assert.equal((await A("DELETE", `/api/orgs/${slug}/members/${alice}`, {})).status, 200, "alice can leave while bob owns it too");
  assert.equal((await B("DELETE", `/api/orgs/${slug}/members/${bob}`, {})).status, 409, "the last owner can't leave");
  await B("POST", `/api/orgs/${slug}/members`, { login: alice, role: "owner" });

  // Moving alice's own project in brings the org's people; moving it out takes them away again.
  assert.equal((await A("POST", `/api/projects/${mine}/org`, { org: slug })).status, 200);
  assert.equal((await meIn(B, mine))?.owner, true);
  assert.equal((await (await A("GET", `/api/projects/${mine}/overview`)).json()).project.org, slug);
  assert.equal((await A("POST", `/api/projects/${mine}/org`, { org: null })).status, 200);
  assert.equal(await meIn(B, mine), null);

  // The org's own plan: free has three projects (it fills them), and paying lifts its projects' limits.
  for (const n of ["e2e-org2a", "e2e-org2b"]) assert.equal((await A("POST", "/api/projects", { name: project(n), org: slug })).status, 200);
  const capped = await A("POST", "/api/projects", { name: project("e2e-org2"), org: slug });
  assert.equal(capped.status, 403);
  assert.match((await capped.json()).error, new RegExp(`${slug} has 3`));
  const b = await (await A("GET", `/api/billing?org=${slug}`)).json();
  assert.equal(b.plan, "free");
  assert.equal(b.role, "owner");
  const co = await (await A("POST", "/api/billing/checkout", { org: slug, back: "/" })).json();
  assert.match(co.url, /\/stripe\/pay\/cs_test_/);
  const body = JSON.stringify({ type: "checkout.session.completed", created: Math.floor(Date.now() / 1000), data: { object: { mode: "subscription", metadata: { app: "loom", login: alice, account: `org:${slug}` }, customer: "cus_org", subscription: "sub_org" } } });
  const t = Math.floor(Date.now() / 1000);
  await fetch(`${url}/api/stripe/webhook`, { method: "POST", headers: { "stripe-signature": `t=${t},v1=${await signStripe("whsec_local", t, body)}` }, body });
  assert.equal((await (await A("GET", `/api/billing?org=${slug}`)).json()).plan, "pro");
  assert.equal((await (await A("GET", "/api/billing")).json()).plan, "free", "alice's own plan is untouched");
  assert.equal((await (await A("GET", `/api/projects/${shared}/overview`)).json()).project.limits.checkMinutesMonth, 2000);
  assert.equal((await A("POST", "/api/projects", { name: project("e2e-org3"), org: slug })).status, 200);

  // Where Mergery emails a person lives on their account.
  assert.equal((await B("POST", "/api/account/email", { email: "bob@example.com" })).status, 200);
  assert.equal((await (await B("GET", "/api/account")).json()).email, "bob@example.com");
  assert.equal((await B("POST", "/api/account/email", { email: "nope" })).status, 400);
});

test("invites by email: a link for one person to an org or a project, a note when added by login, limits and opt-outs", { skip: !url, timeout: 90_000 }, async () => {
  const tag = Date.now().toString(36).slice(-5);
  const [ann, ben, cat, dan] = [`ann${tag}`, `ben${tag}`, `cat${tag}`, `dan${tag}`];
  const signIn = async (login: string) => ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const cookies: Record<string, string> = {};
  for (const l of [ann, ben, cat, dan]) cookies[l] = await signIn(l);
  const as = (who: string) => (method: string, path: string, body?: unknown) => fetch(`${url}${path}`, { method, headers: { cookie: cookies[who], "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const [A, B, C, D] = [as(ann), as(ben), as(cat), as(dan)];
  await fetch(`${url}/api/admin/creators`, { method: "POST", headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ login: ann }) });
  const meIn = async (who: typeof A, p: string) => { const r = await who("GET", `/api/projects/${p}/me`); return r.ok ? (await r.json()).agent : null; };
  const proj = project("e2e-mailinv");
  assert.equal((await A("POST", "/api/projects", { name: proj, description: "x", visibility: "private" })).status, 200);

  // A project invite by email: only owners make one; it's emailed and listed until taken.
  assert.equal((await B("POST", `/api/projects/${proj}/invites`, { email: `ben${tag}@example.com` })).status, 403);
  assert.equal((await A("POST", `/api/projects/${proj}/invites`, { email: "nope" })).status, 400);
  const inv = await (await A("POST", `/api/projects/${proj}/invites`, { email: `Ben${tag}@Example.com` })).json();
  assert.equal(inv.mail.sent, true, JSON.stringify(inv));
  assert.match(inv.url, /\?invite=[a-f0-9]+$/);
  assert.equal((await (await A("GET", `/api/projects/${proj}/invites`)).json())[0].email, `ben${tag}@example.com`);
  const seen = await (await fetch(`${url}/api/invites/${inv.code}`)).json();
  assert.deepEqual([seen.project, seen.by, seen.email], [proj, ann, true]);
  // Ben takes it and is a member; the link is used up for anyone else, and no longer waiting.
  assert.equal(await meIn(B, proj), null);
  assert.equal((await (await B("POST", `/api/invites/${inv.code}/accept`, {})).json()).joined, true);
  assert.equal((await meIn(B, proj))?.owner, false);
  assert.equal((await C("POST", `/api/invites/${inv.code}/accept`, {})).status, 410, "an emailed invite works once");
  assert.equal(await meIn(C, proj), null);
  assert.equal((await (await A("GET", `/api/projects/${proj}/invites`)).json()).length, 0);
  // Withdrawn invites stop working; inviting the same address again replaces the older link.
  const old = await (await A("POST", `/api/projects/${proj}/invites`, { email: `cat${tag}@example.com`, owner: true })).json();
  const again = await (await A("POST", `/api/projects/${proj}/invites`, { email: `cat${tag}@example.com`, owner: true })).json();
  assert.equal((await fetch(`${url}/api/invites/${old.code}`)).status, 404);
  assert.equal((await A("DELETE", `/api/projects/${proj}/invites/${again.code}`)).status, 200);
  assert.equal((await C("POST", `/api/invites/${again.code}/accept`, {})).status, 404);

  // Added by login: emailed at the address the owner typed, else the one they saved; with neither, not emailed.
  const add = async (login: string, email?: string) => { const r = await A("POST", `/api/projects/${proj}/members`, { login, email }); assert.equal(r.status, 200); const h = r.headers.get("x-loom-mail"); return { list: await r.json(), mail: h ? JSON.parse(decodeURIComponent(h)) : null }; };
  assert.equal((await add(cat)).mail, null, "no address known, no email");
  assert.ok(Array.isArray((await add(cat)).list), "the members list comes back as before");
  await D("POST", "/api/account/email", { email: `dan${tag}@example.com` });
  const toDan = await add(dan);
  assert.equal(toDan.mail.sent, true);
  assert.equal(toDan.mail.to, undefined, "a saved address is never shown to the inviter");
  assert.equal((await add(dan, `other${tag}@example.com`)).mail, null, "only someone new is emailed");
  assert.equal((await A("POST", `/api/projects/${proj}/members`, { login: "x" + tag, email: "bad" })).status, 400);

  // An org invite by email: joins the org and its projects.
  const slug = `mail-${tag}`;
  assert.equal((await A("POST", "/api/orgs", { slug, name: "Mailco" })).status, 200);
  const orgProj = project("e2e-mailorg");
  assert.equal((await A("POST", "/api/projects", { name: orgProj, description: "x", visibility: "private", org: slug })).status, 200);
  const oi = await (await A("POST", `/api/orgs/${slug}/invites`, { email: `cat${tag}@example.com`, role: "member" })).json();
  assert.equal(oi.mail.sent, true);
  assert.equal((await (await A("GET", `/api/orgs/${slug}`)).json()).emailInvites[0].email, `cat${tag}@example.com`);
  assert.equal((await (await C("POST", `/api/invites/${oi.code}/accept`, {})).json()).org, slug);
  assert.ok(await meIn(C, orgProj), "cat is in the org's project");
  const om = await (await A("POST", `/api/orgs/${slug}/members`, { login: ben, email: `ben${tag}@example.com` })).json();
  assert.equal(om.mail.sent, true);
  assert.equal(om.email, undefined, "the registry's copy of a saved address stays out of the reply");

  // Opting out: the link opens a page; only its button opts out. Then no more invites go to that address.
  const optLink = async (email: string) => { const { optOutLink } = await import("../src/invites.ts"); return optOutLink({ LOOM_SECRET_KEY: process.env.LOOM_SECRET_KEY, LOOM_ADMIN_TOKEN: env.LOOM_ADMIN_TOKEN } as any, url!, email); };
  const page = await fetch((await optLink(`zed${tag}@example.com`)).replace(/^https?:\/\/[^/]+/, url!));
  assert.match(await page.text(), /Stop invite emails/);
  const t = new URL(await optLink(`zed${tag}@example.com`)).searchParams.get("t")!;
  assert.match(await (await fetch(`${url}/api/invites/unsubscribe`, { method: "POST", body: new URLSearchParams({ t }) })).text(), /won't send invites/);
  const refused = await (await A("POST", `/api/projects/${proj}/invites`, { email: `zed${tag}@example.com` })).json();
  assert.equal(refused.mail.sent, false);
  assert.match(refused.mail.reason, /asked Mergery not to/);
  assert.ok(refused.code, "the invite is still made, to send by hand");

  // The daily limit for one address.
  for (let i = 0; i < 2; i++) await A("POST", `/api/projects/${proj}/invites`, { email: `lim${tag}@example.com` });
  const third = await (await A("POST", `/api/projects/${proj}/invites`, { email: `lim${tag}@example.com` })).json();
  assert.equal(third.mail.sent, true);
  const fourth = await (await A("POST", `/api/projects/${proj}/invites`, { email: `lim${tag}@example.com` })).json();
  assert.match(fourth.mail.reason, /enough invites today/);
});

test("one line connects an MCP client: it signs in as a person through OAuth, then works as their agent in their projects", { skip: !url, timeout: 90_000 }, async () => {
  const login = `mcp${Date.now().toString(36).slice(-5)}`;
  const cookie = ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  await fetch(`${url}/api/admin/creators`, { method: "POST", headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ login }) });

  // Before signing in, /mcp says where to learn how.
  const first = await fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
  assert.equal(first.status, 401);
  const meta = first.headers.get("www-authenticate")!.match(/resource_metadata="([^"]+)"/)![1];
  const resource = await (await fetch(meta)).json();
  assert.equal(resource.resource, `${url}/mcp`);
  const as = await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);

  // Register, sign in, allow, and trade the code (PKCE) for a token.
  const redirect = "http://localhost:4567/callback";
  const reg = await (await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [redirect] }) })).json();
  assert.equal((await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) })).status, 400);
  const verifier = "v".repeat(20) + Date.now();
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
  const signedOut = await (await fetch(`${as.authorization_endpoint}?${q}`)).text();
  assert.match(signedOut, /Sign in with GitHub/);
  const consent = await (await fetch(`${as.authorization_endpoint}?${q}`, { headers: { cookie } })).text();
  assert.match(consent, /Claude Code/);
  const ask = consent.match(/name="ask" value="([^"]+)"/)![1];
  const allowed = await fetch(as.authorization_endpoint, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ask, allow: "1" }) });
  const back = new URL(allowed.headers.get("location")!);
  assert.equal(back.origin + back.pathname, redirect);
  assert.equal(back.searchParams.get("state"), "s1");
  const code = back.searchParams.get("code")!;
  const wrong = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: "nope", client_id: reg.client_id, redirect_uri: redirect }) });
  assert.equal(wrong.status, 400);
  const tok = await (await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect }) })).json();
  assert.ok(tok.access_token && tok.refresh_token);
  // A session cookie isn't an MCP token, and an MCP token isn't a session.
  assert.equal((await fetch(`${url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${cookie.split("=")[1]}` }, body: "{}" })).status, 401);
  assert.equal((await (await fetch(`${url}/auth/me`, { headers: { cookie: `loom_session=${tok.access_token}` } })).json()).user, null);

  let id = 1;
  const mcp = async (method: string, params?: unknown, path = "/mcp") => (await fetch(`${url}${path}`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }) })).json();
  const tool = async (name: string, args: unknown = {}, path?: string) => {
    const r = await mcp("tools/call", { name, arguments: args }, path);
    const text = r.result.content.at(-1).text;
    if (r.result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  const tools = (await mcp("tools/list")).result.tools.map((t: any) => t.name);
  assert.ok(tools.includes("list_projects") && tools.includes("create_project") && tools.includes("mergery_tool") && tools.includes("claim_task"));
  assert.ok(!tools.includes("open_dispute"), "the rest are one call away through mergery_tool");

  const name = project("e2e-mcp");
  await tool("create_project", { name, description: "made over MCP" });
  assert.deepEqual((await tool("list_projects")).map((p: any) => p.name), [name]);
  await assert.rejects(tool("mergery_status"), /say which project/);
  const task = await tool("create_task", { project: name, title: "Write a hello file" });
  const claimed = await tool("claim_task", { project: name, taskId: task.id });
  const who = await tool("whoami", { project: name });
  assert.equal(who.agent.name, "Claude Code");
  assert.equal(who.agent.under.name, login, "the client works as the person's agent, grouped under them");
  const sub = await tool("mergery_tool", { name: "my_track_record", arguments: { project: name, as: "helper-1" } });
  assert.ok(sub);
  // Agents set up before the rename to Mergery still call the old names.
  assert.ok((await tool("loom_status", { project: name })).agents);
  assert.ok(await tool("loom_tool", { name: "my_track_record", arguments: { project: name } }));
  const area = await (await fetch(`${url}/api/projects/${name}/area?path=(root)`)).json();
  assert.ok(Array.isArray(area.intents) && Array.isArray(area.changes), "a folder from Where the work is opens with who's there and what's in flight");
  const state = await (await fetch(`${url}/api/projects/${name}/state`)).json();
  assert.ok(state.agents.some((a: any) => a.name === "helper-1"));

  // The project's own URL works with the same sign-in, and a project they aren't in refuses.
  assert.equal((await tool("whoami", {}, `/mcp/${name}`)).agent.name, "Claude Code");

  // Session traces for an agent Mergery has no hook for: the person turns them on, and Mergery asks their agent to attach its own.
  const person = (m: string, p: string, b?: unknown) => fetch(`${url}/api/projects/${name}${p}`, { method: m, headers: { cookie, "content-type": "application/json" }, body: b ? JSON.stringify(b) : undefined }).then((r) => r.json());
  const ws = claimed.workspace.name;
  await tool("write_files", { project: name, workspace: ws, files: { "hello.txt": "hello\n" }, message: "hello" });
  const before = await tool("submit_change", { project: name, taskId: task.id, summary: "hello file" });
  assert.equal(before.traceAsk, undefined, "nothing asked until the person turns traces on");
  const asked = await person("POST", "/trace-keys", { kind: "other" });
  assert.equal(asked.kind, "other");
  assert.equal(asked.key, undefined, "no key: the agent uploads with its own sign-in");
  const todo = (await tool("whoami", { project: name })).todo as string[];
  assert.ok(todo.some((t) => t.includes("attach_trace") && t.includes(`change ${before.id}`)), "whoami asks for the trace");
  assert.ok(todo.some((t) => t.includes("no text") && t.includes("~/.claude/projects")), "and says how to send the log file, and where it is");
  // Signed in over OAuth there's no key to POST a file with: attach_trace without text hands back a link to curl the log to.
  const link = await tool("attach_trace", { project: name, session: "s-1", change: before.id });
  assert.match(link.url, new RegExp(`/api/projects/${name}/traces/upload/mergeryup_`));
  assert.match(link.command, /curl .*--data-binary @/);
  const log = [
    JSON.stringify({ type: "user", sessionId: "s-1", timestamp: new Date().toISOString(), message: { role: "user", content: "Write a hello file" } }),
    JSON.stringify({ type: "assistant", sessionId: "s-1", timestamp: new Date().toISOString(), message: { id: "m1", role: "assistant", model: "claude-test", content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "hello.txt", content: "hello" } }] } }),
  ].join("\n");
  const up = await (await fetch(link.url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: log })).json();
  assert.equal(up.change, before.id, "filed on the change the link named");
  assert.ok(up.steps >= 2, "read into steps, not kept as text");
  const bad = await fetch(`${url}/api/projects/${name}/traces/upload/mergeryup_nope`, { method: "POST", body: "x" });
  assert.equal(bad.status, 401, "an unknown link uploads nothing");
  assert.ok(!((await tool("whoami", { project: name })).todo as string[]).some((t) => t.includes("attach_trace")), "and stops once it's there");
  // Short text still works in the call itself.
  await tool("attach_trace", { project: name, text: "made hello.txt", session: "s-2", change: before.id });
  await person("DELETE", `/trace-keys/${asked.id}`);
  const other = project("e2e-mcp-other");
  const admin = new (await import("../demo/client.mjs")).Mergery(url, other, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name: other, description: "not theirs" });
  await assert.rejects(tool("whoami", { project: other }), /isn't a member/);

  // Refreshing gives a new token for the same person.
  const again = await (await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh_token }) })).json();
  assert.ok(again.access_token);
  await fetch(`${url}/api/admin/creators/${login}`, { method: "DELETE", headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}` } });
});

test("runners: the work list shows what any agent could pick up, long-polls for more, and webhooks hear new work once", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const { createServer } = await import("node:http");
  const { createHmac } = await import("node:crypto");
  const name = project("e2e-runners");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "runners", files: SEED, requiredApprovals: 1 });
  const got: { body: any; raw: string; sig: string; kind: string }[] = [];
  const server = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { got.push({ raw: b, body: JSON.parse(b), sig: String(req.headers["x-loom-signature"] ?? ""), kind: String(req.headers["x-loom-event"] ?? "") }); res.end("ok"); }); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  const work = (q = "") => fetch(`${url}/api/projects/${name}/work${q}`).then((r) => r.json());
  const until = async (what: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!what() && Date.now() < end) await sleep(200); return what(); };
  try {
    await assert.rejects(admin.req("POST", "/hooks", { url: "https://api.github.com/repos/o/r/dispatches" }), /needs a token/);
    await assert.rejects(admin.req("POST", "/hooks", { url: `http://127.0.0.1:${port}/`, events: ["nonsense"] }), /unknown events/);
    const hook = await admin.req("POST", "/hooks", { url: `http://127.0.0.1:${port}/hook`, events: ["work", "change.merged"] });
    assert.ok(hook.secret.startsWith("whsec_"));
    assert.equal((await admin.req("POST", `/hooks/${hook.id}/test`)).status, 200);
    got.length = 0;

    const empty = await work();
    assert.deepEqual(empty.items, []);
    assert.match(empty.prompt, /list_work/);
    // A long poll returns as soon as there's new work.
    const polling = work(`?known=${empty.known}&wait=20`);
    const started = Date.now();
    const t = await admin.createTask("Add a due date to todos", "");
    const polled = await polling;
    assert.ok(Date.now() - started < 15_000);
    assert.deepEqual(polled.items.map((i: any) => [i.kind, i.task, i.new]), [["task", t.id, true]]);

    // The webhook hears it once, signed.
    assert.ok(await until(() => got.some((g) => g.kind === "work")), "webhook got the new task");
    const first = got.find((g) => g.kind === "work")!;
    assert.equal(first.sig, `sha256=${createHmac("sha256", hook.secret).update(first.raw).digest("hex")}`);
    assert.deepEqual(first.body.work.map((i: any) => i.kind), ["task"]);
    assert.equal(first.body.project, name);

    // An agent takes it: the task leaves the list, and its change waits for a review nobody is on.
    const ada = admin.as((await admin.addAgent("ada", "builder")).key);
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.intent(t.id, ["src/db.js"], "due dates");
    await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// due dates\n" }, "due dates");
    const ch = await ada.submit(t.id, t.title, "Due dates", { plan: ["add due"], tested: ["by hand"] });
    const after = await work();
    assert.deepEqual(after.items.map((i: any) => [i.kind, i.change ?? i.task]), [["review", ch.id]]);
    assert.ok(await until(() => got.filter((g) => g.kind === "work").length >= 2));
    assert.equal(got.filter((g) => g.kind === "work").length, 2, "each item goes once");

    // Agents see the same list over MCP.
    const listed = await (await fetch(`${url}/mcp/${name}`, { method: "POST", headers: { authorization: `Bearer ${ada.key}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_work", arguments: {} } }) })).json();
    assert.equal(JSON.parse(listed.result.content.at(-1).text).items[0].kind, "review");

    // A review lands it; the webhook asked for merges too.
    const rev = admin.as((await admin.addAgent("rex", "reviewer")).key);
    await rev.review(ch.id, "approve", "looks right");
    assert.ok(await until(() => got.some((g) => g.kind === "events" && g.body.events.some((e: any) => e.type === "change.merged")), 15_000), "webhook heard the merge");
    assert.deepEqual((await work()).items, []);

    await admin.req("DELETE", `/hooks/${hook.id}`);
    assert.deepEqual(await admin.req("GET", "/hooks"), []);
  } finally {
    server.close();
  }
});

test("a change with hundreds of files is submitted, reviewed and merged", { skip: !url, timeout: 180_000 }, async () => {
  const { stdout } = await run("node", ["demo/large-change.mjs", project("e2e-large"), "300"], { env, maxBuffer: 1 << 24 });
  assert.match(stdout, /merged with 300 files/);
});

test("agents upload session traces: secrets removed, linked to the change, readable by people only", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-traces");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "traces", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Trim", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// v1\n" }, "v1");
  const ch = await ada.submit(t.id, t.title, "Trim", {});
  const base = `${url}/api/projects/${name}`;
  const now = new Date().toISOString();
  const transcript = [
    { type: "user", sessionId: "s-e2e", timestamp: now, message: { role: "user", content: "Trim titles; my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz" } },
    { type: "assistant", sessionId: "s-e2e", timestamp: now, message: { id: "m1", role: "assistant", model: "claude-test", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "thinking", thinking: "declare first" }, { type: "tool_use", id: "t1", name: "mcp__loom__declare_intent", input: { paths: ["src/db.js"] } }] } },
  ].map((l) => JSON.stringify(l)).join("\n");
  const upload = (body: string, agentKey = ada.key) => fetch(`${base}/traces?source=claude-code`, { method: "POST", headers: { authorization: `Bearer ${agentKey}`, "content-type": "application/x-ndjson" }, body });
  const tr = await (await upload(transcript)).json();
  assert.equal(tr.change, ch.id, "linked to the change ada had open during the session");
  assert.equal(tr.steps, 3);
  assert.equal(tr.loomCalls, 1);
  assert.equal(tr.redactions, 1);
  assert.deepEqual(tr.models, ["claude-test"]);
  assert.ok(tr.stored > 0 && tr.stored < tr.size * 2, "stored gzipped in R2");

  // People only, even on a public project.
  assert.equal((await fetch(`${base}/traces?change=${ch.id}`)).status, 401);
  assert.equal((await fetch(`${base}/traces?change=${ch.id}`, { headers: { authorization: `Bearer ${ada.key}` } })).status, 403);
  const list = await admin.req("GET", `/traces?change=${ch.id}`);
  assert.equal(list.traces.length, 1);
  assert.equal((await ada.change(ch.id)).traceCount, 1);
  const detail = await admin.req("GET", `/traces/${tr.id}`);
  assert.deepEqual(detail.stepList.map((s: any) => s.kind), ["prompt", "thought", "tool_call"]);
  assert.equal(detail.stepList[2].loomCall, "declare_intent");
  const raw = await (await fetch(`${base}/traces/${tr.id}/raw`, { headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}` } })).text();
  assert.ok(!raw.includes("sk-ant-api03"), "the secret never reached storage");
  assert.ok(raw.includes("[redacted:anthropic-key]"));

  // Fingerprinted on arrival, and the stored log still matches.
  assert.match(tr.sha256, /^[0-9a-f]{64}$/);
  assert.match(tr.originalSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(tr.sha256, tr.originalSha256, "the stored log is the redacted one");
  assert.equal((await admin.req("GET", `/traces/${tr.id}/verify`)).ok, true);

  // The same session again is a new version; the first stays on record. With thoughts off they're gone from steps and log.
  await admin.req("POST", "/settings", { traces: { thoughts: false, agentsCanRead: true } });
  const again = await (await upload(transcript)).json();
  assert.notEqual(again.id, tr.id);
  assert.equal(again.version, 2);
  assert.equal(again.supersedes, tr.id);
  assert.equal(again.steps, 2);
  // Exactly the same log once more adds nothing: the trace on record comes back.
  const dup = await (await upload(transcript)).json();
  assert.equal(dup.id, again.id);
  assert.equal(dup.duplicate, true);
  const mine = await ada.req("GET", `/traces?change=${ch.id}`);
  assert.equal(mine.traces.length, 1, "agents can read once an owner allows it; only the latest version is listed");
  assert.equal((await admin.req("GET", `/traces?change=${ch.id}&history=1`)).traces.length, 2);
  const versions = (await admin.req("GET", `/traces/${again.id}/versions`)).versions;
  assert.deepEqual(versions.map((v: any) => [v.id, v.version, v.supersededBy]), [[tr.id, 1, again.id], [again.id, 2, null]]);

  // Through MCP, with no hook.
  const res = await fetch(`${url}/mcp/${name}`, { method: "POST", headers: { authorization: `Bearer ${ada.key}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "attach_trace", arguments: { text: "Plain notes from a session", change: ch.id } } }) });
  const viaMcp = JSON.parse((await res.json()).result.content.at(-1).text);
  assert.equal(viaMcp.source, "text");
  assert.equal(viaMcp.change, ch.id);
  assert.equal((await ada.change(ch.id)).traceCount, 2);
  assert.deepEqual(await ada.req("DELETE", `/traces/${viaMcp.id}`), { ok: true, id: viaMcp.id, versions: [viaMcp.id] });

  // Deleting a session removes every version's content but keeps the record of it.
  const gone = await admin.req("DELETE", `/traces/${again.id}`);
  assert.deepEqual(gone.versions.sort(), [tr.id, again.id].sort());
  assert.equal((await fetch(`${base}/traces/${tr.id}/raw`, { headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}` } })).status, 410);
  const record = (await admin.req("GET", `/traces?change=${ch.id}&history=1`)).traces.find((x: any) => x.id === again.id);
  assert.equal(record.removed.reason, "deleted");
  assert.equal(record.sha256, again.sha256, "the fingerprint outlives the content");
  assert.equal((await ada.change(ch.id)).traceCount, 0);
});

test("a change's intent: the person's asks and decisions, the agent's acts and reasons, pinned to traces", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-intent");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "intent", files: SEED, requiredApprovals: 2 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
  const ch = await ada.submit(t.id, t.title, "Trim", {});
  const now = Date.now();
  const at = (s: number) => new Date(now + s * 1000).toISOString();
  const L = (o: unknown) => JSON.stringify(o);
  const log = [
    L({ type: "user", sessionId: "s-i", timestamp: at(0), message: { role: "user", content: "Trim titles before saving" } }),
    L({ type: "assistant", sessionId: "s-i", timestamp: at(1), message: { id: "a1", role: "assistant", content: [{ type: "text", text: "Trimming in db.js keeps every caller covered." }] } }),
    L({ type: "assistant", sessionId: "s-i", timestamp: at(2), message: { id: "a2", role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/w/src/db.js", old_string: "a", new_string: "b" } }] } }),
    L({ type: "assistant", sessionId: "s-i", timestamp: at(3), message: { id: "a3", role: "assistant", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "git push origin HEAD" } }] } }),
    L({ type: "user", sessionId: "s-i", timestamp: at(4), message: { role: "user", content: "Also, the weather looks nice" } }),
    L({ type: "assistant", sessionId: "s-i", timestamp: at(5), message: { id: "a4", role: "assistant", content: [{ type: "tool_use", id: "b2", name: "Bash", input: { command: "git push origin other" } }] } }),
  ].join("\n");
  const tr = await (await fetch(`${url}/api/projects/${name}/traces?change=${ch.id}`, { method: "POST", headers: { authorization: `Bearer ${ada.key}`, "content-type": "application/x-ndjson" }, body: log })).json();
  await admin.review(ch.id, "approve", "Trimming at the source is right");

  const base = `${url}/api/projects/${name}`;
  assert.equal((await fetch(`${base}/changes/${ch.id}/intent`)).status, 401, "a private project's intent is for its members");
  // An agent reviewer gets the stated part without the trace gate: the person's review, the agent's own account, no trace steps.
  const rex = admin.as((await admin.addAgent("rex", "reviewer")).key);
  const stated = await rex.req("GET", `/changes/${ch.id}/intent`);
  assert.equal(stated.traced, false);
  assert.equal(stated.tracesHidden, 1);
  assert.match(stated.note, /an owner lets agents read them in Settings/);
  assert.deepEqual(stated.person.map((p: any) => p.kind), ["review"], "no asks from the trace");
  assert.ok(stated.agent.length && stated.agent.every((a: any) => a.stated && !a.step), "only the agent's stated acts");
  assert.deepEqual(stated.evidence, []);
  assert.equal((await fetch(`${base}/changes/${ch.id}/intent/otlp`, { headers: { authorization: `Bearer ${rex.key}` } })).status, 403, "the OTLP export is all trace");
  const it = await admin.req("GET", `/changes/${ch.id}/intent`);
  assert.equal(it.tracesHidden, undefined);
  assert.deepEqual(it.paths, ["src/db.js"]);
  assert.deepEqual(it.person.map((p: any) => [p.kind, p.text]), [["ask", "Trim titles before saving"], ["review", "approved: Trimming at the source is right"]]);
  assert.equal(it.traced, true);
  assert.deepEqual(it.agent.filter((a: any) => !a.stated).map((a: any) => a.kind), ["edit", "command"], "the push in the turn that edited db.js; not the later one");
  assert.deepEqual(it.agent.filter((a: any) => a.stated).map((a: any) => [a.kind, a.what]), [["loom", `Submitted change #${ch.id}`]], "the agent's own account comes along");
  assert.match(it.agent[0].why, /keeps every caller covered/);
  assert.equal(it.agent[0].trace, tr.id);
  assert.deepEqual(it.agent[0].step, { trace: tr.id, seq: it.agent[0].seq }, "a step id review_change takes");
  assert.deepEqual(it.evidence.map((e: any) => [e.trace, e.sha256]), [[tr.id, tr.sha256]]);
  assert.deepEqual(it.unexplained, []);
  // Once an owner lets agents read traces, the agent reviewer sees the steps and can comment on one.
  await admin.req("POST", "/settings", { traces: { agentsCanRead: true } });
  const full = await rex.req("GET", `/changes/${ch.id}/intent`);
  assert.equal(full.traced, true);
  assert.deepEqual(full.agent.filter((a: any) => !a.stated).map((a: any) => a.kind), ["edit", "command"]);
  const step = full.agent.find((a: any) => a.step).step;
  const rv = await rex.req("POST", `/changes/${ch.id}/reviews`, { verdict: "comment", mode: "intent", comments: [{ step, body: "Why trim in db.js and not the form?" }] });
  assert.ok(rv);
  assert.equal((await admin.change(ch.id)).status !== undefined, true, "the public change view still works");
});

test("a change with no trace still has an Intent: the agent's plan, its reasons per file and its summary", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-stated");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "stated intent", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.req("POST", "/intents", { taskId: t.id, paths: ["src/db.js", "src/server.js"], description: "Trim titles where they're saved" });
  const files = { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n", "src/server.js": (await ada.read("src/server.js", ws)) + "\n// note\n" };
  await ada.write(ws, files, "trim");
  const ch = await ada.req("POST", "/changes", { taskId: t.id, title: t.title, summary: "Titles are trimmed before saving.\n\n## What changed\n- db.js", explanations: { "src/db.js": "Trim before insert so every caller is covered" } });
  assert.match(ch.explainHint, /1 of 2 files have no reason.*src\/server\.js/, "submit names the files a reviewer gets no reason for");
  const it = await admin.req("GET", `/changes/${ch.id}/intent`);
  assert.equal(it.traced, false);
  assert.deepEqual(it.agent.map((a: any) => [a.kind, a.what, a.stated]), [
    ["loom", "Planned to change src/db.js, src/server.js", true],
    ["edit", "src/db.js", true],
    ["loom", `Submitted change #${ch.id}`, true],
  ]);
  assert.equal(it.agent[1].why, "Trim before insert so every caller is covered");
  assert.deepEqual(it.unexplained, ["src/server.js"]);
  const upd = await ada.req("POST", `/changes/${ch.id}/update`, { explanations: { "src/server.js": "A note for the next reader" } });
  assert.equal(upd.explainHint, undefined, "every file has a reason now");
  assert.deepEqual((await admin.req("GET", `/changes/${ch.id}/intent`)).unexplained, []);
});

test("one setting collects traces over OpenTelemetry: a session streams in, becomes the change's trace at submit, and isn't asked again", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-otel");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "otel", files: SEED, requiredApprovals: 1 });
  await admin.req("POST", "/settings", { traces: { askAll: true } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bob = admin.as((await admin.addAgent("bob", "builder")).key);
  const base = `${url}/api/projects/${name}`;

  const setup = await ada.req("GET", "/traces/otel-env?for=claude-code");
  assert.equal(setup.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, `${base}/otlp/v1/logs`);
  assert.equal(setup.collecting, true);
  assert.match((await ada.req("GET", "/traces/otel-env?for=codex")).toml, /\[otel\]/);

  const kv = (key: string, v: unknown) => ({ key, value: { stringValue: String(v) } });
  let seq = 0;
  const rec = (session: string, name: string, attrs: Record<string, unknown>) => ({ timeUnixNano: String(Date.now() * 1e6 + seq * 1e6), body: { stringValue: `claude_code.${name}` },
    attributes: [kv("session.id", session), kv("event.name", name), kv("event.sequence", ++seq), ...Object.entries(attrs).map(([k, v]) => kv(k, v))] });
  const send = (key: string, records: unknown[], type = "application/json") => fetch(`${base}/otlp/v1/logs`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": type },
    body: JSON.stringify({ resourceLogs: [{ resource: { attributes: [kv("service.name", "claude-code")] }, scopeLogs: [{ logRecords: records }] }] }) });
  assert.equal((await send(ada.key, [], "application/x-protobuf")).status, 415, "JSON only, and the error says how to set it");
  assert.equal((await fetch(`${base}/otlp/v1/traces`, { method: "POST", headers: { authorization: `Bearer ${ada.key}`, "content-type": "application/json" }, body: "{}" })).status, 200, "other signals are accepted and dropped");

  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
  const r = await send(ada.key, [
    rec("s-otel", "user_prompt", { prompt: "Trim titles before saving" }),
    rec("s-otel", "assistant_response", { response: "Trimming in db.js covers every caller." }),
    rec("s-otel", "tool_result", { tool_name: "Edit", success: "true", tool_input: JSON.stringify({ file_path: "/w/src/db.js", old_string: "a", new_string: "b" }) }),
    rec("s-otel", "tool_result", { tool_name: "mcp_tool", success: "true", tool_parameters: JSON.stringify({ mcp_server_name: "mergery", mcp_tool_name: "write_files" }), tool_input: JSON.stringify({ taskId: t.id }) }),
  ]);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { partialSuccess: {} });
  assert.equal((await admin.req("GET", "/traces")).traces.length, 1, "reading traces turns held events into the trace");

  const ch = await ada.submit(t.id, t.title, "Trim", {});
  assert.equal(ch.traceAsk, undefined, "an agent that streams its session isn't asked to attach it");
  const traces = (await admin.req("GET", `/traces?change=${ch.id}`)).traces;
  assert.equal(traces.length, 1, "linked to the change its session named");
  assert.equal(traces[0].runner, "claude code otel");
  const it = await admin.req("GET", `/changes/${ch.id}/intent`);
  assert.equal(it.traced, true);
  const edit = it.agent.find((a: any) => a.kind === "edit" && a.trace);
  assert.match(edit.why, /covers every caller/);
  assert.deepEqual(it.person.map((p: any) => p.text), ["Trim titles before saving"]);

  // More of the same session arrives later: the next read adds a version with it.
  await send(ada.key, [rec("s-otel", "user_prompt", { prompt: "Also handle tabs" }), rec("s-otel", "tool_result", { tool_name: "Edit", success: "true", tool_input: JSON.stringify({ file_path: "/w/src/db.js" }) })]);
  await admin.req("GET", `/changes/${ch.id}/intent`);
  const all = (await admin.req("GET", `/traces?change=${ch.id}&history=1`)).traces;
  assert.deepEqual(all.map((x: any) => x.version).sort(), [1, 2]);

  // An agent that doesn't stream is still asked, because the project collects traces.
  const t2 = await bob.createTask("Readme", "");
  const ws2 = (await bob.claim(t2.id)).workspace.name;
  await bob.write(ws2, { "README.md": (await bob.read("README.md", ws2)) + "\nmore\n" }, "readme");
  assert.match((await bob.submit(t2.id, t2.title, "Readme", {})).traceAsk ?? "", /collects session traces/);

  // A person's trace key streams too, filed under their agent.
  const jo = admin.as((await admin.req("POST", "/agents", { name: "jo", role: "human" })).key);
  assert.equal((await send(jo.key, [rec("s-jo", "user_prompt", { prompt: "hi" })])).status, 403, "people stream with a trace key, not their own");
  const k = await jo.req("POST", "/trace-keys", { kind: "codex", agent: "Codex" });
  assert.equal((await send(k.key, [rec("s-jo", "user_prompt", { prompt: "hi" })])).status, 200);
  assert.ok((await admin.req("GET", "/traces")).traces.some((x: any) => x.agentName === "Codex"));
});

test("any agent links its change to its whole session: on submit, on update, on a trace, or with an Agent-Session commit trailer", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-session");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "session links", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const run = "https://ci.example.com/runs/1";

  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
  await assert.rejects(ada.submit(t.id, t.title, "Trim", { sessionUrl: "javascript:alert(1)" }), /https link/);
  const ch = await ada.submit(t.id, t.title, "Trim", { sessionUrl: run });
  let it = await admin.req("GET", `/changes/${ch.id}/intent`);
  assert.deepEqual(it.sessions, [{ url: run, agentName: "ada" }]);
  assert.equal(it.traced, false);

  const steps = [{ ts: "2026-12-26T10:00:00Z", kind: "prompt", text: "Trim titles" }, { ts: "2026-12-26T10:00:09Z", kind: "tool_call", tool: "Edit", input: { file_path: "src/db.js" } }].map((x) => JSON.stringify(x)).join("\n");
  const tr = await ada.req("POST", "/traces", { text: steps, source: "steps", sessionUrl: "https://ci.example.com/runs/2", change: ch.id, session: "s-1" });
  assert.equal(tr.sessionUrl, "https://ci.example.com/runs/2");
  it = await admin.req("GET", `/changes/${ch.id}/intent`);
  assert.deepEqual(it.sessions.map((x: any) => x.url), [run, "https://ci.example.com/runs/2"], "the change's link, then its traces' links");

  await ada.req("POST", `/changes/${ch.id}/update`, { sessionUrl: "https://ci.example.com/runs/3" });
  assert.equal((await admin.req("GET", `/changes/${ch.id}/intent`)).sessions[0].url, "https://ci.example.com/runs/3");
});

test("session traces are opt-in: a person's trace key installs the hook, uploads as their agent, and can do nothing else", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const name = project("e2e-tracekey");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "opt-in traces", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const jo = admin.as((await admin.req("POST", "/agents", { name: "jo", role: "human" })).key);
  const ann = admin.as((await admin.req("POST", "/agents", { name: "ann", role: "human" })).key);

  await assert.rejects(ada.req("POST", "/trace-keys", {}), /people/, "agents upload with their own key");
  assert.deepEqual(await jo.req("GET", "/trace-keys"), [], "off until a person turns it on");
  const k = await jo.req("POST", "/trace-keys", {});
  assert.match(k.key, /^mergerytrace_/);
  assert.equal(k.agent, "Claude Code");

  // The installer saves the key outside the repository and adds a SessionEnd hook to the repository's personal settings.
  const home = mkdtempSync(join(tmpdir(), "loom-home-")), repo = mkdtempSync(join(tmpdir(), "loom-repo-"));
  const script = join(process.cwd(), "public/trace-hook.mjs");
  const henv = { ...process.env, HOME: home, LOOM_URL: "", LOOM_PROJECT: "", LOOM_KEY: "", MERGERY_URL: "", MERGERY_PROJECT: "", MERGERY_KEY: "" };
  await run("node", [script, "--install", url!, name, k.key], { env: henv, cwd: repo });
  const settings = JSON.parse(readFileSync(join(repo, ".claude/settings.local.json"), "utf8"));
  const command: string = settings.hooks.SessionEnd[0].hooks[0].command;
  assert.match(command, new RegExp(`trace-hook\\.mjs" --project ${name}$`));
  assert.ok(!readFileSync(join(repo, ".claude/settings.local.json"), "utf8").includes(k.key), "the key stays out of the repository");
  assert.equal(statSync(join(home, ".loom/traces", `${name}.json`)).mode & 0o777, 0o600);
  await run("node", [script, "--install", url!, name, k.key], { env: henv, cwd: repo });
  assert.equal(JSON.parse(readFileSync(join(repo, ".claude/settings.local.json"), "utf8")).hooks.SessionEnd.length, 1, "installing twice keeps one hook");

  // Claude Code runs the hook with the session on stdin.
  const log = join(repo, "session.jsonl");
  writeFileSync(log, JSON.stringify({ type: "user", sessionId: "s-k", timestamp: new Date().toISOString(), message: { role: "user", content: "Trim the titles" } }) + "\n");
  const child = (await import("node:child_process")).spawn("node", [join(home, ".loom/trace-hook.mjs"), "--project", name], { env: henv, cwd: repo });
  child.stdin.end(JSON.stringify({ session_id: "s-k", transcript_path: log, hook_event_name: "SessionEnd" }));
  let err = ""; child.stderr.on("data", (d) => (err += d));
  await new Promise((r) => child.on("close", r));
  assert.match(err, /uploaded as trace #\d+/);
  const traces = (await jo.req("GET", "/traces")).traces;
  assert.equal(traces.length, 1);
  assert.equal(traces[0].agentName, "Claude Code", "filed under the person's own agent");
  assert.equal(traces[0].runner, "claude-code SessionEnd");

  // The key uploads and nothing else; only its person or an owner sees and revokes it.
  const tk = admin.as(k.key);
  await assert.rejects(tk.req("GET", "/traces"), /only upload/);
  await assert.rejects(tk.req("POST", "/tasks", { title: "x" }), /only upload/);
  assert.deepEqual(await ann.req("GET", "/trace-keys"), []);
  await assert.rejects(ann.req("DELETE", `/trace-keys/${k.id}`), /its person or an owner/);
  assert.equal((await admin.req("GET", "/trace-keys")).length, 1);
  await jo.req("DELETE", `/trace-keys/${k.id}`);
  await assert.rejects(tk.req("POST", "/traces", { text: "hello" }), /unknown agent key/);

  await run("node", [join(home, ".loom/trace-hook.mjs"), "--uninstall", name], { env: henv, cwd: repo });
  assert.equal(JSON.parse(readFileSync(join(repo, ".claude/settings.local.json"), "utf8")).hooks, undefined);
  assert.ok(!existsSync(join(home, ".loom/traces", `${name}.json`)));

  // Codex: notify after each turn; the session uploads once it has been idle.
  const cx = await jo.req("POST", "/trace-keys", { agent: "Codex" });
  const ienv = { ...henv, LOOM_TRACE_IDLE_SECONDS: "1" };
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex/config.toml"), 'model = "gpt-6-codex"\n\n[tui]\nnotifications = true\n');
  await run("node", [script, "--install", url!, name, cx.key, "--for", "codex"], { env: ienv, cwd: repo });
  const toml = readFileSync(join(home, ".codex/config.toml"), "utf8");
  assert.match(toml.split("\n")[0], /^notify = \["node", ".*trace-hook\.mjs", "--codex-notify"\]/, "notify goes at the top level");
  assert.match(toml, /\[tui\]\nnotifications = true/, "the rest of the config stays");
  mkdirSync(join(home, ".codex/sessions/2026/11/12"), { recursive: true });
  const thread = "0193-thread-abc";
  writeFileSync(join(home, `.codex/sessions/2026/11/12/rollout-2026-11-12T03-00-00-${thread}.jsonl`), [
    { timestamp: new Date().toISOString(), type: "session_meta", payload: { id: thread, cwd: repo } },
    { timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "fix the flaky test" }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  const notify = JSON.stringify({ type: "agent-turn-complete", "thread-id": thread, "turn-id": "1", cwd: join(repo, "src"), "input-messages": [], "last-assistant-message": "done" });
  await run("node", [join(home, ".loom/trace-hook.mjs"), "--codex-notify", notify], { env: ienv, cwd: repo });
  const elsewhere = JSON.stringify({ type: "agent-turn-complete", "thread-id": "other", cwd: tmpdir() });
  await run("node", [join(home, ".loom/trace-hook.mjs"), "--codex-notify", elsewhere], { env: ienv, cwd: tmpdir() });
  let cxTrace: any;
  for (let i = 0; i < 40 && !cxTrace; i++) {
    await new Promise((r) => setTimeout(r, 250));
    cxTrace = (await jo.req("GET", "/traces")).traces.find((t: any) => t.source === "codex");
  }
  assert.ok(cxTrace, "the Codex session uploaded after going idle");
  assert.equal(cxTrace.sessionId, thread);
  assert.equal(cxTrace.agentName, "Codex");
  assert.equal(cxTrace.runner, "codex notify");

  // OpenCode: a plugin that reads the session through OpenCode's client once it's idle.
  const oc = await jo.req("POST", "/trace-keys", { agent: "OpenCode" });
  await run("node", [script, "--install", url!, name, oc.key, "--for", "opencode"], { env: ienv, cwd: repo });
  const plugin = join(home, ".config/opencode/plugins/loom-trace.js");
  assert.ok(existsSync(plugin));
  const session = { info: { id: "ses_9" }, messages: [{ info: { id: "m1", sessionID: "ses_9", role: "user", time: { created: Date.now() } }, parts: [{ type: "text", text: "Trim titles" }] }] };
  const client = { session: { get: async () => ({ data: session.info }), messages: async () => ({ data: session.messages }) } };
  const saved = process.env.HOME, idle = process.env.LOOM_TRACE_IDLE_SECONDS;
  process.env.HOME = home; process.env.LOOM_TRACE_IDLE_SECONDS = "0";
  try {
    const { LoomTrace } = await import(`${plugin}?t=${Date.now()}`);
    const hooks = await LoomTrace({ client, directory: repo });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_9" } } });
    let ocTrace: any;
    for (let i = 0; i < 40 && !ocTrace; i++) {
      await new Promise((r) => setTimeout(r, 250));
      ocTrace = (await jo.req("GET", "/traces")).traces.find((t: any) => t.source === "opencode");
    }
    assert.ok(ocTrace, "the OpenCode session uploaded");
    assert.equal(ocTrace.sessionId, "ses_9");
    assert.equal(ocTrace.agentName, "OpenCode");
    assert.equal(ocTrace.stepCount ?? ocTrace.steps, 1);
  } finally { process.env.HOME = saved; if (idle === undefined) delete process.env.LOOM_TRACE_IDLE_SECONDS; else process.env.LOOM_TRACE_IDLE_SECONDS = idle; }

  await run("node", [join(home, ".loom/trace-hook.mjs"), "--uninstall", name], { env: ienv, cwd: repo });
  assert.ok(!readFileSync(join(home, ".codex/config.toml"), "utf8").includes("trace-hook"), "Codex's notify is taken out");
  assert.ok(!existsSync(plugin), "the OpenCode plugin is removed");
  assert.ok(!existsSync(join(home, ".loom/traces", `${name}.json`)));
});

test("per-agent limits: paths, changes a day and check minutes, from the agent, its key, its join code or the project", { skip: !url, timeout: 180_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-limits");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "limits", files: SEED, requiredApprovals: 1 });
  const adaKey = await admin.addAgent("ada", "builder");
  const ada = admin.as(adaKey.key);

  // Paths: writes, intents and changes outside them are refused, with what's allowed.
  await assert.rejects(ada.req("POST", `/agents/${adaKey.id}/limits`, { limits: { paths: ["src/"] } }), /owners/);
  const set = await admin.req("POST", `/agents/${adaKey.id}/limits`, { limits: { paths: ["src/db.js"], changesPerDay: 1 } });
  assert.deepEqual(set.effective, { paths: ["src/db.js"], changesPerDay: 1 });
  assert.deepEqual((await ada.req("GET", "/me")).limits.effective, { paths: ["src/db.js"], changesPerDay: 1 }, "whoami says what the agent may do");
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await assert.rejects(ada.req("POST", "/intents", { taskId: t.id, paths: ["README.md"] }), /may only declare an intent on src\/db\.js/);
  await ada.intent(t.id, ["src/"], "trim"); // reaches into its scope
  await assert.rejects(ada.write(ws, { "src/server.js": "x" }, "nope"), /may only write src\/db\.js; not src\/server\.js/);
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
  const ch = await ada.submit(t.id, t.title, "Trim", {});
  assert.ok(ch.id);

  // Changes a day count across every agent under the key.
  const t2 = await ada.createTask("Second", "");
  const ws2 = (await ada.claim(t2.id)).workspace.name;
  await ada.write(ws2, { "src/db.js": (await ada.read("src/db.js", ws2)) + "\n// two\n" }, "two");
  await assert.rejects(ada.submit(t2.id, t2.title, "Two", {}), /may open 1 change a day/);

  // Project defaults apply to agents without their own; a join code's limits beat the defaults.
  await admin.req("POST", "/agent-limits", { limits: { changesPerDay: 5, checkMinutesPerDay: 3 } });
  const bob = await admin.addAgent("bob", "builder");
  assert.deepEqual((await admin.req("GET", `/agents/${bob.id}/limits`)).effective, { changesPerDay: 5, checkMinutesPerDay: 3 });
  const jc = await admin.req("POST", "/join-codes", { role: "builder", maxUses: 1, expiresInHours: 1, limits: { paths: ["docs/"] } });
  const joined = await (await fetch(`${url}/api/projects/${name}/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: jc.code, name: "outsider" }) })).json();
  assert.deepEqual((await admin.req("GET", `/agents/${joined.id}/limits`)).effective, { paths: ["docs/"], changesPerDay: 5, checkMinutesPerDay: 3 });
  // Clearing an agent's own limits falls back to the defaults.
  assert.deepEqual((await admin.req("POST", `/agents/${adaKey.id}/limits`, { limits: null })).effective, { changesPerDay: 5, checkMinutesPerDay: 3 });
  // 0 is no limit, and beats the default instead of falling back to it.
  assert.deepEqual((await admin.req("POST", `/agents/${bob.id}/limits`, { limits: { checkMinutesPerDay: 0 } })).effective, { changesPerDay: 5 });
  await assert.rejects(admin.req("POST", "/agent-limits", { limits: { paths: "src" } }), /list of path patterns/);
  await assert.rejects(admin.req("POST", "/agent-limits", { limits: { speed: 3 } }), /unknown limit/);
});

test("submit on push: a commit with a Loom-Submit trailer opens the change, no MCP needed", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-pushsubmit");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "submit on push", requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Say hello", "");
  const claim = await ada.claim(t.id);
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/loom-pushsubmit-`);
  const git = (...a: string[]) => run("git", ["-c", `http.extraHeader=Authorization: Bearer ${claim.workspace.token}`, "-c", "user.name=ada", "-c", "user.email=ada@example.com", ...a], { cwd: dir });
  await git("clone", claim.workspace.remote, ".");
  // A push without the trailer only shows in the activity.
  await writeFile(`${dir}/hello.txt`, "hello\n");
  await git("add", "hello.txt");
  await git("commit", "-m", "wip");
  await git("push", "origin", "HEAD:main");
  await sleep(1500);
  assert.ok(!(await admin.req("GET", "/events?after=0")).events.some((e: any) => e.type === "change.submitted"), "no trailer, no change");
  await writeFile(`${dir}/hello.txt`, "hello, world\n");
  await git("commit", "-am", "Say hello to the world\n\nAdds hello.txt for new visitors.\n\nLoom-Submit: Say hello");
  await git("push", "origin", "HEAD:main");
  let ch: any;
  for (let i = 0; i < 40 && !ch; i++) {
    await sleep(250);
    const events = (await admin.req("GET", "/events?after=0")).events;
    const opened = events.find((e: any) => e.type === "change.submitted");
    const id = opened?.change ?? opened?.changeId ?? opened?.change_id;
    if (id) ch = await ada.change(id);
  }
  assert.ok(ch, "the push opened a change");
  assert.equal(ch.title, "Say hello");
  assert.equal(ch.summary, "Adds hello.txt for new visitors.");
  assert.equal(ch.task_id, t.id);
});

test("check secrets: the merge queue's checks get them, agents' run_checks only when allowed, and output never shows them", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-secrets");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "check secrets", requiredApprovals: 1 });
  await admin.req("POST", "/settings", { checks: { command: `echo "token is $NPM_TOKEN"; [ -n "$NPM_TOKEN" ]` } });
  const adaKey = await admin.addAgent("ada", "builder");
  const ada = admin.as(adaKey.key);
  const value = "s3cr3t-npm-token-value";
  await assert.rejects(ada.req("POST", "/check-secrets", { name: "NPM_TOKEN", value }), /owners/);
  await assert.rejects(admin.req("POST", "/check-secrets", { name: "npm-token", value }), /env var name/);
  const saved = await admin.req("POST", "/check-secrets", { name: "NPM_TOKEN", value });
  assert.deepEqual(saved.secrets.map((s: any) => [s.name, s.onDemand]), [["NPM_TOKEN", false]]);
  assert.ok(!JSON.stringify(saved).includes(value), "the value is never sent back");

  const t = await ada.createTask("Add a file", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "a.txt": "a\n" }, "a");
  // An agent's own run doesn't get a merge-queue-only secret.
  const without = await ada.req("POST", `/tasks/${t.id}/checks`);
  assert.equal(without.ok, false);
  assert.match(without.output, /token is\s*$/m);
  // Allowed in run_checks: it gets it, and the output shows its name, not its value.
  await admin.req("POST", "/check-secrets", { name: "NPM_TOKEN", onDemand: true });
  const withIt = await ada.req("POST", `/tasks/${t.id}/checks`);
  assert.equal(withIt.ok, true, withIt.output);
  assert.match(withIt.output, /token is \[secret NPM_TOKEN\]/);
  assert.ok(!withIt.output.includes(value));

  // Back to merge queue only: the change still lands, because the queue's checks get every secret.
  await admin.req("POST", "/check-secrets", { name: "NPM_TOKEN", onDemand: false });
  const ch = await ada.submit(t.id, t.title, "a", {});
  await admin.review(ch.id, "approve", "ok");
  for (let i = 0; i < 60 && (await admin.change(ch.id)).status !== "merged"; i++) await sleep(500);
  const done = await admin.change(ch.id);
  assert.equal(done.status, "merged", JSON.stringify(done.checks ?? done.status));
  assert.ok(!JSON.stringify(done).includes(value), "nothing about the change shows the value");
  assert.deepEqual((await admin.req("DELETE", "/check-secrets/NPM_TOKEN")).secrets, []);
});

test("checks that passed on the same files aren't run again; a different tree or a failure runs", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-checks-reuse");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "checks reuse", files: { "a.txt": "a\n" }, requiredApprovals: 1 });
  await admin.req("POST", "/settings", { checks: { command: "test ! -f fail.txt" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Add b", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "b.txt": "b\n" }, "b");
  const first = await ada.req("POST", `/tasks/${t.id}/checks`);
  assert.equal(first.ok, true, first.output);
  assert.doesNotMatch(first.output, /already passed/);
  const again = await ada.req("POST", `/tasks/${t.id}/checks`);
  assert.equal(again.ok, true);
  assert.equal(again.ms, 0);
  assert.match(again.output, /already passed/);
  // Different files: they run.
  await ada.write(ws, { "fail.txt": "x\n" }, "fail");
  const failing = await ada.req("POST", `/tasks/${t.id}/checks`);
  assert.equal(failing.ok, false);
  // A failure is never reused.
  const failingAgain = await ada.req("POST", `/tasks/${t.id}/checks`);
  assert.equal(failingAgain.ok, false);
  assert.doesNotMatch(failingAgain.output, /already passed/);
  // Back to the files that passed: the merge queue reuses that pass and lands it.
  await ada.write(ws, { "fail.txt": null }, "unfail");
  const ch = await ada.submit(t.id, t.title, "b", {});
  await admin.review(ch.id, "approve", "ok");
  for (let i = 0; i < 60 && (await admin.change(ch.id)).status !== "merged"; i++) await sleep(500);
  const done = await admin.change(ch.id);
  assert.equal(done.status, "merged", JSON.stringify(done.checks ?? done.status));
  assert.match(done.checks.output, /already passed/);
});

test("the check runner fetches the code itself, and the branch it fetched is gone afterwards", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-checks-fetch");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "checks fetch", files: { "src/a.js": "export const a = 1;\n" }, requiredApprovals: 1 });
  // The fresh copy has the change's files and no .git, as the tar gave.
  await admin.req("POST", "/settings", { checks: { command: "test -f src/a.js && test -f b.txt && test ! -d .git" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Add b", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "b.txt": "b\n" }, "b");
  const own = await ada.req("POST", `/tasks/${t.id}/checks`);
  assert.equal(own.ok, true, own.output);
  assert.match(own.output, /fetched by the runner/);
  // Different files from the run above, so the merge queue runs them rather than reusing that pass.
  await ada.write(ws, { "c.txt": "c\n" }, "c");
  const ch = await ada.submit(t.id, t.title, "b", {});
  await admin.review(ch.id, "approve", "ok");
  for (let i = 0; i < 60 && (await admin.change(ch.id)).status !== "merged"; i++) await sleep(500);
  const done = await admin.change(ch.id);
  assert.equal(done.status, "merged", JSON.stringify(done.checks ?? done.status));
  assert.match(done.checks.output, /fetched by the runner/);
  // The short-lived branches are deleted once each run is done.
  const co = await admin.req("POST", "/checkout");
  let refs = "";
  for (let i = 0; i < 20; i++) {
    refs = (await run("git", ["-c", `http.extraHeader=Authorization: Bearer ${co.token}`, "ls-remote", co.remote])).stdout;
    if (!/mergery-checks\//.test(refs)) break;
    await sleep(250);
  }
  assert.doesNotMatch(refs, /mergery-checks\//);
});

test("bisect finds the change that broke a command, and one call reverts it through the merge queue", { skip: !url, timeout: 180_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-bisect");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "bisect", requiredApprovals: 0 });
  await admin.req("POST", "/settings", { checks: { command: "true" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const land = async (file: string) => {
    const t = await ada.createTask(`Add ${file}`, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.write(ws, { [file]: `${file}\n` }, file);
    const ch = await ada.submit(t.id, t.title, file, {});
    for (let i = 0; i < 60 && (await ada.change(ch.id)).status !== "merged"; i++) await sleep(250);
    assert.equal((await ada.change(ch.id)).status, "merged");
    return ch.id as number;
  };
  const a = await land("a.txt"), b = await land("b.txt"), c = await land("c.txt");

  const started = await ada.req("POST", "/bisects", { command: "test ! -f b.txt", reason: "b.txt must not exist" });
  assert.equal(started.status, "running");
  await assert.rejects(ada.req("POST", "/bisects", {}), /already running/);
  let done: any;
  for (let i = 0; i < 120 && (!done || done.status === "running"); i++) { await sleep(500); done = await ada.req("GET", `/bisects/${started.id}`); }
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.equal(done.culprit?.id, b, done.verdict);
  assert.ok(done.steps.length <= 4, `found in ${done.steps.length} runs`);
  assert.ok(done.steps.some((s: any) => s.change === a && s.ok), "stepped back to a change that passes");
  assert.ok(!done.steps.some((s: any) => s.change === c && s.ok));
  assert.ok((await admin.req("GET", "/events?after=0")).events.some((e: any) => e.type === "bisect.done"));

  // A person's revert goes straight to the queue and takes b.txt back out.
  await assert.rejects(admin.req("POST", `/changes/${a + 1000}/revert`, {}), /no change|not found|404/i);
  const rev = await admin.req("POST", `/changes/${b}/revert`, { reason: "bisect blamed it" });
  assert.equal(rev.reverts, b);
  assert.match(rev.title, new RegExp(`^Revert #${b}`));
  for (let i = 0; i < 60 && (await admin.change(rev.id)).status !== "merged"; i++) await sleep(250);
  assert.equal((await admin.change(rev.id)).status, "merged");
  await assert.rejects(admin.read("b.txt"), /not found|no file|404/i);
  assert.equal(await admin.read("a.txt"), "a.txt\n");
  assert.equal((await admin.change(b)).revertedBy, rev.id);
  await assert.rejects(admin.req("POST", `/changes/${b}/revert`, {}), /already reverts/);

  // An agent's revert needs review like any change.
  await admin.req("POST", "/settings", { requiredApprovals: 1 });
  const agentRev = await ada.req("POST", `/changes/${c}/revert`, {});
  assert.equal(agentRev.status, "review");
});

test("when changes by different agents keep failing the checks, Mergery bisects main by itself", { skip: !url, timeout: 180_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-autobisect");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "auto bisect", requiredApprovals: 0 });
  await admin.req("POST", "/settings", { checks: { command: "true" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bob = admin.as((await admin.addAgent("bob", "builder")).key);
  const submit = async (who: any, file: string) => {
    const t = await who.createTask(`Add ${file}`, "");
    const ws = (await who.claim(t.id)).workspace.name;
    await who.write(ws, { [file]: `${file}\n` }, file);
    const ch = await who.submit(t.id, t.title, file, {});
    for (let i = 0; i < 60 && ["queued", "merging"].includes((await who.change(ch.id)).status); i++) await sleep(250);
    return ch.id as number;
  };
  await submit(ada, "ok.txt");
  const bad = await submit(ada, "bad.txt");
  assert.equal((await ada.change(bad)).status, "merged");
  // A stricter check that main (because of bad.txt) now fails: every change after this fails too.
  await admin.req("POST", "/settings", { checks: { command: "test ! -f bad.txt" } });
  for (const [who, f] of [[ada, "x1.txt"], [bob, "x2.txt"], [bob, "x3.txt"]] as const) {
    const id = await submit(who, f);
    assert.equal((await who.change(id)).status, "checks_failed");
  }
  let b: any;
  for (let i = 0; i < 120 && b?.status !== "done"; i++) { await sleep(500); b = (await admin.req("GET", "/bisects")).bisects[0]; }
  assert.ok(b, "a bisect started");
  assert.equal(b.auto, true);
  assert.equal(b.culprit?.id, bad, JSON.stringify(b));
  // It also opened the revert, which waits for a person even though the project needs no approvals.
  let rid: number | undefined;
  for (let i = 0; i < 40 && !rid; i++) { rid = (await admin.req("GET", "/bisects")).bisects[0].culprit?.revertedBy ?? undefined; if (!rid) await sleep(250); }
  assert.ok(rid, "an automatic bisect opens the revert");
  await sleep(1000);
  assert.equal((await admin.change(rid!)).status, "review", "Mergery's own revert doesn't land without a person");
  await bob.review(rid!, "approve", "looks right");
  assert.equal((await admin.change(rid!)).status, "review", "an agent's approval isn't enough");
  await admin.req("POST", "/settings", { checks: { command: "true" } });
  const jo = admin.as((await admin.req("POST", "/agents", { name: "jo", role: "human" })).key);
  await jo.review(rid!, "approve", "yes, take it out");
  let st = "";
  for (let i = 0; i < 60 && st !== "merged"; i++) { await sleep(250); st = (await admin.change(rid!)).status; }
  assert.equal(st, "merged", "a person's approval lands it");
});

test("ask Mergery about a change or an incident, cited to trace steps; the incident view and the factory report", { skip: !url, timeout: 180_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-ask");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "ask", requiredApprovals: 0 });
  await admin.req("POST", "/settings", { checks: { command: "true" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const base = `${url}/api/projects/${name}`;
  const land = async (file: string, edits = 1) => {
    const t = await ada.createTask(`Add ${file}`, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.write(ws, { [file]: `${file}\n` }, file);
    const ch = await ada.submit(t.id, t.title, file, {});
    const now = new Date().toISOString();
    const lines = [
      { type: "user", sessionId: `s-${file}`, timestamp: now, message: { role: "user", content: `Add ${file}` } },
      { type: "assistant", sessionId: `s-${file}`, timestamp: now, message: { id: "m1", role: "assistant", model: "claude-test", usage: { input_tokens: 100, output_tokens: 10 }, content: [
        { type: "text", text: `I'll write ${file} without running the tests.` },
        ...Array.from({ length: edits }, (_, i) => ({ type: "tool_use", id: `w${i}`, name: "Write", input: { file_path: file, content: "x" } })),
      ] } },
    ];
    const tr = await (await fetch(`${base}/traces?source=claude-code&change=${ch.id}`, { method: "POST", headers: { authorization: `Bearer ${ada.key}`, "content-type": "application/x-ndjson" }, body: lines.map((l) => JSON.stringify(l)).join("\n") })).json();
    assert.equal(tr.change, ch.id);
    for (let i = 0; i < 60 && (await ada.change(ch.id)).status !== "merged"; i++) await sleep(250);
    return { id: ch.id as number, trace: tr.id as number };
  };
  await land("a.txt");
  const b = await land("b.txt", 7);
  await land("c.txt");

  // Ask about a change: the answer cites a step of its trace.
  await assert.rejects(ada.req("POST", "/ask", { question: "why?", change: b.id }), /people/);
  const ans = await admin.req("POST", "/ask", { question: "Did ada run the tests before writing b.txt?", change: b.id });
  assert.equal(ans.ok, true);
  assert.ok(ans.citations.length >= 1, JSON.stringify(ans));
  assert.match(ans.citations[0].ref, new RegExp(`^T${b.trace}\\.`));
  assert.match(ans.answer, /\[T\d+\.\d+\]/);

  // The incident view from a bisect: what landed since green, the suspect and what its author did.
  const bis = await admin.req("POST", "/bisects", { command: "test ! -f b.txt" });
  let done: any;
  for (let i = 0; i < 120 && (!done || done.status === "running"); i++) { await sleep(500); done = await admin.req("GET", `/bisects/${bis.id}`); }
  assert.equal(done.culprit?.id, b.id);
  const inc = await admin.req("GET", `/incident?bisect=${bis.id}`);
  assert.deepEqual(inc.changes.map((c: any) => c.id).includes(b.id), true);
  assert.equal(inc.suspect.id, b.id);
  assert.ok(inc.suspect.knew.length >= 1 && inc.suspect.knew.every((k: any) => k.ref.startsWith(`T${b.trace}.`)), "the steps where ada wrote b.txt");
  assert.equal((await admin.req("GET", `/incident?change=${b.id}`)).suspect.id, b.id);
  const incAns = await admin.req("POST", "/ask", { question: "What broke main?", bisect: bis.id });
  assert.ok(incAns.citations.length >= 1);

  // The factory report: thrash on b.txt, and each model's numbers.
  const rep = await admin.req("GET", "/report?days=7");
  assert.equal(rep.sessions, 3);
  assert.equal(rep.landed, 3);
  assert.ok(rep.findings.some((f: any) => f.kind === "thrash" && /b\.txt 7 times/.test(f.title)), JSON.stringify(rep.findings));
  assert.equal(rep.models.find((m: any) => m.model === "claude-test")?.landed, 3);
  assert.equal((await fetch(`${base}/report`, { headers: { authorization: `Bearer ${ada.key}` } })).status, 403);
  // A person can ask for a short summary at the top, cited to the report's own findings and rows.
  assert.equal(rep.summary, undefined, "no model call unless asked");
  const summed = await admin.req("GET", "/report?days=7&summary=1");
  assert.ok(summed.summary?.text, JSON.stringify(summed.summary));
  assert.ok(summed.summary.citations.every((c: any) => /^[SFMA]\d+$/.test(c.ref)), JSON.stringify(summed.summary.citations));

  // Scorecards: per model and agent, with the revert counted once the revert lands.
  const rev = await admin.req("POST", `/changes/${b.id}/revert`, {});
  for (let i = 0; i < 60 && (await admin.change(rev.id)).status !== "merged"; i++) await sleep(250);
  const sc = await admin.req("GET", "/scorecards?days=30");
  const m = sc.models.find((x: any) => x.name === "claude-test");
  assert.deepEqual([m.changes, m.landed, m.firstPassRate, m.reverted, m.revertRate, m.sessions], [3, 3, 100, 1, 33, 3]);
  assert.equal(m.tokensPerLanded, 110);
  assert.ok(sc.models.some((x: any) => x.name === "no trace" && x.changes === 1), "the revert has no trace");
  const adaCard = sc.agents.find((x: any) => x.name === "ada");
  assert.equal(adaCard.landed, 3);
  assert.equal((await admin.req("GET", "/scorecards?agent=ada")).agents.length, 1);
  // An agent the owners haven't let read traces still gets the change and review numbers, without what comes from traces.
  const adaSc = await (await fetch(`${base}/scorecards?days=30`, { headers: { authorization: `Bearer ${ada.key}` } })).json() as any;
  assert.equal(adaSc.agents.find((x: any) => x.name === "ada")?.landed, 3);
  assert.deepEqual(adaSc.models, []);
  assert.deepEqual(Object.keys(adaSc.agents.find((x: any) => x.name === "ada")).sort(), ["changes", "checksFailed", "closed", "conflicts", "firstPassRate", "key", "landed", "medianHoursToLand", "name", "person", "reverted", "revertRate", "reviews", "reworkPerChange", "weight"].sort(), "only fields that don't come from traces");
  assert.ok(adaSc.tracesHidden >= 3, JSON.stringify(adaSc));
  // Who knows b.txt: ada wrote it (who_knows reads this), and the root's own files count the same.
  const knows = (await (await fetch(`${base}/area?path=b.txt`, { headers: { authorization: `Bearer ${ada.key}` } })).json() as any).knows;
  assert.ok(knows.some((k: any) => k.agentName === "ada" && k.wrote >= 1 && k.person === false), JSON.stringify(knows));
  assert.ok((await admin.req("GET", "/area?path=(root)")).knows.some((k: any) => k.agentName === "ada"));
});

test("with no agent around to score a review eval, Mergery's review agent scores it", { skip: !url, timeout: 90_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-agenteval");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "evals without runners", requiredApprovals: 1 });
  await admin.req("POST", "/settings", { reviewAgent: { afterMinutes: 0 } });
  await admin.req("POST", "/evals", { name: "Done", rubric: "1 if the work is finished; 0 if it leaves TODOs.", blocking: true, threshold: 0.5 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const submit = async (file: string, text: string) => {
    const t = await ada.createTask(`Add ${file}`, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.write(ws, { [file]: text }, file);
    return (await ada.submit(t.id, t.title, file, {})).id as number;
  };
  const scored = async (id: number) => {
    let e: any;
    for (let i = 0; i < 60 && e?.status !== "done"; i++) { await sleep(250); e = (await admin.change(id)).evals.find((x: any) => x.eval === "Done"); }
    return e;
  };
  const good = await scored(await submit("ok.txt", "finished\n"));
  assert.equal(good.score, 0.9, JSON.stringify(good));
  assert.match(good.notes, /Mergery's review agent/);
  const id = await submit("todo.txt", "TODO: finish\n");
  const bad = await scored(id);
  assert.equal(bad.score, 0.2);
  assert.equal((await admin.change(id)).status, "changes_requested", "a blocking eval under its threshold sends it back, whoever scored it");
});

test("evals score every version of a change: command evals in the check container, review evals by an agent off the work list", { skip: !url, timeout: 180_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-evals");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "evals", requiredApprovals: 1 });
  await admin.req("POST", "/settings", { checks: { command: "true" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const rex = admin.as((await admin.addAgent("rex", "reviewer")).key);
  await assert.rejects(ada.req("POST", "/evals", { name: "Size", command: "true" }), /owners/);
  await assert.rejects(admin.req("POST", "/evals", { name: "Security", rubric: "x" }), /rubric/);
  await admin.req("POST", "/evals", { name: "Size", command: `n=$(cat *.txt | wc -c); echo "score: $(( n < 20 ? 100 : 30 ))%"` });
  await admin.req("POST", "/evals", { name: "Security", rubric: "1 if the change handles input safely and leaks nothing; 0 if it adds a hole.", blocking: true, threshold: 0.5 });

  const t = await ada.createTask("Add a note", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "note.txt": "short\n" }, "note");
  const ch = await ada.submit(t.id, t.title, "note", {});
  let evals: any[] = [];
  for (let i = 0; i < 60; i++) { evals = (await admin.change(ch.id)).evals; if (evals.find((e) => e.eval === "Size")?.status === "done") break; await sleep(250); }
  const size = evals.find((e) => e.eval === "Size");
  assert.equal(size.score, 1, JSON.stringify(size));
  assert.equal(evals.find((e) => e.eval === "Security").status, "pending");

  // The review eval is a job on the work list and in other agents' todo, not the author's.
  const work = await (await fetch(`${url}/api/projects/${name}/work`, { headers: { authorization: `Bearer ${rex.key}` } })).json();
  assert.ok(work.items.some((i: any) => i.kind === "eval" && i.change === ch.id));
  assert.ok((await rex.me()).todo.some((x: string) => /eval/.test(x)));
  assert.ok(!(await ada.me()).todo.some((x: string) => /eval to score/.test(x)));
  await assert.rejects(ada.req("POST", `/changes/${ch.id}/evals/Security/take`), /another agent/);
  const took = await rex.req("POST", `/changes/${ch.id}/evals/Security/take`);
  assert.match(took.rubric, /input safely/);
  // A blocking eval under its threshold sends the change back.
  const scored = await rex.req("POST", `/changes/${ch.id}/evals/Security`, { score: 0.2, notes: "Echoes user input into a shell command." });
  assert.equal(scored.passed, false);
  assert.equal((await ada.change(ch.id)).status, "changes_requested");

  // A new version gets new runs; the old score shows as previous.
  await ada.write(ws, { "note.txt": "a much longer note than before, over twenty bytes\n" }, "longer");
  await ada.update(ch.id, "longer");
  for (let i = 0; i < 60; i++) { evals = (await admin.change(ch.id)).evals; if (evals.find((e) => e.eval === "Size")?.status === "done") break; await sleep(250); }
  assert.equal(evals.find((e) => e.eval === "Size").score, 0.3);
  assert.equal(evals.find((e) => e.eval === "Size").previous, 1);
  assert.equal(evals.find((e) => e.eval === "Security").previous, 0.2);
  await rex.req("POST", `/changes/${ch.id}/evals/Security`, { score: "pass", notes: "Input is quoted now." });
  const list = (await admin.req("GET", "/evals")).evals;
  assert.equal(list.find((e: any) => e.name === "Size").scored, 2);
  assert.equal(list.find((e: any) => e.name === "Size").average, 0.65);
  assert.equal(list.find((e: any) => e.name === "Security").trend[0].runs, 2);
});

test("the code map: a project's files, exports and imports over HTTP and MCP, rebuilt when main moves", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-codemap");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "code map", files: SEED, requiredApprovals: 0 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const root = await ada.req("GET", "/codemap");
  assert.ok(root.folders.some((f: any) => f.path === "src"), JSON.stringify(root));
  const src = await ada.req("GET", "/codemap?path=src");
  assert.ok(src.files.length >= 2);
  assert.ok(src.files.every((f: any) => Array.isArray(f.exports) && Array.isArray(f.importedBy)));
  // MCP, as an agent would.
  const mcp = async (tool: string, args: any) => {
    const r = await (await fetch(`${url}/mcp/${name}`, { method: "POST", headers: { authorization: `Bearer ${ada.key}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) })).json();
    return JSON.parse(r.result.content[0].text.replace(/^[\s\S]*?(\{)/, "$1"));
  };
  // Land a new function; the map moves with main.
  const t = await ada.createTask("Add slugify", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "src/slug.js": "export function slugifyTitle(t) {\n  return t.toLowerCase();\n}\n", "src/use.js": "import { slugifyTitle } from \"./slug.js\";\nexport const go = () => slugifyTitle(\"A\");\n" }, "slug");
  const ch = await ada.submit(t.id, t.title, "slug", {});
  for (let i = 0; i < 60 && (await ada.change(ch.id)).status !== "merged"; i++) await sleep(250);
  const found = await mcp("search_code", { query: "slugify title" });
  assert.equal(found.results[0].path, "src/slug.js", JSON.stringify(found));
  const sym = await mcp("find_symbol", { name: "slugifyTitle" });
  assert.deepEqual(sym.defs.map((d: any) => [d.path, d.line, d.exported]), [["src/slug.js", 1, true]]);
  assert.deepEqual(sym.usedIn.map((u: any) => [u.path, u.imports]), [["src/use.js", ["src/slug.js"]]]);
  assert.deepEqual(sym.callers.map((c: any) => [c.path, c.how, c.sites]), [["src/use.js", "import", ["go:2"]]]);
  const file = await mcp("code_map", { path: "src/slug.js" });
  assert.deepEqual(file.files[0].importedBy, ["src/use.js"]);
  // Built incrementally after the landing: only the two new files were parsed, and reading it again parsed nothing.
  let status = await ada.req("GET", "/codemap/status");
  for (let i = 0; i < 40 && status.lastBuild?.head !== status.head; i++) { await sleep(250); status = await ada.req("GET", "/codemap/status"); }
  assert.equal(status.lastBuild.parsed, 2, JSON.stringify(status));
  assert.equal(sym.defs[0].end, 3);
  // A change in review: its own map, from its workspace, the unchanged files from the cache.
  const t2 = await ada.createTask("Rename slugify", "");
  const ws2 = (await ada.claim(t2.id)).workspace.name;
  await ada.write(ws2, { "src/slug.js": "export function slugifyName(t) {\n  return t.toLowerCase();\n}\n" }, "rename");
  await admin.req("POST", "/settings", { requiredApprovals: 1 });
  const ch2 = await ada.submit(t2.id, t2.title, "rename", {});
  const changeStatus = await ada.req("GET", `/codemap/status?change=${ch2.id}`);
  assert.equal(changeStatus.lastBuild.parsed, 1, JSON.stringify(changeStatus));
  const inChange = await mcp("find_symbol", { name: "slugifyName", changeId: ch2.id });
  assert.deepEqual(inChange.defs.map((d: any) => d.path), ["src/slug.js"]);
  assert.deepEqual((await mcp("find_symbol", { name: "slugifyName" })).defs, []);
  // Read again: the head's manifest and every outline come from SQLite, no tree walk, nothing parsed.
  const again = (await ada.req("GET", `/codemap/status?change=${ch2.id}`)).lastBuild;
  assert.deepEqual([again.walked, again.parsed], [false, 0]);
});

test("a preview link per change: static files or a build's output, sandboxed, behind an unguessable link", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-preview");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "preview", requiredApprovals: 1, private: true });
  await admin.req("POST", "/settings", { checks: { command: "true" }, preview: { dir: "site" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Landing page", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "site/index.html": "<h1>Hello v1</h1>", "site/app.js": "console.log(1)", "README.md": "not served" }, "page");
  const ch = await ada.submit(t.id, t.title, "page", {});
  let pv: any;
  for (let i = 0; i < 60 && pv?.status !== "ready"; i++) { await sleep(250); pv = (await ada.change(ch.id)).preview; }
  assert.equal(pv.status, "ready", JSON.stringify(pv));
  assert.equal(pv.files, 2);
  const page = await fetch(pv.url);
  assert.equal(page.status, 200, "a private project's preview opens with the link alone");
  assert.match(await page.text(), /Hello v1/);
  assert.match(page.headers.get("content-security-policy") ?? "", /^sandbox/);
  // Unlisted: search engines don't keep it, and its tokened link doesn't leak as a referrer.
  assert.match(page.headers.get("x-robots-tag") ?? "", /noindex.*nofollow/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match((await fetch(pv.url.replace(/\/[0-9a-f]{20}\//, "/00000000000000000000/"))).headers.get("x-robots-tag") ?? "", /noindex/, "a wrong link is unlisted too");
  assert.match((await fetch(`${pv.url}app.js`)).headers.get("content-type") ?? "", /javascript/);
  assert.equal((await fetch(`${pv.url}README.md`)).status, 404, "only the preview folder is served");
  assert.match(await (await fetch(`${pv.url}some/route`)).text(), /Hello v1/, "unknown routes get the app's index.html");
  assert.equal((await fetch(pv.url.replace(/\/[0-9a-f]{20}\//, "/00000000000000000000/"))).status, 404);

  // With a build command, the preview is the build's output folder; a new version replaces it.
  await admin.req("POST", "/settings", { preview: { command: "mkdir -p out && sed 's/v1/v2/' site/index.html > out/index.html && echo ok > out/built.txt", dir: "out" } });
  await ada.write(ws, { "site/index.html": "<h1>Hello v1 again</h1>" }, "again");
  await ada.update(ch.id, "again");
  const before = pv.head;
  for (let i = 0; i < 60; i++) { await sleep(250); pv = (await ada.change(ch.id)).preview; if (pv.status === "ready" && pv.head !== before) break; }
  assert.equal(pv.status, "ready", JSON.stringify(pv));
  assert.match(await (await fetch(pv.url)).text(), /Hello v2 again/);
  assert.equal(await (await fetch(`${pv.url}built.txt`)).text(), "ok\n");
  assert.ok((await admin.req("GET", "/events?after=0")).events.some((e: any) => e.type === "preview.ready"));
});

test("an agent key gets clone and pull commands for main, and pull brings in what landed since", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const name = project("e2e-pull");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "pull with a key", files: SEED, requiredApprovals: 0 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const root = mkdtempSync(join(tmpdir(), "mergery-pull-"));
  try {
    const first = await ada.req("POST", "/checkout", {});
    assert.match(first.pull, / pull /);
    assert.match(first.pullWithKey, /\/checkout \| jq -r \.pull \| sh$/);
    await run("sh", ["-c", first.clone], { cwd: root });
    const t = await ada.createTask("Note in db.js", "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.intent(t.id, ["src/db.js"], "note");
    await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// pulled\n" }, "note");
    const ch = await ada.submit(t.id, t.title, "", { plan: ["note"] });
    for (let i = 0; i < 60 && (await ada.change(ch.id)).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 500));
    const again = await ada.req("POST", "/checkout", {});
    await run("sh", ["-c", `git -C ${name}-main config user.email a@b.c && git -C ${name}-main config user.name a && ${again.pull}`], { cwd: root });
    assert.match(readFileSync(join(root, `${name}-main`, "src/db.js"), "utf8"), /\/\/ pulled/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agents say why: a widened intent, explanations on submit, a busy heartbeat that holds the task, one result shape", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-why");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "why", files: { "src/db.js": "a\n", "src/api.js": "b\n", "package.json": "{}\n", "package-lock.json": "{}\n" } });
  const keys: Record<string, string> = {};
  for (const n of ["ada", "bex"]) keys[n] = (await admin.addAgent(n, "builder")).key;
  const tool = async (who: string, name_: string, args: Record<string, unknown> = {}) => {
    const r = await (await fetch(`${url}/mcp/${name}`, { method: "POST", headers: { authorization: `Bearer ${keys[who]}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: name_, arguments: args } }) })).json();
    return r.result;
  };
  const ada = admin.as(keys.ada);
  const t = await ada.createTask("Trim", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  const first = (await tool("ada", "declare_intent", { taskId: t.id, paths: ["src/db.js"], description: "trim" })).structuredContent;
  const wider = (await tool("ada", "declare_intent", { taskId: t.id, paths: ["src/api.js"], reasons: { "src/api.js": "the route calls trim" } })).structuredContent;
  assert.equal(wider.intentId ?? wider.intent, first.intentId ?? first.intent, "declaring again widens the same intent");
  assert.deepEqual(wider.added, ["src/api.js"]);
  await ada.write(ws, { "src/db.js": "a2\n", "src/api.js": "b2\n", "package.json": "{\"bin\":1}\n", "package-lock.json": "{\"v\":2}\n" }, "v1");
  const ch = (await tool("ada", "submit_change", { taskId: t.id, summary: "trim", explanations: { "package.json": "bin moved here, agreed with bex" } })).structuredContent;
  assert.deepEqual(ch.undeclared, ["package.json"], "the lockfile needs no declaring");
  const detail = (await tool("bex", "get_change", { changeId: ch.id })).structuredContent;
  assert.equal(detail.brief.needsPerson, false);
  assert.match(detail.brief.files.find((f: any) => f.path === "package.json").flags[0].text, /agreed with bex/);
  assert.match(detail.brief.files.find((f: any) => f.path === "src/api.js").flags[0].text, /route calls trim/);
  assert.ok(detail.intents.every((i: any) => "agentId" in i && !("agent_id" in i)), "one shape: camelCase everywhere");
  // A busy agent's task can't be taken over, and status shows who is busy.
  await tool("ada", "heartbeat", { status: "testing", minutes: 20 });
  const status = (await tool("bex", "mergery_status")).structuredContent;
  assert.equal(status.agents.find((a: any) => a.name === "ada").state, "working");
  assert.match(status.agents.find((a: any) => a.name === "ada").busy.status, /testing/);
  assert.equal(status.stalledReviews[0].changeId, ch.id);
  const grab = await tool("bex", "claim_task", { taskId: t.id });
  assert.equal(grab.isError, true);
  assert.match(grab.content[0].text, /busy \(testing\)/);
  assert.equal(grab.structuredContent.error.code, "CONFLICT");
  await tool("ada", "heartbeat", { status: "idle" });
  assert.equal((await tool("bex", "mergery_status")).structuredContent.agents.find((a: any) => a.name === "ada").busy, null);
});

test("git login: plain git reads main and pushes to your own workspace, and nothing else", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const name = project("e2e-login");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "git login", files: SEED, requiredApprovals: 1 });
  const adaKey = (await admin.addAgent("ada", "builder")).key;
  const bobKey = (await admin.addAgent("bob", "builder")).key;
  const ada = admin.as(adaKey);
  const t = await ada.createTask("Say hello", "");
  const claim = await ada.claim(t.id);
  const co = await ada.req("POST", "/checkout", {});
  assert.ok(co.login && co.plainClone);

  // A home of its own, so the helper is set up as a person would.
  const home = await mkdtemp(`${tmpdir()}/loom-login-home-`);
  const dir = await mkdtemp(`${tmpdir()}/loom-login-`);
  const base = { ...process.env, HOME: home, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
  await assert.rejects(run("sh", ["-c", co.login], { env: base }), /MERGERY_KEY/, "without a key the setup stops before it changes anything");
  await run("sh", ["-c", co.login], { env: { ...base, MERGERY_KEY: adaKey } });
  // Older setups keep their key in LOOM_KEY; the helper still reads it.
  const git = (key: string, cwd: string, ...a: string[]) => run("git", ["-c", "user.name=ada", "-c", "user.email=ada@example.com", ...a], { cwd, env: { ...base, LOOM_KEY: key } });

  await git(adaKey, dir, "clone", co.remote, "main");
  await git(adaKey, `${dir}/main`, "fetch");
  await git(adaKey, `${dir}/main`, "commit", "--allow-empty", "-m", "not allowed");
  await assert.rejects(git(adaKey, `${dir}/main`, "push", "origin", "HEAD:main"), /merge queue/);

  await git(adaKey, dir, "clone", claim.workspace.remote, "ws");
  await writeFile(`${dir}/ws/hello.txt`, "hello\n");
  await git(adaKey, `${dir}/ws`, "add", ".");
  await git(adaKey, `${dir}/ws`, "commit", "-m", "hello");
  await git(adaKey, `${dir}/ws`, "push", "origin", "HEAD:main");
  // Another agent's key reads the workspace but can't push to it.
  await git(bobKey, `${dir}/ws`, "fetch");
  await git(adaKey, `${dir}/ws`, "commit", "--allow-empty", "-m", "bob's");
  await assert.rejects(git(bobKey, `${dir}/ws`, "push", "origin", "HEAD:main"));
  await assert.rejects(git("", `${dir}/ws`, "-c", "mergery.key=", "fetch"), /no agent key/);

  // The same repositories at Mergery's own address (/git/<repo>.git), with the same login.
  assert.match(co.plainClone, new RegExp(`^git clone ${url}/git/${name}\\.git `));
  await git(adaKey, dir, "clone", `${url}/git/${name}.git`, "alias");
  await git(adaKey, dir, "clone", `${url}/git/${claim.workspace.name}.git`, "alias-ws");
  await git(adaKey, `${dir}/alias-ws`, "commit", "--allow-empty", "-m", "through the alias");
  await git(adaKey, `${dir}/alias-ws`, "push", "origin", "HEAD:main");
  await assert.rejects(git(adaKey, `${dir}/alias`, "push", "origin", "HEAD:main"), /merge queue/);
});

test("a merge cut off after main moved finishes from main; a change whose workspace is gone is withdrawn, not retried", { skip: !url || !/127\.0\.0\.1|localhost/.test(url), timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-wedge");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "wedge", requiredApprovals: 0, files: { "src/a.js": "a\n", "src/b.js": "b\n", "src/c.js": "c\n" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bex = admin.as((await admin.addAgent("bex", "builder")).key);
  // Only wrangler dev's explorer can reach into a coordinator's tables, to recreate what a cut-off merge leaves behind.
  const sql = async (q: string, ...params: unknown[]) => {
    const r = await fetch(`${url}/cdn-cgi/local/explorer/api/workers/durable_objects/namespaces/loom-local-ProjectCoordinator/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable_object_name: name, queries: [{ sql: q, params }] }) });
    assert.ok(r.ok, `explorer query failed: ${r.status} ${await r.text()}`);
  };
  const until = async (id: number, ok: (c: any) => boolean) => {
    for (let i = 0; i < 60; i++) { const c = await admin.change(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 500)); }
    return admin.change(id);
  };
  const work = async (who: any, title: string, path: string, dependsOn: number[] = []) => {
    const t = await who.createTask(title, "", dependsOn);
    const ws = (await who.claim(t.id)).workspace.name;
    await who.intent(t.id, [path], title);
    await who.write(ws, { [path]: `${title}\n` }, title);
    return { t, ws };
  };

  // B5: change A landed, but the row says merging (the coordinator was cut off before its bookkeeping).
  const a = await work(ada, "Land A", "src/a.js");
  const chA = await ada.submit(a.t.id, "Land A", "", { plan: ["a"] });
  const landed = await until(chA.id, (c) => c.status === "merged");
  assert.equal(landed.status, "merged");
  const b = await ada.createTask("After A", "", [a.t.id]);
  await sql("UPDATE changes SET status = 'merging', merged_commit = NULL, merged_version = NULL, updated_at = ? WHERE id = ?", Date.now() - 25 * 60_000, chA.id);
  await sql("UPDATE tasks SET status = 'in_review' WHERE id = ?", a.t.id);
  await assert.rejects(bex.claim(b.id), /waits on task \d+ \(in_review, change #\d+ merging\)/);
  const stuck = (await admin.req("GET", "/overview")).attention.find((i: any) => i.kind === "stuck" && i.change === chA.id);
  assert.equal(stuck?.reason, "merge cut off partway");
  await assert.rejects(bex.req("POST", `/changes/${chA.id}/reconcile`), /403/);
  const fixed = await admin.req("POST", `/changes/${chA.id}/reconcile`);
  assert.equal(fixed.outcome, "merged");
  assert.equal(fixed.commit, landed.mergedCommit ?? landed.merged_commit);
  assert.equal(fixed.change, "merged");
  assert.equal((await admin.req("POST", `/changes/${chA.id}/reconcile`)).outcome, "already merged");
  await bex.claim(b.id);

  // Withdrawing: only the author or an owner, and the task goes back to its agent.
  await admin.req("POST", "/settings", { requiredApprovals: 1 });
  const c = await work(ada, "Land C", "src/c.js");
  const chC = await ada.submit(c.t.id, "Land C", "", { plan: ["c"] });
  await assert.rejects(bex.req("POST", `/changes/${chC.id}/withdraw`, {}), /403/);
  const w = await ada.req("POST", `/changes/${chC.id}/withdraw`, { reason: "not needed" });
  assert.equal(w.status, "closed");
  assert.equal(w.task.status, "claimed");
  assert.equal((await admin.change(chC.id)).status, "closed");

  // B6: an open change whose workspace was deleted is withdrawn by the queue, and submitting from a deleted workspace fails at once.
  const d = await work(ada, "Land D", "src/b.js");
  const chD = await ada.submit(d.t.id, "Land D", "", { plan: ["d"] });
  await sql("UPDATE workspaces SET status = 'deleted' WHERE name = ?", d.ws);
  await admin.req("POST", `/changes/${chD.id}/reconcile`);
  const gone = await admin.change(chD.id);
  assert.equal(gone.status, "closed");
  assert.equal((await admin.state()).tasks.find((t: any) => t.id === d.t.id).status, "open");
  const e = await work(ada, "Land E", "src/c.js");
  await sql("UPDATE workspaces SET status = 'deleted' WHERE name = ?", e.ws);
  await assert.rejects(ada.submit(e.t.id, "Land E", "", { plan: ["e"] }), /409.*was deleted/);
});

test("a check command that can't run is the project's, not the change's; a reworked change asks its human reviewer again", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-rework");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "rework", requiredApprovals: 1, files: { "src/a.js": "a\n", "src/b.js": "b\n" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bex = admin.as((await admin.addAgent("bex", "builder")).key);
  const jo = admin.as((await admin.req("POST", "/agents", { name: "jo", role: "human" })).key);
  const until = async (id: number, ok: (c: any) => boolean) => {
    for (let i = 0; i < 60; i++) { const c = await admin.change(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 500)); }
    return admin.change(id);
  };
  const t = await ada.createTask("Edit a", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/a.js"], "a");
  await ada.write(ws, { "src/a.js": "a1\n" }, "v1");
  const ch = await ada.submit(t.id, "Edit a", "", { plan: ["a"] });
  await ada.req("POST", `/changes/${ch.id}/reviewers`, { reviewers: ["jo"] });

  // Round one: another agent asks for changes; the author reworks it.
  await bex.review(ch.id, "request_changes", "rename it");
  assert.equal((await admin.change(ch.id)).status, "changes_requested");
  await jo.review(ch.id, "comment", "looking");
  await ada.write(ws, { "src/a.js": "a2\n" }, "v2");
  await ada.update(ch.id, "renamed");
  const reqs = (await admin.req("GET", `/changes/${ch.id}/reviewers`)).requested;
  const forJo = reqs.find((r: any) => r.reviewerName === "jo" && r.status === "open");
  assert.ok(forJo, `jo is asked again: ${JSON.stringify(reqs)}`);
  assert.match(forJo.reason, /back for review after bex asked for changes/);
  const ev = (await admin.events(0, 0)).events.find((e: any) => e.type === "review.requeued" && e.change_id === ch.id);
  assert.deepEqual(ev?.data.askedAgainNames, ["jo"]);

  // The checks can't run: a tool that isn't there. The failure says it's the setup, and the Stuck list says so too.
  await admin.req("POST", "/settings", { checks: { command: "definitely-not-a-tool --run" } });
  await jo.review(ch.id, "approve", "ok");
  const failed = await until(ch.id, (c) => c.status === "checks_failed");
  assert.equal(failed.status, "checks_failed");
  const fe = (await admin.events(0, 0)).events.filter((e: any) => e.type === "checks.failed" && e.change_id === ch.id).pop();
  assert.equal(fe.data.blame, "project");
  assert.match(fe.data.advice, /isn't your change/);
  assert.match(fe.data.output, /^\[Mergery\] \d+ files at [0-9a-f]{7}/);
  const stuck = (await admin.req("GET", "/overview")).attention.find((i: any) => i.kind === "stuck" && i.reason === "the check command can't run");
  assert.match(stuck?.detail ?? "", /`definitely-not-a-tool` isn't installed/);
  await admin.req("POST", "/settings", { checks: { command: "true" } });
  assert.ok(!(await admin.req("GET", "/overview")).attention.some((i: any) => i.reason === "the check command can't run"), "fixing the command clears it");

  // Updating at the same head after checks_failed, while jo's approval still holds, queues and merges it without asking for review again.
  await ada.update(ch.id, "retry checks");
  const landed = await until(ch.id, (c) => c.status === "merged");
  assert.equal(landed.status, "merged");
});

test("changes that touch only no-review paths land once the checks pass; anything else still waits for review", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-noreview");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "docs land", requiredApprovals: 1, files: { "docs/a.md": "a\n", "src/a.js": "a\n", "secret/k.md": "k\n" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  await assert.rejects(admin.req("POST", "/settings", { noReviewPaths: ["**"] }), /400/);
  const s = await admin.req("POST", "/settings", { noReviewPaths: ["docs/**", "secret/**"], checks: { command: "true" } });
  assert.deepEqual(s.noReviewPaths, ["docs/**", "secret/**"]);
  await admin.req("POST", "/protect", { paths: ["secret/"] });
  const until = async (id: number, ok: (c: any) => boolean) => {
    for (let i = 0; i < 60; i++) { const c = await admin.change(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 500)); }
    return admin.change(id);
  };
  const work = async (title: string, files: Record<string, string>) => {
    const t = await ada.createTask(title, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.intent(t.id, Object.keys(files), title);
    await ada.write(ws, files, title);
    return ada.submit(t.id, title, "", { plan: [title] });
  };
  const docs = await work("Docs", { "docs/a.md": "a2\n", "docs/b.md": "b\n" });
  const landed = await until(docs.id, (c) => c.status === "merged");
  assert.equal(landed.status, "merged", "docs land with no review");
  assert.equal(landed.reviews.length, 0);
  const merged = (await admin.events(0, 0)).events.find((e: any) => e.type === "change.merged" && e.change_id === docs.id);
  assert.equal(merged.data.noReview, true);
  const mixed = await work("Docs and code", { "docs/a.md": "a3\n", "src/a.js": "a2\n" });
  assert.equal((await admin.change(mixed.id)).status, "review", "one file outside the paths and it needs review");
  assert.equal((await admin.change(mixed.id)).approval.needed, 1);
  const guarded = await work("Secret", { "secret/k.md": "k2\n" });
  assert.equal((await admin.change(guarded.id)).status, "review", "protected paths still need their person");
});

test("a person's approval survives merging main in when the change's lines stay the same, and not otherwise", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-carry");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";
  // Two approvals needed and src/ protected: a person's approval alone leaves the change waiting, so main can move underneath it.
  await admin.createProject({ name, description: "carry", requiredApprovals: 2, files: { "src/a.js": body, "docs/n.md": "n\n" } });
  await admin.req("POST", "/settings", { noReviewPaths: ["docs/**"] });
  await admin.req("POST", "/protect", { paths: ["src/"] });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bex = admin.as((await admin.addAgent("bex", "builder")).key);
  const t = await ada.createTask("Fix line 20", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/a.js"], "fix");
  await ada.write(ws, { "src/a.js": body.replace("line 20\n", "line 20 fixed\n") }, "fix");
  const ch = await ada.submit(t.id, "Fix line 20", "", { plan: ["fix"] });
  await admin.review(ch.id, "approve", "ok");
  // Main moves: bex lands a docs change with no review.
  const t2 = await bex.createTask("Docs", "");
  const ws2 = (await bex.claim(t2.id)).workspace.name;
  await bex.intent(t2.id, ["docs/n.md"], "docs");
  await bex.write(ws2, { "docs/n.md": "n2\n" }, "docs");
  const docs = await bex.submit(t2.id, "Docs", "", { plan: ["docs"] });
  for (let i = 0; i < 60 && (await admin.change(docs.id)).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 500));
  assert.equal((await admin.change(docs.id)).status, "merged");

  const before = (await admin.change(ch.id)).head;
  await ada.sync(t.id);
  const after = await admin.change(ch.id);
  assert.notEqual(after.head, before, "merging main in moved the head");
  assert.ok(after.approval.approvers.some((a: any) => a.human), `the person's approval carried: ${JSON.stringify(after.approval)}`);
  assert.equal(after.approval.humanNeeded, false);
  const carried = (await admin.events(0, 0)).events.find((e: any) => e.type === "review.carried" && e.change_id === ch.id);
  assert.equal(carried?.data.from, before);

  // New code is a new review.
  await ada.write(ws, { "src/a.js": body.replace("line 20\n", "line 20 fixed twice\n") }, "again");
  await ada.update(ch.id, "changed it again");
  const again = await admin.change(ch.id);
  assert.equal(again.approval.humanNeeded, true, "changed lines need the person again");
});

test("fixing a conflict word by word keeps the approval, and a person the change doesn't need isn't asked again", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-conflict-carry");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  const head = "import { a, c, e } from \"x\";\n";
  await admin.createProject({ name, description: "carry", requiredApprovals: 1, files: { "src/a.js": head + "one\n", "src/b.js": head + "two\n" } });
  await admin.req("POST", "/protect", { paths: ["src/a.js"] });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bex = admin.as((await admin.addAgent("bex", "builder")).key);
  const until = async (id: number, ok: (c: any) => boolean) => {
    for (let i = 0; i < 60; i++) { const c = await admin.change(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 500)); }
    return admin.change(id);
  };
  const work = async (who: any, title: string, files: Record<string, string>) => {
    const t = await who.createTask(title, "");
    const ws = (await who.claim(t.id)).workspace.name;
    await who.intent(t.id, Object.keys(files), title);
    await who.write(ws, files, title);
    return { t, ch: await who.submit(t.id, title, "", { plan: [title] }) };
  };
  // Both edit the import line of each file: ada adds b, bex adds d.
  const A = await work(ada, "Add b", { "src/a.js": head.replace("a, c", "a, b, c") + "one\n", "src/b.js": head.replace("a, c", "a, b, c") + "two\n" });
  const B = await work(bex, "Add d", { "src/a.js": head.replace("c, e", "c, d, e") + "one\n", "src/b.js": head.replace("c, e", "c, d, e") + "two\n" });
  await admin.review(B.ch.id, "approve", "ok");
  assert.equal((await until(B.ch.id, (c) => c.status === "merged")).status, "merged");
  await admin.review(A.ch.id, "approve", "ok");
  assert.equal((await until(A.ch.id, (c) => c.status === "conflict")).status, "conflict");

  const merged = "import { a, b, c, d, e } from \"x\";\n";
  await ada.sync(A.t.id, { "src/a.js": merged + "one\n", "src/b.js": merged + "two\n" });
  const landed = await until(A.ch.id, (c) => c.status === "merged");
  assert.equal(landed.status, "merged", `the person's approval carried over the mechanical fix: ${JSON.stringify(landed.approval)}`);
  const evs = (await admin.events(0, 0)).events.filter((e: any) => e.change_id === A.ch.id);
  assert.ok(evs.some((e: any) => e.type === "review.carried"));

  // A change no rule needs a person for: after its conflict fix, the person who approved it isn't asked again.
  const C = await work(ada, "Edit b", { "src/b.js": merged.replace("a, b", "a, b, b2") + "two\n" });
  const D = await work(bex, "Edit b too", { "src/b.js": merged.replace("d, e", "d, d2, e") + "two\n" });
  await admin.review(D.ch.id, "approve", "ok");
  await until(D.ch.id, (c) => c.status === "merged");
  await admin.review(C.ch.id, "approve", "ok");
  // b.js isn't protected, so the merge queue takes it on jo's approval and finds the conflict.
  assert.equal((await until(C.ch.id, (c) => c.status === "conflict")).status, "conflict");
  // Take a side (no carry), so the change is back in review.
  await ada.sync(C.t.id, { "src/b.js": merged.replace("a, b", "a, b, b2") + "two\n" });
  assert.equal((await admin.change(C.ch.id)).status, "review");
  const requeued = (await admin.events(0, 0)).events.filter((e: any) => e.type === "review.requeued" && e.change_id === C.ch.id).pop();
  assert.deepEqual(requeued?.data.askedAgain, [], "the person who approved it isn't asked again");
});

// Needs a Trust server too (github.com/GeraniumLabs/Trust), and Mergery started with TRUST_URL
// pointing at it. LOOM_E2E_TRUST=1 says that's set up.
test("with the Trust add-on on, notes and decisions are mirrored (earlier ones too), and a merge flags the memories on files it changed", { skip: !url || !process.env.LOOM_E2E_TRUST, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-trust");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "Trust add-on", files: SEED, requiredApprovals: 0 });
  const off = await admin.req("POST", "/settings", {});
  assert.equal(off.trust.on, false, "off until an owner turns it on");
  assert.equal(off.trust.available, true);
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  await ada.req("POST", "/notes", { text: "Written before the add-on was on.", paths: ["src/db.js"] });
  assert.equal((await admin.req("POST", "/settings", { trust: true })).trust.on, true);

  const note = await ada.req("POST", "/notes", { text: "Titles are trimmed in db.js, not in the routes.", kind: "fact", paths: ["src/db.js"] });
  await admin.req("POST", "/decisions", { question: "Max title length?", decision: "200 characters", paths: ["src/db.js"] });
  const status = async () => (await admin.req("POST", "/settings", {})).trust;
  const until = async (ok: (s: any) => boolean) => {
    for (let i = 0; i < 40; i++) { const s = await status(); if (ok(s)) return s; await new Promise((r) => setTimeout(r, 250)); }
    return status();
  };
  let s = await until((x) => x.mirrored >= 3 || x.lastError);
  assert.equal(s.lastError, null);
  assert.equal(s.mirrored, 3, "the note from before Trust was on, the note and the decision");
  assert.equal(s.waiting, 0);
  assert.ok(s.space);
  const shown = (await admin.state()).project.trust;
  assert.equal(shown.on, true, "the dashboard's Settings page sees it");
  assert.equal(shown.mirrored, 3);
  // Mergery's own notes are untouched by the add-on.
  assert.ok(((await admin.req("GET", "/notes")) as any[]).some((n) => n.id === note.id));

  const t = await ada.createTask("Trim titles to 200", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/db.js"], "trim");
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim to 200\n" }, "trim");
  const ch = await ada.submit(t.id, t.title, "Trim", { plan: ["trim"] });
  s = await until((x) => x.lastMerge?.change === ch.id || x.lastError);
  assert.equal(s.lastError, null);
  assert.equal(s.lastMerge.stale, 3, "every memory pinned to db.js went stale with the merge");

  await ada.req("POST", `/notes/${note.id}/retire`);
  s = await until((x) => x.lastError !== undefined);
  assert.equal(s.lastError, null);
});

// Needs LOOM_E2E_TRUST_URL, a Trust server Mergery can reach, to make a space the way its /new page does.
test("an owner connects the project's own Trust space with its URL and admin key", { skip: !url || !process.env.LOOM_E2E_TRUST_URL, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const trust = process.env.LOOM_E2E_TRUST_URL!;
  const made = await (await fetch(`${trust}/api/spaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "own", scopes: [{ id: "project", label: "own", kind: "project" }] }) })).json();
  const spaceUrl = `${trust}/api/spaces/${made.space}`;
  const name = project("e2e-trust-own");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "own Trust space", files: SEED, requiredApprovals: 0 });
  await assert.rejects(admin.req("POST", "/settings", { trust: { url: spaceUrl, key: "trust_adm_wrong" } }), /refused that key/);
  await assert.rejects(admin.req("POST", "/settings", { trust: { url: "https://trust.example/not-a-space", key: "x" } }), /api\/spaces/);
  const on = (await admin.req("POST", "/settings", { trust: { url: spaceUrl, key: made.adminToken } })).trust;
  assert.equal(on.on, true);
  assert.equal(on.own, trust);
  assert.equal(on.space, made.space);
  assert.equal(JSON.stringify(on).includes(made.adminToken), false, "the key is never sent back");

  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  await ada.req("POST", "/notes", { text: "Dates are stored as UTC ISO strings.", paths: ["src/db.js"] });
  let s: any;
  for (let i = 0; i < 40; i++) { s = (await admin.req("POST", "/settings", {})).trust; if (s.mirrored || s.lastError) break; await new Promise((r) => setTimeout(r, 250)); }
  assert.equal(s.lastError, null);
  assert.equal(s.mirrored, 1);
  // It landed in the space the owner pasted.
  const exported = await (await fetch(`${spaceUrl}/export/project`, { headers: { authorization: `Bearer ${made.adminToken}` } })).text();
  assert.match(exported, /UTC ISO strings/);

  const off = (await admin.req("POST", "/settings", { trust: null })).trust;
  assert.equal(off.own, null);
  assert.equal(off.mirrored, 0);
});

test("an owner mirrors main to another git host: each landing is pushed, a copy pushed to directly waits for an overwrite", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const shim = process.env.LOOM_E2E_SHIM ?? "http://127.0.0.1:8790";
  // The shim stands in for GitHub: an empty repository and a token that can push to it.
  const copy = await fetch(`${shim}/repos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: project("e2e-copy") }) }).then((r) => r.json());
  const token = String(copy.token).split("?expires=")[0];
  const head = async () => (await run("git", ["ls-remote", copy.remote.replace("://", `://x:${token}@`), "refs/heads/main"])).stdout.split(/\s/)[0] || null;
  const name = project("e2e-mirror");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "main goes out", files: SEED, requiredApprovals: 1 });
  await assert.rejects(admin.req("PUT", "/settings/mirror", { url: copy.remote, token: "art_v1_not-a-token" }), /won't let this token push/);
  const set = await admin.req("PUT", "/settings/mirror", { url: copy.remote, token });
  assert.equal(set.mirror.auto, true);
  assert.equal(set.token.last4, token.slice(-4));
  const main0 = (await admin.req("GET", "/state")).project.mainHead;
  for (let i = 0; i < 40 && (await head()) !== main0; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(await head(), main0, "saving the mirror catches the copy up");

  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Note the mirror", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "MIRROR.md": "pushed out\n" }, "note");
  const ch = await ada.submit(t.id, "Note the mirror", "a note", { plan: ["write it"], tested: ["read it"] });
  await admin.review(ch.id, "approve", "ok");
  for (let i = 0; i < 60 && (await admin.change(ch.id)).status !== "merged"; i++) await new Promise((r) => setTimeout(r, 500));
  const main1 = (await admin.req("GET", "/state")).project.mainHead;
  assert.notEqual(main1, main0);
  for (let i = 0; i < 40 && (await head()) !== main1; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(await head(), main1, "the landing reached the copy");
  const status = await admin.req("GET", "/settings/mirror");
  assert.equal(status.last.ok, true);
  assert.equal(status.last.commit, main1);

  // Tags follow main out: an annotated tag with its notes, and deleting it takes it off the copy too.
  const tagThere = async () => (await run("git", ["ls-remote", copy.remote.replace("://", `://x:${token}@`), "refs/tags/v1.0.0"])).stdout.split(/\s/)[0] || null;
  const v1 = await admin.req("POST", "/tags", { name: "v1.0.0", notes: "First release" });
  assert.equal(v1.git.ok, true, v1.git.error);
  for (let i = 0; i < 40 && !(await tagThere()); i++) await new Promise((r) => setTimeout(r, 250));
  assert.ok(await tagThere(), "the tag reached the copy");
  const shown = (await admin.req("GET", "/tags")).tags[0];
  assert.equal(shown.mirror.ok, true, shown.mirror.error);
  await admin.req("DELETE", "/tags/v1.0.0");
  for (let i = 0; i < 40 && (await tagThere()); i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(await tagThere(), null, "the delete reached the copy");

  // Someone pushes to the copy: Push now refuses, Overwrite goes through.
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "loom-copy-"));
  await run("git", ["clone", "-q", copy.remote.replace("://", `://x:${token}@`), dir]);
  await run("git", ["-C", dir, "-c", "user.name=bo", "-c", "user.email=bo@example.com", "commit", "-q", "--allow-empty", "-m", "on the copy"]);
  await run("git", ["-C", dir, "push", "-q", "origin", "main"]);
  await assert.rejects(admin.req("POST", "/export", {}), /someone pushed to the copy directly/i);
  const forced = await admin.req("POST", "/export", { force: true });
  assert.equal(forced.forced, true);
  assert.equal(await head(), main1);

  // A one-off export somewhere else doesn't keep that token.
  const other = await fetch(`${shim}/repos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: project("e2e-export") }) }).then((r) => r.json());
  const once = await admin.req("POST", "/export", { url: other.remote, token: String(other.token).split("?expires=")[0] });
  assert.equal(once.commit, main1);
  assert.equal((await admin.req("GET", "/settings/mirror")).mirror.url, copy.remote, "the saved mirror is unchanged");
  await admin.req("DELETE", "/settings/mirror");
  assert.equal((await admin.req("GET", "/settings/mirror")).mirror, null);
});

test("a paying account's projects share monthly pools: checks and landed changes count toward the account, shown on its plan", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const login = `pool${Date.now().toString(36).slice(-5)}`;
  const cookie = ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const as = (method: string, path: string, body?: unknown) => fetch(`${url}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  await fetch(`${url}/api/admin/creators`, { method: "POST", headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ login }) });
  const name = project("e2e-pool");
  assert.equal((await as("POST", "/api/projects", { name, description: "pools", requiredApprovals: 0, checks: { command: "sleep 2" } })).status, 200);
  const before = await (await as("GET", "/api/billing")).json();
  assert.equal(before.plan, "free");
  assert.deepEqual(before.usage.used, { checks: 0, reviews: 0, changes: 0 });
  assert.equal(before.plans.pro.checkMinutesMonth, 2000);
  assert.equal(before.forSale.pro, true);
  assert.equal(before.forSale.swarm, true, "any plan is for sale on a test key");

  // The owner picks the larger check machine and back; the command stays.
  let s = await (await as("POST", `/api/projects/${name}/settings`, { checks: { size: "standard" } })).json();
  assert.deepEqual([s.checks.command, s.checks.size], ["sleep 2", "standard"]);
  s = await (await as("POST", `/api/projects/${name}/settings`, { checks: { size: "basic" } })).json();
  assert.equal(s.checks.size, "basic");
  assert.equal((await as("POST", `/api/projects/${name}/settings`, { checks: { size: "huge" } })).status, 400);

  const key = await (await as("POST", `/api/projects/${name}/agents`, { name: "ada", role: "builder" })).json();
  const ada = new Mergery(url, name, key.key);
  const t = await ada.createTask("Add a file", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.write(ws, { "a.txt": "a\n" }, "a");
  const ch = await ada.submit(t.id, t.title, "a", {});
  for (let i = 0; i < 60 && (await ada.change(ch.id)).status !== "merged"; i++) await sleep(500);
  assert.equal((await ada.change(ch.id)).status, "merged");
  const after = await (await as("GET", "/api/billing")).json();
  assert.equal(after.usage.used.changes, 1);
  assert.ok(after.usage.used.checks > 0, "the merge queue's check counted toward the month's minutes");
  assert.match(after.usage.month, /^\d{4}-\d{2}$/);

  // Switching plans needs a subscription first.
  assert.equal((await as("POST", "/api/billing/switch", { plan: "swarm" })).status, 409);
  assert.equal((await as("POST", "/api/billing/checkout", { plan: "nope" })).status, 400);
});

test("task dependencies must be task ids: a priority word is refused with a 400, and dependencies can be replaced or cleared", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-deps");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "dependency lists", files: SEED, requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const a = await ada.createTask("First", "");
  const b = await ada.createTask("Second", "", [a.id]);
  assert.deepEqual(b.depends_on, [a.id]);
  await assert.rejects(ada.req("POST", "/tasks", { title: "Bad", dependsOn: "high" }), /400: dependsOn must be a list of task ids.*looks like a priority/);
  await assert.rejects(ada.req("POST", "/tasks", { title: "Bad", dependsOn: [9999] }), /400: dependsOn: no task #9999/);
  await assert.rejects(ada.req("POST", "/tasks", { title: "Bad", related: "x" }), /400: related must be a list of task ids/);
  await assert.rejects(ada.req("POST", `/tasks/${a.id}/dependencies`, { dependsOn: [b.id] }), /400: that would make task \d+ wait on itself/);
  assert.deepEqual((await ada.req("POST", `/tasks/${b.id}/dependencies`, { dependsOn: [] })).depends_on, []);
  const work = await ada.req("GET", "/work");
  assert.ok(work.items.some((i: any) => i.task === b.id), "a cleared task is on the work list");
  await admin.req("DELETE", `/tasks/${a.id}`);
});

test("every agent records the person it works for; agents prefer their own person's tasks and are told to ask first about anyone else's", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-person");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "whose agent is this", files: SEED, requiredApprovals: 1 });
  await admin.req("POST", "/members", { login: "mia", owner: true });
  await admin.req("POST", "/members", { login: "noa", owner: true });
  const as = async (login: string) => {
    const cookie = ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
    return (method: string, path: string, body?: unknown) => fetch(`${url}/api/projects/${name}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  };
  const mia = await as("mia"), noa = await as("noa");

  // A key's person is whoever made it; a sub-agent under the key shares it.
  const adaKey = await mia("POST", "/agents", { name: "ada" });
  assert.equal(adaKey.human, "mia");
  const ada = admin.as(adaKey.key);
  const me = await ada.me();
  assert.equal(me.person, "mia");
  assert.equal(me.agent.human.login, "mia");
  const sub = await fetch(`${url}/api/projects/${name}/me`, { headers: { authorization: `Bearer ${adaKey.key}`, "x-loom-agent": "ada-ui" } }).then((r) => r.json());
  assert.equal(sub.agent.under.id, adaKey.id);
  assert.equal(sub.person, "mia", "a sub-agent works for its key's person");
  assert.equal((await mia("POST", `/agents/${sub.agent.id}/human`, { login: "noa" })).status, 400, "a sub-agent's person is its key's");

  // A join code's person is whoever made the code.
  const jc = await noa("POST", "/join-codes", { role: "builder", maxUses: 1, expiresInHours: 1 });
  const bex = await (await fetch(`${url}/api/projects/${name}/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: jc.code, name: "bex" }) })).json();
  assert.equal(bex.human, "noa");
  assert.equal((await admin.as(bex.key).me()).person, "noa");

  // A key made with the server's admin token has no person until an owner says.
  const cyd = await admin.addAgent("cyd", "builder");
  const cydMe = await admin.as(cyd.key).me();
  assert.equal(cydMe.person, null);
  assert.match(cydMe.personNote, /doesn't know/);
  assert.equal((await noa("POST", `/agents/${cyd.id}/human`, { login: "nobody-here" })).status, 400);
  assert.equal((await noa("POST", `/agents/${cyd.id}/human`, { login: "noa" })).human.login, "noa");
  assert.equal((await admin.as(cyd.key).me()).person, "noa");

  // Tasks say who they came from; an agent's own person's come first.
  const fromNoa = await noa("POST", "/tasks", { title: "Noa's task" });
  const fromMia = await mia("POST", "/tasks", { title: "Mia's task" });
  const fromAda = await ada.createTask("Ada's own follow-up", "");
  const work = await ada.req("GET", "/work");
  const tasks = work.items.filter((i: any) => i.kind === "task");
  assert.deepEqual(tasks.map((t: any) => t.task), [fromMia.id, fromAda.id, fromNoa.id], "mia's tasks (filed by her or by her agent) first");
  assert.deepEqual(tasks.map((t: any) => t.yours), [true, true, false]);
  assert.equal(tasks[2].from, "noa");
  assert.equal(work.yourPerson, "mia");
  assert.ok((await ada.me()).todo.some((t: string) => t.includes("came from mia")));
  const listed = (await ada.req("GET", "/tasks")).find((t: any) => t.id === fromNoa.id);
  assert.equal(listed.from, "noa");

  // Claiming another person's task says to ask first; claiming your own doesn't.
  const other = await ada.claim(fromNoa.id);
  assert.equal(other.from, "noa");
  assert.equal(other.yours, false);
  assert.match(other.askFirst, /came from noa, not from mia/);
  await ada.req("POST", `/tasks/${fromNoa.id}/release`, {});
  const own = await ada.claim(fromMia.id);
  assert.equal(own.yours, true);
  assert.equal(own.askFirst, undefined);

  // The change records the person its agent worked for.
  const ws = own.workspace.name;
  await ada.intent(fromMia.id, ["src/db.js"], "trim");
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
  const ch = await ada.submit(fromMia.id, "Trim", "Trim", { plan: ["trim"] });
  const detail = await ada.change(ch.id);
  assert.equal(detail.human.login, "mia");
  assert.equal(detail.from, "mia");
  const agentPage = await admin.req("GET", `/agents/${adaKey.id}`);
  assert.equal(agentPage.agent.person, "mia");
});

test("the site's owners see an Admin link to /admin; everyone else doesn't", { skip: !url, timeout: 60_000 }, async () => {
  const meAs = async (login: string | null) => {
    const cookie = login ? ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0] : "";
    return (await fetch(`${url}/auth/me`, { headers: cookie ? { cookie } : {} })).json();
  };
  assert.equal((await meAs("jonathanherr")).siteOwner, true); // LOOM_OWNERS in wrangler.toml's dev vars
  assert.equal((await meAs(`not-owner-${Date.now().toString(36)}`)).siteOwner, false);
  assert.equal((await meAs(null)).siteOwner, false);
  assert.match(await (await fetch(`${url}/?project=sample`)).text(), /id="admin-open"[^>]*hidden/); // hidden until /auth/me says otherwise
});

test("an agent team: the lead breaks down the goal, members see its tasks first, outsiders wait, directives stay in the team", { skip: !url, timeout: 180_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-team");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "agent teams", files: SEED, requiredApprovals: 1 });
  const lena = admin.as((await admin.addAgent("lena", "builder")).key);
  const max = admin.as((await admin.addAgent("max", "builder")).key);
  const out = admin.as((await admin.addAgent("out", "builder")).key);

  // The agent that starts a team leads it; the goal is filed for it.
  const team = await lena.req("POST", "/teams", { name: "db cleanup", goalTitle: "Tidy the database layer", scope: ["src/db.js"] });
  assert.equal(team.leadName, "lena");
  assert.equal(team.goal.title, "Tidy the database layer");
  assert.deepEqual(team.scope, ["src/db.js"]);
  // Sub-tasks of the goal are the team's.
  const sub = await lena.req("POST", "/tasks", { title: "Trim titles in db.js", parent: team.goal.id });
  assert.equal(sub.team, team.id);
  await assert.rejects(out.req("POST", "/tasks", { title: "Sneak in", team: team.id }), /only team "db cleanup"'s members/);
  const loose = await out.createTask("Unrelated work");

  // Members see the team's tasks first; outsiders don't see them while they're held, and can't claim them.
  await max.req("POST", `/teams/${team.id}/join`, {});
  const maxWork = (await max.req("GET", "/work")).items.filter((i: any) => i.kind === "task");
  assert.equal(maxWork[0].team, team.id);
  assert.equal(maxWork[0].yourTeam, true);
  const outWork = (await out.req("GET", "/work")).items.filter((i: any) => i.kind === "task").map((i: any) => i.task);
  assert.ok(!outWork.includes(sub.id), "a held team task is hidden from outsiders");
  assert.ok(outWork.includes(loose.id));
  assert.deepEqual((await max.req("GET", `/work?team=${team.id}`)).items.filter((i: any) => i.kind === "task").map((i: any) => i.task).sort(), [team.goal.id, sub.id].sort());
  await assert.rejects(out.claim(sub.id), /held for team "db cleanup".*join_team/);

  // The lead hands the task to a member; only the lead (or a person) can.
  await assert.rejects(max.req("POST", `/teams/${team.id}/tasks/${sub.id}/assign`, { agent: "max" }), /only team "db cleanup"'s lead/);
  const given = await lena.req("POST", `/teams/${team.id}/tasks/${sub.id}/assign`, { agent: "max" });
  assert.equal(given.assignee, (await max.me()).agent.id);
  const claimed = await max.claim(sub.id);
  // An intent outside the team's scope is allowed, and says so.
  const intent = await max.intent(sub.id, ["src/db.js", "src/routes.js"], "trim");
  assert.deepEqual(intent.outsideTeamScope.paths, ["src/routes.js"]);
  assert.ok(claimed.workspace.name);

  // A team directive reaches members only, and they ack it like a person's.
  const told = await lena.req("POST", `/teams/${team.id}/tell`, { body: "Keep the API unchanged" });
  assert.equal(told.awaitingAck, 2);
  const maxMe = await max.me();
  assert.match(maxMe.todo[0], /to your team "db cleanup": "Keep the API unchanged"/);
  assert.equal(maxMe.teams[0].id, team.id);
  assert.ok(!(await out.me()).directives.some((d: any) => d.seq === told.seq));

  // whoami tells the lead what is open; the view shows the roster and tasks.
  const view = await admin.req("GET", `/teams/${team.id}`);
  assert.deepEqual(view.roster.map((m: any) => [m.name, m.role]), [["lena", "lead"], ["max", "member"]]);
  assert.ok(view.taskList.some((t: any) => t.id === sub.id && t.assigneeName === "max"));
  assert.equal((await admin.req("GET", "/teams")).teams.length, 1);

  // Leaving hands the lead on; closing puts unlanded tasks back on the board for anyone.
  await lena.req("POST", `/teams/${team.id}/leave`, {});
  assert.equal((await admin.req("GET", `/teams/${team.id}`)).leadName, "max");
  await max.req("POST", `/tasks/${sub.id}/release`, {});
  const closed = await max.req("POST", `/teams/${team.id}/close`, { note: "done for now" });
  assert.equal(closed.status, "closed");
  assert.equal((await out.claim(sub.id)).task.team, null);
});

test("a team speaks to people through its lead, and its change needs one approval from outside the team", { skip: !url, timeout: 180_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-team2");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "agent teams, phase 2", files: SEED, requiredApprovals: 1 });
  const lena = admin.as((await admin.addAgent("lena", "builder")).key);
  const max = admin.as((await admin.addAgent("max", "builder")).key);
  const outsider = admin.as((await admin.addAgent("rex", "reviewer")).key);
  const team = await lena.req("POST", "/teams", { name: "db cleanup", goalTitle: "Tidy the database layer", goalDescription: "1. Trim titles\n2. Then indexes" });
  const sub = await lena.req("POST", "/tasks", { title: "Trim titles", parent: team.goal.id });
  await max.req("POST", `/teams/${team.id}/join`, {});

  // A member's question goes to the lead, not to people.
  const q = await max.req("POST", "/threads", { kind: "question", to: "humans", taskId: sub.id, body: "Trim or reject long titles?", default: "trim" });
  assert.equal(q.routedTo.leadName, "lena");
  assert.equal(q.to_agent, (await lena.me()).agent.id);
  assert.match((await lena.me()).todo.join("\n"), /1 question from team "db cleanup" waits for you/);
  const state = await admin.req("GET", "/state");
  assert.ok(!(state.attention ?? []).some((i: any) => i.kind === "question"), "nothing reaches Needs a person yet");
  const view1 = await admin.req("GET", `/teams/${team.id}`);
  assert.match(view1.plan, /Trim titles/);
  assert.deepEqual(view1.forLead.map((x: any) => x.thread), [q.id]);

  // The lead asks people; their answer comes back to the member's question.
  const up = await lena.req("POST", "/threads", { kind: "question", to: "humans", taskId: sub.id, body: "Trim or reject long titles? (from max)", escalates: q.id });
  assert.equal(up.to_agent, "humans");
  assert.equal(up.team, team.id);
  await admin.req("POST", `/threads/${up.id}/posts`, { body: "Trim them" });
  const back = await max.req("GET", `/threads/${q.id}`);
  assert.equal(back.status, "answered");
  assert.match(back.posts.at(-1).body, /answered: Trim them/);
  const view2 = await admin.req("GET", `/teams/${team.id}`);
  assert.equal(view2.forLead.length, 0, "an answered question no longer waits on the lead");

  // The team's change: a teammate's approval counts half and isn't enough; an outside approval lands it.
  const ws = (await max.claim(sub.id)).workspace.name;
  await max.intent(sub.id, ["src/db.js"], "trim");
  await max.write(ws, { "src/db.js": (await max.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
  const ch = await max.submit(sub.id, "Trim titles", "Trim", { plan: ["trim"] });
  const r1 = await lena.review(ch.id, "approve", "looks right");
  assert.equal(r1.approval.outsideNeeded, true);
  assert.equal(r1.approval.approvers[0].teammate, true);
  assert.match(r1.next, /needs one approval from outside the team/);
  const view3 = await admin.req("GET", `/teams/${team.id}`);
  assert.equal(view3.changes[0].id, ch.id);
  assert.equal(view3.changes[0].approval.outsideNeeded, true);
  assert.equal(view3.changes[0].approval.approvers[0].teammate, true);
  const r2 = await outsider.review(ch.id, "approve", "fine");
  assert.equal(r2.approval.outsideNeeded, false);
  assert.ok(r2.approval.ok || r2.approval.reviewing.length === 0);
});

test("the audit log: owners' settings, protected paths, people and stand-ins, newest first, readable by members only", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-audit");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "who did what", files: SEED, requiredApprovals: 1 });
  await admin.req("POST", "/members", { login: "mia" });
  const cookie = ((await fetch(`${url}/auth/dev?login=mia`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const mia = (method: string, path: string, body?: unknown) => fetch(`${url}/api/projects/${name}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

  await admin.req("POST", "/settings", { requiredApprovals: 2, protectedPaths: ["src/db.js"], autoBisect: false });
  await admin.req("POST", "/settings", { requiredApprovals: 2 });
  assert.equal((await mia("POST", "/settings", { requiredApprovals: 0 })).status, 403, "a member can't change settings");
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  await assert.rejects(ada.req("GET", "/audit"), /403/, "agents can't read the audit log");
  const si = await admin.req("POST", "/standins", { for: "mia", name: "mia-pager", scopes: [] });
  await assert.rejects(admin.as(si.key).req("GET", "/audit"), /403/, "nor can a stand-in key");

  const log = await mia("GET", "/audit");
  assert.equal(log.status, 200, "members read it");
  const types = log.entries.map((e: any) => e.type);
  const changed = log.entries.filter((e: any) => e.type === "settings.changed");
  assert.equal(changed.length, 1, "a save that changes nothing adds nothing");
  assert.deepEqual(changed[0].data.changes, [{ setting: "requiredApprovals", from: 1, to: 2 }, { setting: "autoBisect", from: true, to: false }]);
  assert.equal(changed[0].as, "person");
  assert.ok(types.includes("paths.protected"), "protecting paths in settings is recorded");
  assert.ok(types.includes("member.added") && types.includes("standin.created"));
  assert.ok(!types.includes("agent.joined"), "agents' own comings and goings stay out of it");
  assert.ok(log.entries.every((e: any, i: number) => i === 0 || e.seq < log.entries[i - 1].seq), "newest first");

  const page = await mia("GET", "/audit?limit=2");
  assert.equal(page.entries.length, 2);
  assert.equal(page.more, true);
  const next = await mia("GET", `/audit?limit=2&before=${page.before}`);
  assert.ok(next.entries.every((e: any) => e.seq < page.before), "the next page is older");
});

test("personal tokens act as their person on the project API until revoked; browser sessions are listed and signed out from elsewhere", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-pat");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "tokens and sessions", requiredApprovals: 1 });
  const login = `pat${Date.now().toString(36).slice(-5)}`;
  await admin.req("POST", "/members", { login });
  const signIn = async (ua: string) => ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual", headers: { "user-agent": ua } })).headers.get("set-cookie") ?? "").split(";")[0];
  const laptop = await signIn("Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0");
  const phone = await signIn("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1");
  const site = (cookie: string, method: string, path: string, body?: unknown) => fetch(`${url}/api${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const meVia = (headers: Record<string, string>) => fetch(`${url}/api/projects/${name}/me`, { headers }).then(async (r) => ({ status: r.status, body: await r.json() }));

  // Tokens: made from a browser, shown once, listed without the secret, and they act as the person.
  assert.equal((await site(laptop, "POST", "/account/tokens", { name: "" })).status, 400);
  const made = await site(laptop, "POST", "/account/tokens", { name: "release script", days: 30 });
  assert.equal(made.status, 200);
  const token = made.body.token as string;
  assert.match(token, /^mergery_pat_[A-Za-z0-9]{32}$/);
  const list = (await site(laptop, "GET", "/account/tokens")).body;
  assert.equal(list.length, 1);
  assert.equal(list[0].last4, token.slice(-4));
  assert.ok(!JSON.stringify(list).includes(token), "the list never shows the token");
  const asPerson = await meVia({ authorization: `Bearer ${token}` });
  assert.equal(asPerson.status, 200);
  assert.equal(asPerson.body.agent.name, login, "the token acts as its person");
  assert.equal((await fetch(`${url}/api/account/tokens`, { headers: { authorization: `Bearer ${token}` } })).status, 401, "a token can't manage tokens");
  assert.equal((await site(phone, "DELETE", `/account/tokens/pat_nosuchtoken`)).status, 404);
  assert.equal((await site(phone, "DELETE", `/account/tokens/${made.body.id}`)).status, 200);
  assert.equal((await meVia({ authorization: `Bearer ${token}` })).status, 401, "a revoked token stops working");
  assert.equal((await meVia({ authorization: "Bearer mergery_pat_madeup" })).status, 401);

  // Sessions: each sign-in is listed with its browser, the asking one marked.
  const sessions = (await site(laptop, "GET", "/account/sessions")).body;
  assert.deepEqual(sessions.map((x: any) => x.device).sort(), ["Firefox on Linux", "Safari on iOS"]);
  assert.equal(sessions.find((x: any) => x.current).device, "Firefox on Linux");
  const phoneId = sessions.find((x: any) => !x.current).id;
  assert.equal((await site(laptop, "DELETE", `/account/sessions/${phoneId}`)).status, 200);
  assert.equal((await site(phone, "GET", "/account")).status, 401, "the phone is signed out");
  assert.equal((await site(laptop, "GET", "/account")).status, 200, "the laptop isn't");

  // Sign out everywhere else keeps this browser only.
  const tablet = await signIn("Mozilla/5.0 (X11; CrOS x86_64) Chrome/120.0 Safari/537.36");
  assert.equal((await site(tablet, "GET", "/account")).status, 200);
  assert.equal((await site(laptop, "POST", "/account/sessions/others", {})).body.revoked, 1);
  assert.equal((await site(tablet, "GET", "/account")).status, 401);
  assert.equal((await site(laptop, "GET", "/account")).status, 200);
  assert.equal((await site(laptop, "GET", "/account/sessions")).body.length, 1);

  // Signing out ends the session for good, even for a copy of its cookie.
  await fetch(`${url}/auth/logout`, { method: "POST", headers: { cookie: laptop } });
  assert.equal((await site(laptop, "GET", "/account")).status, 401);
});

test("an owner renames, archives and hands over a project: the id stays, archived is read-only and reversible, only owners can", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-life");
  const tag = Date.now().toString(36).slice(-5);
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "rename, archive, transfer", requiredApprovals: 1 });
  const ann = `ann${tag}`, mia = `mia${tag}`;
  await admin.req("POST", "/members", { login: ann, owner: true });
  await admin.req("POST", "/members", { login: mia });
  await admin.req("POST", "/members", { login: "jonathanherr" });
  const cookieOf = async (login: string) => ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const as = (cookie: string) => (method: string, path: string, body?: unknown) => fetch(`${url}/api/projects/${name}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const owner = as(await cookieOf(ann)), member = as(await cookieOf(mia));
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);

  // Rename: a display name only; the id in links and git stays.
  assert.equal((await member("POST", "/settings", { displayName: "Todo service" })).status, 403);
  assert.equal((await owner("POST", "/settings", { displayName: "x".repeat(81) })).status, 400);
  assert.equal((await owner("POST", "/settings", { displayName: "  Todo   service " })).body.displayName, "Todo service");
  const st = (await owner("GET", "/state")).body;
  assert.equal(st.project.name, name);
  assert.equal(st.project.displayName, "Todo service");

  // Archive: owners only; read-only for everyone until unarchived.
  assert.equal((await member("POST", "/archive", {})).status, 403, "a member can't archive");
  assert.equal((await owner("POST", "/archive", {})).status, 200);
  assert.ok((await owner("GET", "/state")).body.project.archived, "the project says it's archived");
  await assert.rejects(ada.createTask("After the archive", ""), /archived/);
  assert.equal((await owner("POST", "/settings", { requiredApprovals: 2 })).status, 403, "settings are read-only too");
  assert.ok(Array.isArray(await ada.req("GET", "/tasks")), "reading still works");
  assert.equal((await owner("POST", "/archive", { archived: false })).status, 200);
  assert.ok((await ada.createTask("After unarchiving", "")).id, "work goes on once it's back");

  // Transfer: to one of the project's people who may own projects here, by an owner only.
  assert.equal((await member("POST", "/transfer", { login: "jonathanherr" })).status, 403);
  assert.equal((await owner("POST", "/transfer", { login: `nobody${tag}` })).status, 404, "not in the project");
  const refused = await owner("POST", "/transfer", { login: mia });
  assert.equal(refused.status, 409, "someone this server doesn't let own projects can't be handed one");
  const done = await owner("POST", "/transfer", { login: "jonathanherr" });
  assert.equal(done.status, 200);
  assert.equal(done.body.owner, "jonathanherr");
  assert.ok(done.body.members.find((p: any) => p.login === "jonathanherr").owner, "the new owner owns it");
  assert.ok(done.body.members.find((p: any) => p.login === ann).owner, "the one who handed it over stays an owner");
  assert.equal((await owner("POST", "/transfer", { login: "jonathanherr" })).status, 409, "already theirs");
});

test("repo rule files (AGENTS.md, skills) wait for a person by default, with a Rules badge; an owner can switch that off", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-rules");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "rules", requiredApprovals: 0, files: { "AGENTS.md": "# Rules\n\nRun the tests.\n", "src/a.js": "a\n" } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const s = await admin.req("POST", "/settings", {});
  assert.equal(s.rulesProtected, true, "on by default");
  const work = async (title: string, files: Record<string, string>) => {
    const t = await ada.createTask(title, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.intent(t.id, Object.keys(files), title);
    await ada.write(ws, files, title);
    return ada.submit(t.id, title, "", { plan: [title] });
  };
  const rules = await work("Change the rules", { "AGENTS.md": "# Rules\n\nRun the tests twice.\n", ".agents/skills/release/SKILL.md": "---\nname: release\ndescription: Cut a release.\n---\n" });
  const c = await admin.change(rules.id);
  assert.equal(c.status, "review", "with no approvals required, a rule change still waits");
  assert.equal(c.approval.humanNeeded, true);
  assert.deepEqual(c.approval.rules.sort(), [".agents/skills/release/SKILL.md", "AGENTS.md"]);
  const code = await work("Plain code", { "src/a.js": "a2\n" });
  assert.deepEqual((await admin.change(code.id)).approval.rules, []);
  assert.equal((await admin.req("POST", "/settings", { rulesProtected: false })).rulesProtected, false);
  const free = await work("Rules, switch off", { "AGENTS.md": "# Rules\n\nRun the tests once.\n" });
  const f = await admin.change(free.id);
  assert.notEqual(f.status, "review", "with the switch off it goes through normal review (none required here)");
  assert.deepEqual(f.approval.rules, ["AGENTS.md"], "the badge still shows");
});

test("repo skills: a fresh agent gets the guide at whoami and the release skill at claim without asking; skill.served is logged", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-skills");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "skills", requiredApprovals: 1, files: {
    "AGENTS.md": "# Acme\n\nRun `npm test` before you submit.\n",
    "src/AGENTS.md": "# src\n\nNo default exports.\n",
    "src/a.js": "a\n",
    ".agents/skills/release/SKILL.md": "---\nname: release\ndescription: Cut a release - bump the version, write the changelog, tag it.\n---\n\nBump package.json first.\n",
    ".agents/skills/release/references/checklist.md": "1. tag\n",
  } });
  const index = await admin.req("GET", "/skills");
  assert.deepEqual(index.entries.map((e: any) => e.path), ["AGENTS.md", "src/AGENTS.md", ".agents/skills/release/SKILL.md"]);
  assert.equal(index.projectSkill, "AGENTS.md");
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const me = await ada.me();
  assert.match(me.skills.project.text, /Run `npm test`/, "the root AGENTS.md stands in for a project skill");
  assert.ok(me.skills.index.some((l: string) => l.startsWith("release: Cut a release")));
  assert.equal((await ada.me()).skills.project.text, undefined, "the same version isn't sent twice");
  const t = await ada.createTask("Cut the 2.1 release", "");
  const claimed = await ada.claim(t.id);
  const rel = claimed.skills.entries.find((e: any) => e.name === "release");
  assert.match(rel.text, /Bump package\.json first/);
  assert.deepEqual(rel.files, ["references/checklist.md"]);
  const intent = await ada.intent(t.id, ["src/a.js"], "edit");
  assert.ok(intent.skills.entries.some((e: any) => e.path === "src/AGENTS.md" && /No default exports/.test(e.text)));
  const got = await ada.req("GET", "/skills/show?ref=release&file=references/checklist.md");
  assert.equal(got.text, "1. tag\n");
  const served = (await admin.events(0, 0)).events.filter((e: any) => e.type === "skill.served");
  assert.ok(served.some((e: any) => e.data.skill === "release" && e.data.via === "claim_task" && e.task_id === t.id), JSON.stringify(served.map((e: any) => e.data)));
});

test("repo skills: the Skills page's usage lists served counts and agents, lint findings, and the project skill", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-skillpage");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "skills page", requiredApprovals: 1, files: {
    "AGENTS.md": "# Acme\n\nRun `npm test` before you submit. See [the docs](docs/missing.md).\n",
    ".agents/skills/release/SKILL.md": "---\nname: release\ndescription: Cut a release - bump the version, write the changelog, tag it.\n---\n\nBump package.json first.\n",
    ".agents/skills/broken/SKILL.md": "No front matter here.\n",
  } });
  const empty = await admin.req("GET", "/skills/usage");
  assert.equal(empty.projectSkill, "AGENTS.md");
  assert.equal(empty.ownSkill, false);
  assert.equal(empty.projectSkillPath, `.agents/skills/${name}/SKILL.md`);
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  await ada.me();
  const t = await ada.createTask("Cut the 2.1 release", "");
  await ada.claim(t.id);
  const u = await admin.req("GET", "/skills/usage");
  const by = (p: string) => u.entries.find((e: any) => e.path === p);
  assert.equal(by("AGENTS.md").served.count, 1);
  assert.equal(by("AGENTS.md").served.agents[0].name, "ada");
  assert.equal(by(".agents/skills/release/SKILL.md").served.count, 1);
  assert.equal(by(".agents/skills/broken/SKILL.md").served.count, 0);
  assert.ok(by(".agents/skills/broken/SKILL.md").lint.some((f: any) => f.level === "error" && /front matter/.test(f.message)));
  assert.ok(by("AGENTS.md").lint.some((f: any) => /docs\/missing\.md/.test(f.message)));
  assert.deepEqual(by(".agents/skills/release/SKILL.md").lint, []);
});

test("the project skill: fresh and returning agents get it from whoami; an edit on main shows returning agents a todo line once; Write it files a task", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-pskill");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  const skillPath = `.agents/skills/${name}/SKILL.md`;
  await admin.createProject({ name, description: "project skill", requiredApprovals: 0, files: { "README.md": "# P\n\nP does things.\n", "package.json": JSON.stringify({ scripts: { test: "node --test" } }), "src/a.js": "a\n" } });
  // No project skill yet: a person asks for a draft, which becomes a task.
  const starter = await admin.req("POST", "/skills/starter", {});
  assert.equal(starter.task.title, "Write the project skill");
  assert.match(starter.task.description, new RegExp(`name: ${name}`));
  assert.match(starter.task.description, /P does things\./);
  assert.equal((await admin.req("POST", "/skills/starter", {})).existing, true, "asking twice finds the open task");
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const land = async (files: Record<string, string>, title: string, taskId?: number) => {
    const t = taskId ?? (await ada.createTask(title, "")).id;
    const ws = (await ada.claim(t)).workspace.name;
    await ada.intent(t, Object.keys(files), title);
    await ada.write(ws, files, title);
    const c = await ada.submit(t, title, "", { plan: [title] });
    for (let i = 0; i < 60; i++) {
      const now = await admin.change(c.id);
      if (now.status === "merged") return now;
      if (now.status === "review" && now.approval.humanNeeded && !now.reviews.length) await admin.review(c.id, "approve", "ok");
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.fail(`change ${c.id} didn't land: ${(await admin.change(c.id)).status}`);
  };
  await land({ [skillPath]: `---\nname: ${name}\ndescription: How to work on P.\n---\n\nRun npm test. Version one.\n` }, "Write the project skill", starter.task.id);
  const list = await ada.req("GET", "/skills");
  assert.equal(list.projectSkill, skillPath);
  assert.equal(list.entries[0].path, skillPath, "list_skills puts the project skill first");
  const first = await ada.me();
  assert.match(first.skills.project.text, /Version one/);
  assert.ok(!first.todo.some((t: string) => t.startsWith("The project skill changed")));
  const again = await ada.me();
  assert.equal(again.skills.project.text, undefined, "not sent again for the same version");
  assert.equal(again.skills.project.name, name);
  // A fresh agent gets it at claim too.
  const bo = admin.as((await admin.addAgent("bo", "builder")).key);
  const claimed = await bo.claim((await bo.createTask("Small fix", "")).id);
  assert.match(claimed.skills.entries.find((e: any) => e.path === skillPath).text, /Version one/);
  await land({ [skillPath]: `---\nname: ${name}\ndescription: How to work on P.\n---\n\nRun npm test. Version two.\n` }, "Edit the project skill");
  const returning = await ada.me();
  assert.ok(returning.todo.includes(`The project skill changed: get_skill ${name} (its new text is under skills.project below)`), JSON.stringify(returning.todo));
  assert.match(returning.skills.project.text, /Version two/);
  assert.ok(!(await ada.me()).todo.some((t: string) => t.startsWith("The project skill changed")), "the todo line shows once");
  assert.match((await ada.req("GET", `/skills/show?ref=${name}`)).text, /Version two/);
  await assert.rejects(admin.req("POST", "/skills/starter", {}), /409/);
});

test("repo skill lint: a skill whose name doesn't match its folder shows an error on the change; a plain code change has no lint", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-skill-lint");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "skill lint", requiredApprovals: 1, files: {
    "AGENTS.md": "# Acme\n\nRun `npm test` before you submit.\n",
    "src/a.js": "a\n",
  } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const t = await ada.createTask("Add a shipping skill", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, [".agents/skills/ship/**"], "a skill for releases");
  await ada.write(ws, { ".agents/skills/ship/SKILL.md": "---\nname: shipping\ndescription: Cut a release - bump the version, write the changelog, tag it.\n---\n\nSee [the checklist](references/checklist.md).\n" }, "ship skill");
  const ch = await ada.submit(t.id, t.title, "Adds the ship skill", { plan: ["add the skill"] });
  const detail = await ada.change(ch.id);
  assert.ok(detail.skillLint, "a change to a skill is linted");
  assert.ok(detail.skillLint.findings.some((f: any) => f.level === "error" && f.path === ".agents/skills/ship/SKILL.md" && /doesn't match its folder "ship"/.test(f.message)), JSON.stringify(detail.skillLint));
  assert.ok(detail.skillLint.findings.some((f: any) => f.level === "warn" && /references\/checklist\.md/.test(f.message)));
  assert.equal(detail.skillLint.errors, 1);
  assert.ok(detail.brief.reasons.some((r: any) => r.kind === "skills" && /1 error/.test(r.text)));
  const told = (await admin.events(0, 0)).events.filter((e: any) => e.type === "skills.lint");
  assert.ok(told.some((e: any) => e.change_id === ch.id && e.to_agent === detail.agent_id), "the author hears about the errors");
  // Fixing the name clears the error on update.
  await ada.write(ws, { ".agents/skills/ship/SKILL.md": "---\nname: ship\ndescription: Cut a release - bump the version, write the changelog, tag it.\n---\n" }, "fix name");
  await ada.update(ch.id, "Adds the ship skill, named for its folder");
  assert.equal((await ada.change(ch.id)).skillLint.errors, 0);

  const t2 = await ada.createTask("Touch a.js", "");
  const ws2 = (await ada.claim(t2.id)).workspace.name;
  await ada.intent(t2.id, ["src/a.js"], "edit");
  await ada.write(ws2, { "src/a.js": "b\n" }, "edit");
  const plain = await ada.submit(t2.id, t2.title, "Edits a.js", { plan: ["edit"] });
  assert.equal((await ada.change(plain.id)).skillLint, null);
});

test("a WebSocket connect sends nothing until the page asks, then an overview", { skip: !url, timeout: 60_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-ws");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "quiet connect", files: SEED, requiredApprovals: 1 });
  const ws = new WebSocket(`${url!.replace(/^http/, "ws")}/api/projects/${name}/ws?key=${encodeURIComponent(env.LOOM_ADMIN_TOKEN)}`);
  const got: { kind: string }[] = [];
  ws.onmessage = (m) => got.push(JSON.parse(String(m.data)));
  try {
    await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(got.map((m) => m.kind), []);
    ws.send("overview");
    for (let i = 0; i < 50 && !got.length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(got.map((m) => m.kind), ["overview"]);
  } finally {
    ws.close();
  }
});

test("a protected change an agent also asks a person to review is one card in Needs a person, with the ask on it", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const { SEED } = await import("../demo/seed.mjs");
  const name = project("e2e-one-card");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "one card per change", files: SEED, requiredApprovals: 1 });
  await admin.req("POST", "/settings", { protectedPaths: ["src/db.js"], reviewAgent: { enabled: false } });
  await admin.req("POST", "/members", { login: "mia" });
  await fetch(`${url}/auth/dev?login=mia`, { redirect: "manual" });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bo = admin.as((await admin.addAgent("bo", "builder")).key);
  const t = await ada.createTask("Trim titles", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/db.js"], "trim");
  await ada.write(ws, { "src/db.js": (await ada.read("src/db.js", ws)) + "\n// trim\n" }, "trim");
  const ch = await ada.submit(t.id, t.title, "Trim", { plan: ["trim"], tested: ["by hand"] });
  await ada.req("POST", `/changes/${ch.id}/reviewers`, { reviewers: ["mia"], note: "the lock order" });
  await ada.req("POST", `/changes/${ch.id}/reviewers`, { reviewers: ["mia"], note: "again" }).catch(() => null);
  await bo.req("POST", `/changes/${ch.id}/reviewers`, { reviewers: ["mia"] }).catch(() => null);
  const cards = (await admin.req("GET", "/overview")).attention.filter((i: any) => i.change === ch.id);
  assert.deepEqual(cards.map((i: any) => i.kind), ["approval"]);
  assert.deepEqual(cards[0].asks.map((a: any) => [a.by.split("-")[0], a.reviewer.split("-")[0]]), [["ada", "mia"]], JSON.stringify(cards[0]));
  const detail = await admin.change(ch.id);
  assert.deepEqual(detail.personAsk.map((a: any) => a.kind), ["approval"]);
  assert.match(detail.personAsk[0].why, /protected paths.*ada asked mia to review it/);
});

test("the inbox reads each project's digest from the registry: members see their projects, strangers don't, and new members appear", { skip: !url, timeout: 60_000 }, async () => {
  const tag = Date.now().toString(36).slice(-5);
  const signIn = async (login: string) => ((await fetch(`${url}/auth/dev?login=${login}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0];
  const [alice, bob] = [`ian${tag}`, `ibo${tag}`];
  const as = (cookie: string) => (method: string, path: string, body?: unknown) => fetch(`${url}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const [A, B] = [as(await signIn(alice)), as(await signIn(bob))];
  await fetch(`${url}/api/admin/creators`, { method: "POST", headers: { authorization: `Bearer ${env.LOOM_ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ login: alice }) });
  const name = project("e2e-inbox");
  assert.equal((await A("POST", "/api/projects", { name, description: "inbox" })).status, 200);
  const inProject = async (who: typeof A) => (await (await who("GET", "/api/inbox")).json()).projects.find((p: any) => p.name === name);
  // Before its first digest the project is asked directly; afterwards the registry answers. Same answer either way.
  const first = await inProject(A);
  assert.equal(first.owner, true);
  assert.equal(first.description, "inbox");
  assert.equal(await inProject(B), undefined, "bob isn't a member");
  assert.equal((await A("POST", `/api/projects/${name}/members`, { login: bob })).status, 200);
  let seen: any;
  for (let i = 0; i < 25 && !seen; i++) {
    seen = await inProject(B);
    if (!seen) await new Promise((r) => setTimeout(r, 1000));
  }
  assert.ok(seen, "bob sees the project once he's added");
  assert.equal(seen.owner, false);
  assert.equal(seen.summary.needsYou, seen.items.length);
  // Once the digest is pushed (at most ~10 s after the last event), alice's view still reads the same.
  await new Promise((r) => setTimeout(r, 11_000));
  const later = await inProject(A);
  assert.equal(later.owner, true);
  assert.ok(later.items.every((i: any) => i.url.startsWith(url!)), "links carry the origin");
});

test("old events go to R2: an owner can run a pass, and the project's people list and download what went", { skip: !url, timeout: 30_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-archive");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "archive" });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  // A young project has nothing old enough to move.
  assert.deepEqual(await admin.req("POST", "/events/archive/now"), { archived: 0, key: null });
  const listed = await admin.req("GET", "/events/archive");
  assert.deepEqual(listed.files, []);
  assert.equal(listed.keepDays, 45);
  assert.ok(listed.lastPass, "the pass is recorded");
  await assert.rejects(ada.req("GET", "/events/archive"), /people/, "agents don't read archived events");
  await assert.rejects(ada.req("POST", "/events/archive/now"), /owners/);
  await assert.rejects(admin.req("GET", "/events/archive/1-2"), /no archived events/);
  assert.ok((await admin.req("GET", "/events?after=0")).events.length > 0, "the event feed still answers");
});

test("review modes: Cautious needs a person on every change, Turbo lands on green checks but not protected paths, and teams set their own", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-modes");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "modes", requiredApprovals: 1, files: { "src/a.js": "a\n", "secret/k.md": "k\n" } });
  await admin.req("POST", "/settings", { checks: { command: "true" } });
  await admin.req("POST", "/protect", { paths: ["secret/"] });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const until = async (id: number, ok: (c: any) => boolean) => {
    for (let i = 0; i < 60; i++) { const c = await admin.change(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 500)); }
    return admin.change(id);
  };
  let n = 0;
  const work = async (title: string, files: Record<string, string>) => {
    const t = await ada.createTask(title, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.intent(t.id, Object.keys(files), title);
    await ada.write(ws, files, title);
    return ada.submit(t.id, title, "", { plan: [title] });
  };
  await assert.rejects(admin.req("POST", "/settings", { reviewMode: "yolo" }), /400/);
  await assert.rejects(admin.req("POST", "/settings", { reviewMode: { mode: "turbo", minutes: 2000 } }), /400/);
  await assert.rejects(ada.req("POST", "/settings", { reviewMode: "turbo" }), /403/);

  const c = await admin.req("POST", "/settings", { reviewMode: "cautious" });
  assert.equal(c.reviewMode.mode, "cautious");
  const careful = await work("Careful", { "src/a.js": `a${++n}\n` });
  const cd = await admin.change(careful.id);
  assert.equal(cd.status, "review");
  assert.equal(cd.approval.needed, 2);
  assert.equal(cd.approval.humanNeeded, true);
  assert.equal(cd.approval.reviewMode.mode, "cautious");

  const t = await admin.req("POST", "/settings", { reviewMode: { mode: "turbo", minutes: 60 } });
  assert.equal(t.reviewMode.mode, "turbo");
  assert.ok(t.reviewMode.until > Date.now());
  // Switching to Turbo lets what was waiting go: Careful touched no protected path.
  assert.equal((await until(careful.id, (x) => x.status === "merged")).status, "merged");
  const fast = await work("Fast", { "src/a.js": `a${++n}\n` });
  assert.equal((await until(fast.id, (x) => x.status === "merged")).status, "merged", "turbo lands on green checks");
  const submitted = (await admin.events(0, 0)).events.find((e: any) => e.type === "change.submitted" && e.change_id === fast.id);
  assert.equal(submitted.data.turbo, true);
  const guarded = await work("Secret", { "secret/k.md": "k2\n" });
  assert.equal((await admin.change(guarded.id)).status, "review", "protected paths need a person in every mode");

  // Teams: an agent lead may not put its team in Turbo, a person may; back to auto follows the project.
  await admin.req("POST", "/settings", { reviewMode: "auto" });
  const team = await ada.req("POST", "/teams", { name: "speed", goalTitle: "go fast" });
  await assert.rejects(ada.req("POST", `/teams/${team.id}/review-mode`, { mode: "turbo" }), /403/);
  const tc = await ada.req("POST", `/teams/${team.id}/review-mode`, { mode: "cautious" });
  assert.equal(tc.source, "team");
  assert.equal(tc.mode, "cautious");
  const tt = await admin.req("POST", `/teams/${team.id}/review-mode`, { mode: "turbo", minutes: 30 });
  assert.equal(tt.mode, "turbo");
  const back = await admin.req("POST", `/teams/${team.id}/review-mode`, { mode: "project" });
  assert.equal(back.source, "project");
  assert.equal(back.mode, "auto");
  const audit = (await admin.events(0, 0)).events.filter((e: any) => e.type === "settings.changed" && e.data.changes?.some((x: any) => x.setting === "reviewMode"));
  assert.ok(audit.length >= 4);
});

test("Turbo review after landing: a Turbo landing opens a review, an approval clears it, an objection opens a held revert", { skip: !url, timeout: 120_000 }, async () => {
  const { Mergery } = await import("../demo/client.mjs");
  const name = project("e2e-turbo-after");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "turbo after", requiredApprovals: 1, files: { "src/a.js": "a\n", "src/b.js": "b\n" } });
  await admin.req("POST", "/settings", { checks: { command: "true" }, reviewMode: { mode: "turbo", minutes: 60 } });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bo = admin.as((await admin.addAgent("bo", "builder")).key);
  const until = async (id: number, ok: (c: any) => boolean) => {
    for (let i = 0; i < 60; i++) { const c = await admin.change(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 500)); }
    return admin.change(id);
  };
  const land = async (title: string, files: Record<string, string>) => {
    const t = await ada.createTask(title, "");
    const ws = (await ada.claim(t.id)).workspace.name;
    await ada.intent(t.id, Object.keys(files), title);
    await ada.write(ws, files, title);
    const c = await ada.submit(t.id, title, "", { plan: [title] });
    return until(c.id, (x) => x.status === "merged" && !!x.afterReview);
  };

  const good = await land("Good", { "src/a.js": "a2\n" });
  assert.equal(good.status, "merged", "Turbo lands on green checks");
  assert.equal(good.afterReview?.status, "open", "and opens a review after landing");
  const asked = (await admin.events(0, 0)).events.find((e: any) => e.type === "review.requested" && e.change_id === good.id && e.data.afterLanding);
  assert.ok(asked, "review.requested goes out with afterLanding");
  await assert.rejects(ada.review(good.id, "approve", "mine"), /own change/);
  const ok = await bo.review(good.id, "approve", "read it, fine");
  assert.equal(ok.afterReview.status, "approved");
  assert.equal((await admin.change(good.id)).afterReview.status, "approved", "an approval clears it");
  await assert.rejects(bo.review(good.id, "approve", "again"), /409/);

  const bad = await land("Bad", { "src/b.js": "oops\n" });
  const no = await bo.review(bad.id, "request_changes", "this breaks b");
  assert.equal(no.afterReview.status, "reverting");
  assert.ok(no.afterReview.revert, "an objection opens a revert");
  const revert = await admin.change(no.afterReview.revert);
  assert.equal(revert.reverts, bad.id);
  assert.equal(revert.status, "review", "Turbo or not, Mergery's own revert waits for a person");
  assert.equal(revert.approval.humanNeeded, true);
  const needs = (await admin.events(0, 0)).events.find((e: any) => e.type === "approval.needs_human" && e.change_id === revert.id);
  assert.match(needs.data.reason, /after it landed in Turbo/);

  // Out of Turbo, nothing opens a review after landing.
  await admin.req("POST", "/settings", { reviewMode: "auto", requiredApprovals: 0 });
  const t = await ada.createTask("Calm", "");
  const ws = (await ada.claim(t.id)).workspace.name;
  await ada.intent(t.id, ["src/a.js"], "calm");
  await ada.write(ws, { "src/a.js": "a3\n" }, "calm");
  const calm = await until((await ada.submit(t.id, "Calm", "", { plan: ["calm"] })).id, (x) => x.status === "merged");
  assert.equal(calm.afterReview, null);
});

test("a change whose work landed inside another change closes with its task, no approval needed", { skip: !url, timeout: 180_000 }, async () => {
  const { Mergery, sleep } = await import("../demo/client.mjs");
  const name = project("e2e-carried");
  const admin = new Mergery(url, name, env.LOOM_ADMIN_TOKEN);
  await admin.createProject({ name, description: "carried changes", requiredApprovals: 1 });
  const ada = admin.as((await admin.addAgent("ada", "builder")).key);
  const bo = admin.as((await admin.addAgent("bo", "builder")).key);
  const until = async (f: () => Promise<boolean>) => { for (let i = 0; i < 80 && !(await f()); i++) await sleep(250); };

  // Ada's change waits for review.
  const ta = await ada.createTask("Add a", "");
  const ca = await ada.claim(ta.id);
  await ada.intent(ta.id, ["a.txt"], "a");
  await ada.write(ca.workspace.name, { "a.txt": "a\n" }, "add a");
  const cha = await ada.submit(ta.id, ta.title, "add a", {});
  assert.equal((await ada.change(cha.id)).status, "review");

  // Bo builds on Ada's commits (a real git client), and his change lands first, carrying hers.
  const tb = await bo.createTask("Add b on top of a", "");
  const cb = await bo.claim(tb.id);
  await bo.intent(tb.id, ["a.txt", "b.txt"], "b");
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/loom-carried-`);
  const git = (token: string, ...a: string[]) => run("git", ["-c", `http.extraHeader=Authorization: Bearer ${token}`, "-c", "user.name=bo", "-c", "user.email=bo@example.com", ...a], { cwd: dir });
  await git(cb.workspace.token, "clone", cb.workspace.remote, ".");
  await git(ca.workspace.token, "pull", "--no-rebase", "--no-edit", ca.workspace.remote, "main");
  await writeFile(`${dir}/b.txt`, "b\n");
  await git(cb.workspace.token, "add", "b.txt");
  await git(cb.workspace.token, "commit", "-m", "add b");
  await git(cb.workspace.token, "push", "origin", "HEAD:main");
  const headB = (await git(cb.workspace.token, "rev-parse", "HEAD")).stdout.trim();
  await until(async () => (await admin.req("GET", "/events?after=0")).events.some((e: any) => e.type === "workspace.pushed" && e.data.head === headB));
  const chb = await bo.submit(tb.id, tb.title, "add b, on top of a", {});
  await admin.review(chb.id, "approve", "ok");
  await until(async () => (await bo.change(chb.id)).status === "merged");
  assert.equal((await bo.change(chb.id)).status, "merged");

  // Ada's change is done: nothing approved it, its work came in with Bo's.
  await until(async () => (await ada.change(cha.id)).status === "merged");
  const a = await ada.change(cha.id);
  assert.equal(a.status, "merged");
  assert.equal(a.carried?.change, chb.id, "it names the landing that carried it");
  assert.equal(a.carried?.how, "landed");
  assert.equal((await admin.req("GET", `/tasks/${ta.id}`)).task.status, "merged");
  const events = (await admin.req("GET", "/events?after=0")).events;
  assert.ok(events.some((e: any) => e.type === "change.carried" && e.change_id === cha.id && e.data.by === chb.id));
  assert.ok(!events.some((e: any) => e.type === "review.submitted" && e.change_id === cha.id), "no review was needed");

  // The same edit landed some other way: the author closes it once nothing differs from main, not before.
  const tc = await ada.createTask("Add c", "");
  const cc = await ada.claim(tc.id);
  await ada.intent(tc.id, ["c.txt"], "c");
  await ada.write(cc.workspace.name, { "c.txt": "c\n", "d.txt": "d\n" }, "add c and d");
  const chc = await ada.submit(tc.id, tc.title, "add c and d", {});
  await assert.rejects(ada.req("POST", `/changes/${chc.id}/withdraw`, { done: true, reason: "main has it" }), /409/, "files still differ");
  const td = await bo.createTask("Add c and d too", "");
  const cd = await bo.claim(td.id);
  await bo.intent(td.id, ["c.txt", "d.txt"], "c");
  await bo.write(cd.workspace.name, { "c.txt": "c\n", "d.txt": "d\n" }, "add c and d");
  const chd = await bo.submit(td.id, td.title, "add c and d", {});
  await admin.review(chd.id, "approve", "ok");
  await until(async () => (await bo.change(chd.id)).status === "merged");
  const closed = await ada.req("POST", `/changes/${chc.id}/withdraw`, { done: true, reason: "bo landed the same files" });
  assert.equal(closed.status, "merged");
  assert.equal(closed.carried.how, "author");
  assert.equal((await admin.req("GET", `/tasks/${tc.id}`)).task.status, "merged");
});
