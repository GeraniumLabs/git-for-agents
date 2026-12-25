#!/usr/bin/env node
// A scripted run of many agents that need to talk: does every ask reach the
// agent it's for, clear once answered, and do the agents that agreed an order
// land without fighting? No LLM, so it is free and repeatable.
//
//   LOOM_URL=http://127.0.0.1:8787 LOOM_ADMIN_TOKEN=dev-admin node demo/talk.mjs [--agents 50] [--project name]
//
// The agents come in three kinds:
//   same:  pairs editing the same function in one file. They will conflict, so
//          the second to declare proposes an order (the other lands first) and
//          the other accepts.
//   apart: each edits its own function in one shared file: an overlap Mergery
//          forecasts, but git merges cleanly. Half of them consult a neighbour
//          about its function, and the neighbour answers.
//   solo:  their own new file; nothing to say.
// Then everyone submits and the queue lands it all. The report says how many
// asks reached their agent (in whoami's todo and on the x-loom-asks header of
// an unrelated call), how many cleared after the answer, how fast, and how
// the overlaps turned out.

import { Mergery, sleep } from "./client.mjs";
import { commStats } from "../scripts/comm-stats.mjs";

const BASE = process.env.LOOM_URL ?? "http://127.0.0.1:8787";
const ADMIN = process.env.LOOM_ADMIN_TOKEN ?? "dev-admin";
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const N = Math.max(6, Number(arg("agents", 50)));
const PROJECT = arg("project", `talk-${Date.now().toString(36).slice(-5)}`);
const DEADLINE = Date.now() + Number(arg("minutes", 15)) * 60_000;
const t0 = Date.now();
const log = (msg) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${msg}`);

// Who is what: a fifth solo, the rest split between same-function pairs and apart agents.
const solo = Math.max(1, Math.round(N / 5));
const pairs = Math.max(1, Math.floor((N - solo) / 4));
const apart = N - solo - pairs * 2;
const MODS = pairs;
const FUNCS = apart;

const filler = (i) => Array.from({ length: 4 }, (_, k) => `// f${i} note ${k}`).join("\n");
const SEED = {
  "README.md": "# talk\n\nScripted agents that need to talk.\n",
  "package.json": JSON.stringify({ name: "talk", version: "0.1.0", type: "module" }, null, 2) + "\n",
  "src/shared.js": Array.from({ length: FUNCS }, (_, i) => `${filler(i)}\nexport function f${i}(x) {\n  return x + ${i};\n}\n`).join("\n"),
  ...Object.fromEntries(Array.from({ length: MODS }, (_, k) => [`src/mod${k}.js`, `// Module ${k}\nexport function calc(x) {\n  return x * 1;\n}\n`])),
};

const agents = [];
for (let k = 0; k < pairs; k++) for (const side of ["a", "b"]) agents.push({ name: `same${k}${side}`, kind: "same", mod: k, side });
for (let i = 0; i < apart; i++) agents.push({ name: `apart${i}`, kind: "apart", fn: i });
for (let j = 0; j < solo; j++) agents.push({ name: `solo${j}`, kind: "solo", n: j });

function plan(a) {
  if (a.kind === "same") {
    const path = `src/mod${a.mod}.js`;
    const line = `  return x * ${a.side === "a" ? 2 : 3}; // ${a.name}`;
    return { title: `${a.name}: change calc in mod${a.mod}`, paths: [path], edit: { [path]: (s) => s.replace(/^ {2}return x \* \d+;.*$/m, line) } };
  }
  if (a.kind === "apart") {
    return { title: `${a.name}: double f${a.fn}`, paths: ["src/shared.js"], edit: { "src/shared.js": (s) => s.replace(`  return x + ${a.fn};\n`, `  return (x + ${a.fn}) * 2;\n`) } };
  }
  const path = `src/solo${a.n}.js`;
  return { title: `${a.name}: add solo${a.n}`, paths: [path], edit: { [path]: () => `export const solo${a.n} = ${a.n};\n` } };
}

/** GET /me with the raw response, so the x-loom-asks header can be read. */
async function meWithHeader(a) {
  const res = await fetch(`${BASE}/api/projects/${PROJECT}/me`, { headers: { authorization: `Bearer ${a.key}` } });
  const body = await res.json();
  const h = res.headers.get("x-loom-asks");
  return { body, header: h ? JSON.parse(decodeURIComponent(h)) : [] };
}

