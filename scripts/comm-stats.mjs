#!/usr/bin/env node
// How agents on a project talk to each other, from its event log: overlap
// forecasts and how many turned into conflicts, asks between agents (consults,
// proposals, disputes, messages), how many were answered and how fast.
// Run it before and after a change to how agents are told to coordinate.
//
//   MERGERY_KEY=... node scripts/comm-stats.mjs <project> [--days 7] [--json]
//
// MERGERY_URL picks the server (default https://mergery.dev). Events older than
// 45 days are archived to R2 and not counted here.

const args = process.argv.slice(2);
const project = args.find((a) => !a.startsWith("--")) ?? process.env.MERGERY_PROJECT;
const days = Number(args[args.indexOf("--days") + 1]) || (args.includes("--days") ? 7 : 30);
const asJson = args.includes("--json");
const base = (process.env.MERGERY_URL ?? process.env.LOOM_URL ?? "https://mergery.dev").replace(/\/$/, "");
const key = process.env.MERGERY_KEY ?? process.env.LOOM_KEY;

async function allEvents() {
  const out = [];
  let after = 0;
  for (;;) {
    const res = await fetch(`${base}/api/projects/${project}/events?after=${after}`, { headers: { authorization: `Bearer ${key}`, "user-agent": "mergery-comm-stats" } });
    if (!res.ok) throw new Error(`events: HTTP ${res.status} ${await res.text()}`);
    const { events, cursor } = await res.json();
    out.push(...events);
    if (!events.length || cursor === after) break;
    after = cursor;
  }
  return out;
}

const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const mins = (ms) => (ms == null ? "n/a" : `${(ms / 60000).toFixed(1)} min`);

export function commStats(events, since) {
  const inWindow = events.filter((e) => e.ts >= since);
  const changeTask = new Map();
  for (const e of events) if (e.change_id && e.task_id && !changeTask.has(e.change_id)) changeTask.set(e.change_id, e.task_id);
  const pairKey = (a, b) => [a, b].sort((x, y) => x - y).join("-");
  // Conflicts between tasks, from what each conflict says caused it.
  const conflictPairs = new Set();
  for (const e of events) {
    if (e.type !== "change.conflict") continue;
    for (const c of e.data?.conflicts ?? []) for (const s of c.causedBy ?? []) {
      const m = /^#(\d+)/.exec(s);
      const other = m && changeTask.get(Number(m[1]));
      if (other && e.task_id) conflictPairs.add(pairKey(e.task_id, other));
    }
  }
  const forecasts = inWindow.filter((e) => e.type === "collision.forecast");
  const forecastPairs = new Set(forecasts.map((e) => pairKey(e.data?.mine?.task, e.data?.theirs?.task)));
  const forecastConflicts = [...forecastPairs].filter((p) => conflictPairs.has(p)).length;
  const actorsInWindow = new Set(inWindow.map((e) => e.actor).filter(Boolean));

  // Asks and their answers: an answer is the asked agent's first reply in the thread (or its answer to the proposal / its position).
  const answers = new Map();
  for (const e of events) {
    const t = e.data?.thread;
    if (t == null) continue;
    const k = `${t}:${e.actor}`;
    if ((e.type === "thread.reply" || e.type === "proposal.accepted" || e.type === "proposal.rejected" || e.type === "dispute.position") && !answers.has(k)) answers.set(k, e.ts);
  }
  const askTypes = { "consult.requested": "consults", "proposal.made": "proposals", "dispute.opened": "disputes" };
  const asks = {};
  for (const [type, name] of Object.entries(askTypes)) {
    const sent = inWindow.filter((e) => e.type === type);
    const lat = [];
    let answered = 0;
    for (const e of sent) {
      const at = answers.get(`${e.data?.thread}:${e.to_agent ?? e.data?.with}`);
      if (at != null) { answered++; lat.push(at - e.ts); }
    }
    asks[name] = { sent: sent.length, answered, unanswered: sent.length - answered, medianAnswer: median(lat) };
  }
  const messages = inWindow.filter((e) => e.type === "message");
  // A message counts as answered if the recipient messaged the sender back within a day. Ids are names plus a short suffix.
  const who = (id) => String(id ?? "").replace(/-[0-9a-f]{4}$/, "");
  const back = messages.filter((m) => m.to_agent && messages.some((r) => who(r.actor) === who(m.to_agent) && who(r.to_agent) === who(m.actor) && r.ts > m.ts && r.ts - m.ts < 86_400_000)).length;
  const recalled = inWindow.filter((e) => e.type === "memory.recalled");
  const hints = recalled.reduce((n, e) => n + (e.data?.consult?.length ?? 0), 0);
  return {
    window: { since: new Date(since).toISOString(), events: inWindow.length, activeActors: actorsInWindow.size },
    forecasts: { sent: forecasts.length, taskPairs: forecastPairs.size, pairsThatConflicted: forecastConflicts, precision: forecastPairs.size ? +(forecastConflicts / forecastPairs.size).toFixed(3) : null },
    conflicts: inWindow.filter((e) => e.type === "change.conflict").length,
    consultHints: hints,
    asks,
    messages: { sent: messages.length, repliedWithinADay: back, fromAgents: new Set(messages.map((m) => m.actor)).size },
    threadReplies: inWindow.filter((e) => e.type === "thread.reply").length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!project || !key) {
    console.error("usage: MERGERY_KEY=... node scripts/comm-stats.mjs <project> [--days N] [--json]");
    process.exit(2);
  }
  const since = Date.now() - days * 86_400_000;
  const s = commStats(await allEvents(), since);
  if (asJson) { console.log(JSON.stringify(s, null, 2)); process.exit(0); }
  console.log(`Agent communication on ${project}, last ${days} days (${s.window.events} events, ${s.window.activeActors} actors)`);
  console.log(`  Overlap forecasts: ${s.forecasts.sent} on ${s.forecasts.taskPairs} task pairs; ${s.forecasts.pairsThatConflicted} pairs later conflicted (precision ${s.forecasts.precision ?? "n/a"})`);
  console.log(`  Conflicts: ${s.conflicts}`);
  console.log(`  Consult hints offered: ${s.consultHints}`);
  for (const [name, a] of Object.entries(s.asks)) console.log(`  ${name}: ${a.sent} sent, ${a.answered} answered (median ${mins(a.medianAnswer)}), ${a.unanswered} unanswered`);
  console.log(`  Messages: ${s.messages.sent} from ${s.messages.fromAgents} agents, ${s.messages.repliedWithinADay} answered within a day`);
  console.log(`  Thread replies: ${s.threadReplies}`);
}