/** Any call carries the header: an unrelated read stands in for "the agent's next call". */
async function headerOnAnyCall(a) {
  const res = await fetch(`${BASE}/api/projects/${PROJECT}/files`, { headers: { authorization: `Bearer ${a.key}` } });
  await res.arrayBuffer();
  const h = res.headers.get("x-loom-asks");
  return h ? JSON.parse(decodeURIComponent(h)) : [];
}

async function main() {
  log(`project ${PROJECT}: ${N} agents (${pairs} same-function pairs, ${apart} apart, ${solo} solo)`);
  const admin = new Mergery(BASE, PROJECT, ADMIN);
  await admin.createProject({ name: PROJECT, description: "Scripted agents that need to talk", files: SEED, requiredApprovals: 0 });
  for (const a of agents) { a.key = (await admin.addAgent(a.name)).key; a.me = admin.as(a.key); }
  const byName = Object.fromEntries(agents.map((a) => [a.name, a]));

  // 1. Claim and declare, everyone at once.
  await Promise.all(agents.map(async (a) => {
    a.plan = plan(a);
    a.task = (await a.me.createTask(a.plan.title, "")).id;
    a.claim = await a.me.claim(a.task);
    a.id = a.claim.task.assignee;
    a.intent = await a.me.intent(a.task, a.plan.paths, a.plan.title);
  }));
  const withOverlaps = agents.filter((a) => a.intent.overlaps.length);
  const missingNext = agents.flatMap((a) => a.intent.overlaps.filter((o) => !o.next));
  log(`declared: ${withOverlaps.length} agents saw overlaps (${agents.reduce((n, a) => n + a.intent.overlaps.length, 0)} in all), ${missingNext.length} without a next step`);

  // 2. Talk. The later of each same-function pair proposes the other lands first; half the apart agents consult a neighbour.
  const asks = [];
  for (let k = 0; k < pairs; k++) {
    const [x, y] = [byName[`same${k}a`], byName[`same${k}b`]];
    const [later, earlier] = later_of(x, y);
    const p = await later.me.req("POST", "/proposals", { taskId: later.task, theirTaskId: earlier.task, kind: "order", first: "you", body: `We both change calc in mod${k}; you land first and I'll rebase.` });
    asks.push({ kind: "proposal", thread: p.id, from: later, to: earlier, at: Date.now() });
  }
  for (let i = 0; i + 1 < apart; i += 2) {
    const [from, to] = [byName[`apart${i}`], byName[`apart${i + 1}`]];
    const c = await from.me.req("POST", "/consults", { agent: to.id, question: `Why does f${to.fn} add ${to.fn}? I'm changing f${from.fn} next to it.`, path: "src/shared.js", taskId: from.task });
    asks.push({ kind: "consult", thread: c.thread.id, from, to, at: Date.now() });
  }
  log(`sent ${asks.length} asks (${pairs} proposals, ${asks.length - pairs} consults)`);

  // 3. Did each reach its agent? In whoami's todo and asks, and on the header of an unrelated call.
  for (const q of asks) {
    const me = await meWithHeader(q.to);
    q.inTodo = me.body.todo.some((t) => t.includes(`thread #${q.thread}`));
    q.inAsks = (me.body.asks ?? []).some((x) => x.thread === q.thread);
    q.onHeader = (await headerOnAnyCall(q.to)).some((x) => x.thread === q.thread);
    q.seenAt = Date.now();
  }
  const noise = [];
  for (const a of agents) if (!asks.some((q) => q.to === a)) { const me = await meWithHeader(a); if ((me.body.asks ?? []).length || me.header.length) noise.push(a.name); }

  // 4. Answer, then check each ask cleared and the asker heard back.
  for (const q of asks) {
    if (q.kind === "proposal") await q.to.me.req("POST", `/proposals/${q.thread}/accept`, { body: "Agreed, I'll go first." });
    else await q.to.me.req("POST", `/threads/${q.thread}/posts`, { body: `f${q.to.fn} is the base offset for slot ${q.to.fn}; doubling yours won't touch it.` });
    q.answeredAt = Date.now();
  }
  for (const q of asks) {
    const me = await meWithHeader(q.to);
    q.cleared = !me.body.todo.some((t) => t.includes(`thread #${q.thread}`)) && !me.header.some((x) => x.thread === q.thread);
    q.heard = (await allEvents(q.from.me)).some((e) => e.to_agent === q.from.id && e.data?.thread === q.thread && ["thread.reply.notify", "proposal.accepted"].includes(e.type));
  }

  // 5. Work and land: write, submit, and on a conflict re-apply the edit on top of main.
  await Promise.all(agents.map(async (a) => {
    const ws = a.claim.workspace.name;
    const files = {};
    for (const [path, f] of Object.entries(a.plan.edit)) files[path] = f(await a.me.read(path, ws).catch(() => ""));
    await a.me.write(ws, files, a.plan.title);
    a.change = (await a.me.submit(a.task, a.plan.title, a.plan.title, { plan: [a.plan.title] })).id;
  }));
  log(`submitted ${agents.length} changes; landing`);
  const syncErrors = [];
  await Promise.all(agents.map(async (a) => {
    a.conflicts = 0;
    while (Date.now() < DEADLINE) {
      const c = await a.me.change(a.change);
      if (c.status === "merged") { a.mergedAt = Date.now(); return; }
      if (c.status === "conflict") {
        if (!a.inConflict) a.conflicts++;
        a.inConflict = true;
        let r;
        // 409: the queue holds it; 5xx: the workspace moved under the sync (counted, then retried).
        try { r = await a.me.sync(a.task); } catch (e) { if (e.status === 409 || e.status >= 500) { if (e.status >= 500) syncErrors.push(`${a.name}: ${e.message}`); await sleep(1000); continue; } throw e; }
        if (r.status === "conflict") {
          const resolved = {};
          for (const x of r.conflicts) resolved[x.path] = a.plan.edit[x.path](await a.me.read(x.path));
          try { await a.me.sync(a.task, resolved); } catch (e) { if (e.status >= 500) syncErrors.push(`${a.name}: ${e.message}`); else if (e.status !== 409) throw e; }
        }
      }
      else a.inConflict = false;
      await sleep(1500);
    }
  }));

  // 6. Report.
  const state = await admin.state();
  const all = await allEvents(admin);
  const stats = commStats(all, 0);
  const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "n/a");
  const lat = asks.map((q) => q.seenAt - q.at).sort((x, y) => x - y);
  const merged = agents.filter((a) => a.mergedAt);
  const conflictsBy = (kind) => agents.filter((a) => a.kind === kind).reduce((n, a) => n + a.conflicts, 0);
  const report = {
    project: PROJECT, agents: N, seconds: Math.round((Date.now() - t0) / 1000),
    overlaps: { agentsSeeing: withOverlaps.length, withoutNext: missingNext.length, forecastEvents: stats.forecasts.sent },
    asks: {
      sent: asks.length,
      inTodo: asks.filter((q) => q.inTodo).length, inWhoamiAsks: asks.filter((q) => q.inAsks).length, onHeaderOfOtherCall: asks.filter((q) => q.onHeader).length,
      clearedAfterAnswer: asks.filter((q) => q.cleared).length, askerHeardBack: asks.filter((q) => q.heard).length,
      agentsShownAsksNotMeantForThem: noise,
      deliveryCheckMs: { median: lat[Math.floor(lat.length / 2)], max: lat.at(-1) },
    },
    landing: { merged: merged.length, of: N, conflicts: { same: conflictsBy("same"), apart: conflictsBy("apart"), solo: conflictsBy("solo") }, mainVersion: state.project?.mainVersion, syncErrors: syncErrors.length, firstSyncError: syncErrors[0] ?? null, stuck: agents.filter((a) => !a.mergedAt).map((a) => a.name) },
    stats,
  };
  console.log(JSON.stringify(report, null, 2));
  const ok = report.asks.inTodo === asks.length && report.asks.onHeaderOfOtherCall === asks.length && report.asks.clearedAfterAnswer === asks.length && report.asks.askerHeardBack === asks.length && !noise.length && !missingNext.length;
  log(ok ? `every ask reached its agent, cleared once answered, and the asker heard back; ${merged.length}/${N} landed` : "FAILED: see the report above");
  process.exit(ok ? 0 : 1);
}

/** Every event so far, paged (the endpoint answers 200 at a time). */
async function allEvents(client) {
  const out = [];
  for (let after = 0; ;) {
    const page = await client.req("GET", `/events?after=${after}&wait=0`);
    out.push(...page.events);
    if (!page.events.length || page.cursor === after) return out;
    after = page.cursor;
  }
}

/** The later declarer of a pair, and the other. */
function later_of(x, y) {
  return x.intent.overlaps.length ? [x, y] : [y, x];
}

main().catch((e) => { console.error(e); process.exit(1); });
