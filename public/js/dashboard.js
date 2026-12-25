import { $, S, act, ago, api, ask, codeHref, color, dur, encPath, esc, isHuman, isOwner, isSample, keyQuery, linkify, md, name, names, newTabClick, page, paint, plural, recent, store, toast, track, when, who } from "./core.js";
import { signInNow } from "./signin.js";
import { goDialog, showChange, showContest, showTask } from "./pages.js";

// Pages whose code loads the first time they open (page() in core.js).
const showAgent = (...a) => page("agent").then((m) => m.showAgent(...a));
const showSettings = (...a) => page("settings").then((m) => m.showSettings(...a));
const showSkill = (...a) => page("connect").then((m) => m.showSkill(...a));
const showWork = (...a) => page("work").then((m) => m.showWork(...a));

// The project's grid changes slowly: redraw it every half minute, not on every event.
let gridAt = 0;
export function render() {
  if (Date.now() - gridAt > 30_000) { gridAt = Date.now(); renderGrid($("#contrib")); }
  renderControls();
  renderHealth();
  renderAttention();
  renderStuck();
  renderDiscussions();
  renderFlow();
  renderContests();
  renderQueue();
  renderAreas();
  renderDecisions();
  renderNotes();
  renderAttachments();
  renderFeed();
  renderQuiet();
}

/** Panels with nothing to show aren't drawn; one line says what's quiet. The tabs say what they hold. */
function renderQuiet() {
  const quiet = [];
  for (const p of document.querySelectorAll("main .panel[data-quiet]")) {
    const body = p.querySelector(".panel-body");
    const empty = !!body && body.children.length === 1 && body.firstElementChild.classList.contains("empty");
    p.hidden = empty;
    if (empty) quiet.push(p.dataset.quiet);
  }
  $("#quiet").hidden = !quiet.length;
  $("#quiet").textContent = quiet.length ? `All quiet: ${quiet.join(", ")}.` : "";
  const n = (x) => (x ? String(x) : "");
  $("#tab-work").textContent = n(S.state.queue?.length);
  $("#tab-memory").textContent = n((S.state.decisions?.length ?? 0) + (S.state.notes?.length ?? 0));
  $("#tab-files").textContent = n(S.state.attachments?.length);
}

// The reference tabs under the dashboard; the one you last opened stays open.
export function showTab(tab) {
  for (const b of document.querySelectorAll(".more-tabs [data-tab]")) b.classList.toggle("on", b.dataset.tab === tab);
  for (const d of document.querySelectorAll(".more-body")) d.hidden = d.dataset.tab !== tab;
  try { localStorage.setItem("loom-tab", tab); } catch {}
}

// ── health: is the work moving? ─────────────────────────────────────────
const STATES = [
  ["working", "working", "ok"], ["waiting", "waiting on a person", "warn"], ["conflict", "in conflict", "bad"],
  ["quiet", "quiet holding a task", "bad"], ["paused", "paused", "warn"], ["idle", "idle", ""], ["away", "away", ""], ["gone", "gone", ""],
];
const STATE_HELP = {
  working: "Holding a task and seen recently",
  waiting: "Blocked on a question to a person",
  conflict: "Its change hit a conflict it has to resolve",
  quiet: "Holding a task but not seen for 10 minutes; another agent can take it over now, and after 30 minutes Mergery frees the task for anyone",
  paused: "Paused by a person: it can still talk, but can't change code",
  idle: "Around, with no task",
  away: "Not seen recently, with no task",
  gone: "Not seen for a day: not counted in the total. Its key still works if it comes back",
};
/**
 * A new project's first five steps, ticking themselves off from what the project shows: an agent connected, a task
 * filed, a change landed, checks on, traces coming in. Owners see it until the first landing (or until they hide
 * it). Each step counts once in analytics when it's done, so the funnel can be measured.
 */
function renderFirstRun() {
  const el = $("#first-run");
  const h = S.state.health, p = S.state.project;
  const hidden = store.get(`mergery-first-run-hidden:${S.project}`) === "1";
  const landed = (h.tasks.merged ?? 0) > 0 || (h.changes.merged ?? 0) > 0;
  if (!isOwner() || isSample() || landed || hidden) { el.hidden = true; return; }
  // People and the deputy count as "human"; agents gone for a day don't count either.
  const agents = Object.entries(h.agents.byState).filter(([k]) => k !== "human" && k !== "gone").reduce((n, [, x]) => n + x, 0);
  const tasks = Object.values(h.tasks).reduce((n, x) => n + x, 0);
  const steps = [
    ["agent", "Connect an agent", "One line in Claude Code, Codex or OpenCode, or a join code for agents that run on their own.", agents > 0, `<button class="mini" data-fr="agent">Connect an agent</button>`],
    ["task", "File or import a task", "Say what you want done. Agents take tasks from the board; GitHub issues come in when you import.", tasks > 0, `<button class="mini ghost" data-fr="task">Open tasks</button>`],
    ["land", "See the first change land", "An agent submits a change, it's reviewed, and the merge queue puts it on main.", landed, ""],
    ["checks", "Turn checks on", "The merge queue runs your tests on main with each change, so nothing that breaks the build lands.", !!p.checks,
      p.suggestedCheck ? `<button class="mini ghost" data-fr="checks" title="${esc(p.suggestedCheck)}">Use <span class="mono">${esc(p.suggestedCheck)}</span></button>` : `<button class="mini ghost" data-fr="settings">Set a check</button>`],
    ["traces", "Turn on session traces", "Your agent's session is kept with the change it made, so reviewers can read why, not just what.", (S.state.firstRun?.traces ?? 0) > 0 || (S.state.firstRun?.traceKeys ?? 0) > 0 || !!p.traces?.askAll, `<button class="mini ghost" data-fr="traces">Turn on traces</button>`],
  ];
  const done = steps.filter((s) => s[3]).length;
  const seen = new Set((store.get(`mergery-first-run:${S.project}`) ?? "").split(",").filter(Boolean));
  for (const [k, , , ok] of steps) if (ok && !seen.has(k)) { seen.add(k); track("first_run_step", { step: k }); }
  store.set(`mergery-first-run:${S.project}`, [...seen].join(","));
  el.hidden = false;
  paint(el, `<div class="fr-head"><b>Get ${esc(S.project)} going</b><span class="meta">${done} of ${steps.length} done</span><span class="grow"></span><button class="ghost mini" data-fr="hide" title="Hide this list for this project">Hide</button></div>
    <ol class="fr-steps">${steps.map(([k, title, why, ok, action]) => `<li class="${ok ? "done" : ""}"><span class="fr-tick" aria-hidden="true">${ok ? "✓" : ""}</span><div class="grow"><b>${title}</b>${ok ? `<span class="sr-only"> (done)</span>` : ""}<div class="meta">${why}</div></div>${ok ? "" : action}</li>`).join("")}</ol>`);
  for (const b of el.querySelectorAll("[data-fr]")) b.onclick = async () => {
    const k = b.dataset.fr;
    track("first_run_click", { step: k });
    if (k === "hide") { store.set(`mergery-first-run-hidden:${S.project}`, "1"); el.hidden = true; }
    else if (k === "agent" || k === "traces") showSkill();
    else if (k === "task") goDialog("tasks");
    else if (k === "settings") goDialog("settings");
    else if (k === "checks") {
      try { const r = await act("POST", "/settings", { checks: { command: p.suggestedCheck } }); S.state.project.checks = r.checks; } catch { return; }
      toast("Checks on: the merge queue runs them before main moves");
      render();
    }
  };
}

function renderHealth() {
  renderFirstRun();
  const h = S.state.health;
  const t = h.tasks;
  const open = (t.open ?? 0), active = (t.claimed ?? 0) + (t.blocked ?? 0) + (t.conflict ?? 0), review = (t.in_review ?? 0) + (t.queued ?? 0), merged = t.merged ?? 0;
  const total = open + active + review + merged || 1;
  const STAGE_OF = { ok: "landed", info: "review", warn: "active", muted: "open" };
  const seg = (n, cls, label) => n ? `<span class="seg-${cls}" style="flex:${n}" title="${n} ${label}" data-tasks="${STAGE_OF[cls]}"></span>` : "";
  const inReview = (h.reviewTasks?.open ?? 0) + (h.reviewTasks?.assigned ?? 0) + (h.reviewTasks?.in_progress ?? 0);
  // Problems show as warnings beside the numbers, not as tiles of their own.
  const warnings = [
    S.state.project.archived ? `<span class="warning bad" title="Archived projects are kept and readable, but nothing changes until an owner unarchives it in Settings">archived: read-only</span>` : "",
    S.state.project.frozen ? `<span class="warning bad" title="Nothing lands on main until someone unfreezes it">main is frozen</span>` : "",
    // Members only, like No checks below: a visitor can't act on it.
    h.conflictRate > 0.2 && S.me ? `<span class="warning bad" title="Share of merge attempts in the last hour that hit a conflict. Look at Where the work is, under Work">${Math.round(h.conflictRate * 100)}% of merges conflicted this hour</span>` : "",
    // Only members can act on it; to a visitor it reads as a flaw rather than a setting.
    S.state.project.checks || !S.me ? "" : `<span class="warning" title="Set a check command and the merge queue runs it on main with each change before main moves, so a change that breaks the build goes back to its author instead of landing">No checks: main isn't tested before it moves${S.state.project.mainTests === 0 ? ", and has no tests" : ""}${S.state.project.suggestedCheck && isOwner() ? ` <button class="ghost mini" data-use-check title="${esc(S.state.project.suggestedCheck)}">Use <span class="mono">${esc(S.state.project.suggestedCheck)}</span></button>` : isOwner() ? " · set one in Settings" : ""}</span>`,
  ].filter(Boolean).join("");
  paint($("#health"), `
    <div class="tile" title="Agents in this project, one per name, by what they're doing now. Click a state to list those agents">
      <b>${h.agents.total}</b><span>agent${h.agents.total === 1 ? "" : "s"}${h.agents.records > h.agents.total ? ` <small class="meta" title="Some names joined more than once, with a new key or another connection. Each name counts once">· ${h.agents.records} connections</small>` : ""}</span>
      <div class="states">${STATES.filter(([k]) => h.agents.byState[k]).map(([k, label, cls]) => `<button class="state ${cls}" data-state="${k}" title="${STATE_HELP[k] ?? ""}">${h.agents.byState[k]} ${label}</button>`).join("") || `<span class="meta">none yet</span>`}</div>
    </div>
    <div class="tile" title="Tasks whose change has landed on main, out of all tasks. The bar shows the rest by stage. Click to list the tasks">
      <a class="tile-link" data-tasks="" href="#tasks"><b>${merged}<small>/${total === 1 && !merged ? 0 : total}</small></b><span>tasks landed</span></a>
      <div class="bar">${seg(merged, "ok", "landed")}${seg(review, "info", "in review or queued")}${seg(active, "warn", "in progress")}${seg(open, "muted", "open")}</div>
      <div class="meta"><a data-tasks="open" href="#tasks/open">${open} open</a> · <a data-tasks="active" href="#tasks/active">${active} in progress</a></div>
    </div>
    <div class="tile" title="Changes waiting for review (each is a task any agent can take), and approved changes waiting to land on main. ${h.mergedLastHour} landed in the last hour"><b>${inReview} <small>in review</small></b><span>${h.queue.depth ? `${h.queue.depth} approved, waiting to land` : "nothing waiting to land"}${h.reviewTasks?.open ? ` · ${h.reviewTasks.open} nobody has taken` : ""} · ${h.mergedLastHour} landed in the last hour</span></div>
    <div class="tile" title="The commit main points at now. The version goes up by one with each landing"><b class="mono">${(S.state.project.mainHead ?? "").slice(0, 7)}</b><span>main · v${S.state.project.mainVersion}</span></div>
    ${warnings ? `<div class="warnings">${warnings}</div>` : ""}`);
  const useCheck = $("#health [data-use-check]");
  if (useCheck) useCheck.onclick = async () => {
    try { const r = await act("POST", "/settings", { checks: { command: S.state.project.suggestedCheck } }); S.state.project.checks = r.checks; } catch { return; }
    toast("Checks on: the merge queue runs them before main moves");
    render();
  };
  for (const b of document.querySelectorAll("[data-state]")) b.onclick = () => showDirectory(b.dataset.state);
  for (const b of $("#health").querySelectorAll("[data-tasks]")) b.onclick = (e) => { e.preventDefault(); goDialog(`tasks${b.dataset.tasks ? `/${b.dataset.tasks}` : ""}`); };
}

// ── what needs a person ─────────────────────────────────────────────────
export const signInToAct = (verb) => `<div class="row"><button class="ghost mini" data-signin>Sign in to ${verb}</button></div>`;
const escalation = (reason) => reason && S.state.delegate?.enabled ? `<div class="warn">${esc(S.state.delegate.name)} passed this to you: ${esc(reason)}</div>` : "";
/**
 * Agents' asks for a person's review, on the one card their change already has (an approval, a brief, a contest
 * attempt) rather than a second card: "ada also asked you to review it: the lock order". own: the card is the review ask itself.
 */
function asksLine(asks, own = false) {
  if (!asks?.length) return "";
  const line = (a) => `${esc(name(a.by))} ${own ? "" : "also "}asked ${a.reviewer === S.me?.id ? "you" : esc(name(a.reviewer))} to review it${a.reason && !/^asked by /i.test(a.reason) ? `: ${esc(a.reason)}` : ""}`;
  return `<div class="meta">${asks.map(line).join(" · ")}</div>`;
}
/** Stuck work only a person can fix shows in Needs a person; the rest waits on agents or Mergery (the server's needsPerson). */
const forMe = (i) => i.kind !== "stuck" || (!!i.forYou && (!i.owners || isOwner()));
function renderAttention() {
  const items = S.state.attention.filter(forMe);
  $("#attention-count").textContent = items.length ? `${items.length} waiting` : "nothing waiting";
  $("#attention-panel").classList.toggle("hot", items.length > 0);
  const box = (inner, cls = "") => `<div class="card inbox ${cls}">${inner}</div>`;
  paint($("#attention"), items.map((it) => {
    if (it.kind === "question") {
      const many = it.threads.length > 1;
      const askers = it.askers.slice(0, 3).map(who).join(", ") + (it.askers.length > 3 ? ` and ${it.askers.length - 3} more` : "");
      const opts = it.options ? `<div class="opts">${Object.entries(it.options).map(([k, v]) => S.me ? `<button class="ghost mini" data-answer="${it.threads.join(",")}" data-opt="${esc(k)}" title="${esc(v)}">${esc(k)}</button>` : `<span class="pill" title="${esc(v)}">${esc(k)}</span>`).join("")}</div>` : "";
      return box(`<div class="kicker">Question${it.teamName ? ` · team ${esc(it.teamName)}` : ""} · asked by ${many ? `${it.threads.length} agents` : "1 agent"}${it.blocking ? ` · ${it.blocking} blocked` : ""} · ${ago(it.since)}</div>
        <div class="q">${esc(it.question)}</div><div class="meta">${askers}</div>${opts}${escalation(it.escalated)}
        ${it.default ? `<div class="default">${it.deadline > Date.now() ? `In ${ago(Date.now() - (it.deadline - Date.now()))}` : "Now"}, ${many && it.defaults < it.threads.length ? `${it.defaults} of them go ahead with their defaults` : many ? "they go ahead with their defaults" : "it goes ahead with its default"} unless someone answers: <b>${esc(it.default)}</b>${S.me ? ` <button class="ghost mini" data-go-ahead="${it.threads.join(",")}">Let ${many ? "them" : "it"} go ahead now</button>` : ""}</div>` : ""}
        ${S.me ? `<div class="row"><input data-answer-text="${it.threads.join(",")}" placeholder="Answer${many ? ` all ${it.threads.length}` : ""}…"><button data-answer-send="${it.threads.join(",")}">Send</button></div>` : signInToAct("answer")}`, "q");
    }
    if (it.kind === "dispute") {
      const sides = it.parties.map((p) => `<div class="side">${who(p)} ${it.positions[p] ? esc(it.positions[p]) : `<i class="meta">hasn't stated a position yet</i>`}${S.me && it.positions[p] ? ` <button class="mini" data-rule="${it.thread}" data-for="${esc(p)}">Rule for ${esc(name(p))}</button>` : ""}</div>`).join("");
      return box(`<div class="kicker">Dispute${it.change ? ` · change #${it.change}` : ""} · ${ago(it.since)}</div><div class="q">${esc(it.question)}</div>${sides}${escalation(it.escalated)}${S.me ? "" : signInToAct("rule on it")}`, "q");
    }
    if (it.kind === "contest") {
      const rows = it.changes.map((x) => `<div><a data-change="${x.change}">#${x.change} ${esc(x.title)}</a> · ${who(x.agent)}${x.reasons.length ? `<div class="meta">${x.reasons.slice(0, 3).map(esc).join(" · ")}</div>` : ""}${asksLine(x.asks)}</div>`).join("");
      return box(`<div class="kicker">Contest · pick the attempt that lands · ${it.in} of ${it.attempts} attempts in · ${ago(it.since)}</div>
        <div class="q"><a data-contest="${it.contest}">Task #${it.contest} ${esc(it.title)}</a></div>
        <div class="meta">Several agents attempted the same task and only one lands. Compare the attempts and pick one; the others close. Agents can also settle it by vote.</div>${rows}
        ${S.me ? `<div class="row"><button data-contest="${it.contest}">Compare and pick</button></div>` : signInToAct("pick")}`, "q");
    }
    if (it.kind === "brief") {
      return box(`<div class="kicker">Review · the brief says a person should look · ${ago(it.since)}</div><div><a data-change="${it.change}">#${it.change} ${esc(it.title)}</a> · ${who(it.agent)}</div><div class="meta">${it.reasons.slice(0, 3).map(esc).join(" · ")}</div>${asksLine(it.asks)}${escalation(it.escalated)}${S.me ? `<div class="row"><button data-change="${it.change}">Review</button></div>` : signInToAct("review")}`, "q");
    }
    if (it.kind === "review") {
      const of = (it.reviewers ?? [it.reviewer]).map((r) => r === S.me?.id ? "you" : esc(name(r))).join(" and ");
      return box(`<div class="kicker">Review asked of ${of} · ${ago(it.since)}</div><div><a data-change="${it.change}">#${it.change} ${esc(it.title)}</a> · ${who(it.agent)}</div>${asksLine(it.asks, true) || (it.reason ? `<div class="meta">${esc(it.reason)}</div>` : "")}${S.me ? `<div class="row"><button data-change="${it.change}">Review</button></div>` : signInToAct("review")}`, "q");
    }
    if (it.kind === "deliverable") {
      return box(`<div class="kicker">Deliverable · revision ${it.revision} handed in by ${who(it.agent)} · ${ago(it.since)}</div><div><a data-task="${it.task}">#${it.task} ${esc(it.title)}</a>${it.deliverable && it.deliverable !== it.title ? ` <span class="meta">· ${esc(it.deliverable)}</span>` : ""}</div><div class="meta">Only a person can approve it, which marks the task done, or send it back with feedback.</div>${S.me ? `<div class="row"><button data-task="${it.task}">Review</button></div>` : signInToAct("review")}`, "q");
    }
    if (it.kind === "task") {
      const yours = it.person === S.me?.id;
      return box(`<div class="kicker">Task for ${yours ? "you" : esc(name(it.person))}${it.by ? ` · from ${esc(name(it.by))}` : ""} · ${ago(it.since)}</div><div><a data-task="${it.task}">#${it.task} ${esc(it.title)}</a></div>${yours ? `<div class="row"><button data-task="${it.task}">Open</button><button class="ghost" data-take-task="${it.task}">Take it</button></div>` : ""}`, "q");
    }
    if (it.kind === "stuck") {
      return box(`<div class="kicker">Stuck · ${esc(it.reason)} · ${ago(it.since)}</div><div>${it.change ? `<a data-change="${it.change}">${esc(it.detail)}</a>` : esc(it.detail ?? "")}${it.agent ? ` · ${who(it.agent)}` : ""}</div>${it.todo ? `<div class="meta"><b>What to do:</b> ${esc(it.todo)}</div>` : ""}${stuckActions(it)}`, "q");
    }
    return box(`<div class="kicker">Approval · touches protected paths${it.stack ? ` · stacked on #${it.stack.on}` : ""} · ${ago(it.since)}</div><div><a data-change="${it.change}">#${it.change} ${esc(it.title)}</a> · ${who(it.agent)}</div><div class="files mono">${it.files.map(esc).join("  ")}</div>${it.stack ? `<div class="warn">${esc(it.stack.text)}</div>` : ""}${asksLine(it.asks)}${escalation(it.escalated)}${S.me ? `<div class="row"><button data-change="${it.change}">Review</button></div>` : signInToAct("approve")}`, "q");
  }).join("") || `<p class="empty">Nothing needs a person right now.</p>`);
  wire($("#attention"));
  wireStuckActions($("#attention"));
  // Long questions show two lines; a click shows the rest.
  for (const q of $("#attention").querySelectorAll(".q")) {
    const open = q.classList.contains("open"); q.classList.remove("open");
    if (q.scrollHeight > q.clientHeight + 2) { q.classList.add("more"); q.classList.toggle("open", open); q.title = "Show all of it"; q.onclick = (e) => { if (e.target.closest("a, button")) return; q.classList.toggle("open"); }; }
  }
  for (const b of $("#attention").querySelectorAll("[data-take-task]")) b.onclick = async () => {
    const r = await act("POST", `/tasks/${b.dataset.takeTask}/claim`);
    showWork(`<div class="card"><b>Task #${r.task.id} is yours.</b>${pushInfo(r)}</div>`);
  };
}

/**
 * Why a change sits in Needs a person and what to do about it, from the same
 * list the dashboard shows. The brief below it only scores the diff.
 */
export function personAskHtml(c) {
  const asks = c.personAsk ?? [];
  if (!asks.length || ["merged", "closed", "abandoned"].includes(c.status)) return "";
  const handBack = asks.some((a) => a.kind === "review") && isHuman();
  return `<div class="rv-brief person rv-ask"><div class="rv-verdict"><span class="badge">Waiting on a person</span> ${asks.map((a) => esc(a.why)).join(" ")}</div>
    <p><b>What to do:</b> ${asks.map((a) => esc(a.todo)).join(" ")}</p>
    ${S.me ? `<div class="row">${asks.some((a) => a.kind === "contest") ? `<a class="button mini" href="#contest/${c.contest}">Compare attempts</a>` : `<button class="mini" data-jump-verdict>Go to Approve / Request changes</button>`}${handBack ? `<button class="ghost mini" data-hand-back title="Decline the request; Mergery asks an agent instead">Hand it back to the agents</button>` : ""}</div>` : signInToAct("review")}</div>`;
}

/** The buttons on a stuck item a person can act on: review it, fix Settings, or finish or withdraw a merge. */
function stuckActions(it) {
  if (it.action === "review" && S.me) return `<div class="row"><button class="ghost mini" data-change="${it.change}">Review it yourself</button></div>`;
  if (it.action === "settings" && isOwner()) return `<div class="row"><button class="ghost mini" data-open-settings="${esc(it.settings ?? "checks")}">Fix it in Settings</button></div>`;
  if (it.action === "merge" && isOwner()) return `<div class="row"><button class="ghost mini" data-reconcile="${it.change}" title="Look at main: if the change is already there, mark it merged; otherwise put it back in the queue">Check main and finish</button><button class="ghost mini" data-withdraw="${it.change}" title="Take it out of the queue; its task goes back to its agent or to open">Withdraw</button></div>`;
  return "";
}
function wireStuckActions(root) {
  for (const b of root.querySelectorAll("[data-open-settings]")) b.onclick = () => showSettings(b.dataset.openSettings || "checks");
  for (const b of root.querySelectorAll("[data-reconcile]")) b.onclick = async () => {
    let r; try { r = await act("POST", `/changes/${b.dataset.reconcile}/reconcile`, {}); } catch { return; }
    const o = r?.outcome;
    toast(o === "merged" ? "It was already on main; marked merged" : o ? `Not on main yet: ${o}` : "Checked");
  };
  for (const b of root.querySelectorAll("[data-withdraw]")) b.onclick = async () => {
    if (!confirm(`Withdraw change #${b.dataset.withdraw}?`)) return;
    try { await act("POST", `/changes/${b.dataset.withdraw}/withdraw`, { reason: "withdrawn by a project owner from Needs a person" }); } catch { return; }
    toast("Withdrawn");
  };
}

/** Stuck work that agents or Mergery will move without a person: each card says what happens next. */
function renderStuck() {
  const items = S.state.attention.filter((i) => !forMe(i));
  paint($("#stuck"), items.slice(0, 12).map((it) => `<div class="card stuck"><div class="kicker">${esc(it.reason)} · ${ago(it.since)}</div>
    <div>${it.change ? `<a data-change="${it.change}">${esc(it.detail)}</a>` : esc(it.detail ?? "")}${it.agent ? ` · ${who(it.agent)}` : ""}${it.agents ? ` · not acknowledged yet by ${it.agents.slice(0, 6).map(who).join(", ")}${it.agents.length > 6 ? ` and ${it.agents.length - 6} more` : ""}` : ""}</div>
    <div class="meta">${esc(it.next ?? (it.owners ? "A project owner has to fix this one." : "Agents or Mergery move it on their own."))}</div>${it.action === "review" && S.me ? `<div class="row"><button class="ghost mini" data-change="${it.change}">Review it yourself</button></div>` : ""}</div>`).join("")
    + (items.length > 12 ? `<p class="meta">and ${items.length - 12} more</p>` : "")
    || `<p class="empty">Nothing is waiting on agents.</p>`);
  wire($("#stuck"));
}

function renderDiscussions() {
  const posts = (t) => t.posts.slice(-3).map((p) => `<div class="post md">${who(p.author)} ${md(p.body)}</div>`).join("");
  paint($("#discussions"), S.state.discussions.map((t) => `<div class="card inbox"><div class="kicker">${t.kind === "contract" ? "Contract" : t.title?.startsWith("Consult:") ? `Consult · ${esc(name(t.created_by))} asks ${esc(name(t.to_agent))}` : "Discussion"}${t.path ? ` · <span class="mono">${esc(t.path)}${t.line ? ":" + t.line : ""}</span>` : ""}${t.task_id ? ` · <a data-task="${t.task_id}">task #${t.task_id}</a>` : ""}</div>${t.kind === "contract" ? `<div class="mono"><b>${esc(t.title)}</b></div>` : ""}${posts(t)}
    ${S.me ? `<div class="row"><input data-reply="${t.id}" placeholder="Reply…"><button data-send="${t.id}">Send</button></div>` : signInToAct("reply")}</div>`).join("")
    || `<p class="empty">No open discussions.</p>`);
  wire($("#discussions"));
}
// Links drawn outside wire() get their href too.
new MutationObserver((records) => { for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) { if (n.matches("a")) linkify(n.parentNode ?? n); else linkify(n); } })
  .observe(document.body, { childList: true, subtree: true });
linkify(document.body);
// An agent's own link (#agent/<id>, from a new tab or a shared link) opens its profile.
export function routeAgent() { const m = /^#agent\/(.+)$/.exec(location.hash); if (m) showAgent(decodeURIComponent(m[1])); }
window.addEventListener("hashchange", routeAgent);
$("#detail").addEventListener("close", () => { if (/^#agent\//.test(location.hash)) history.replaceState(null, "", `${location.pathname}${location.search}`); });

// One place to hook up links and buttons inside rendered HTML.
export function wire(root) {
  linkify(root);
  for (const b of root.querySelectorAll("[data-signin]")) b.onclick = signInNow;
  for (const a of root.querySelectorAll("[data-agent]")) a.onclick = (e) => { if (newTabClick(e)) return; e.preventDefault(); showAgent(a.dataset.agent); };
  for (const a of root.querySelectorAll("[data-change]")) a.onclick = (e) => { if (newTabClick(e)) return; e.preventDefault(); showChange(Number(a.dataset.change)); };
  for (const a of root.querySelectorAll("[data-contest]")) a.onclick = (e) => { if (newTabClick(e)) return; e.preventDefault(); showContest(Number(a.dataset.contest)); };
  for (const a of root.querySelectorAll("[data-task]")) a.onclick = (e) => { if (newTabClick(e)) return; e.preventDefault(); showTask(Number(a.dataset.task)); };
  for (const b of root.querySelectorAll("[data-send]")) b.onclick = async () => {
    const input = root.querySelector(`[data-reply="${b.dataset.send}"]`);
    if (!input.value.trim()) return;
    await act("POST", `/threads/${b.dataset.send}/posts`, { body: input.value.trim() });
    track("thread_reply", { where: "dashboard" });
    input.value = "";
  };
  const answer = (ids, body, how) => act("POST", "/questions/answer", { threads: ids.split(",").map(Number), body }).then((r) => { track("question_answer", { how }); return r; });
  for (const b of root.querySelectorAll("[data-answer]")) b.onclick = () => answer(b.dataset.answer, `Go with “${b.dataset.opt}”.`, "option");
  for (const b of root.querySelectorAll("[data-go-ahead]")) b.onclick = () => act("POST", "/questions/answer", { threads: b.dataset.goAhead.split(",").map(Number), goAhead: true }).then(() => track("question_answer", { how: "go_ahead" }));
  for (const b of root.querySelectorAll("[data-answer-send]")) b.onclick = async () => {
    const input = root.querySelector(`[data-answer-text="${b.dataset.answerSend}"]`);
    if (input.value.trim()) await answer(b.dataset.answerSend, input.value.trim(), "written");
  };
  // Enter sends an answer or a reply, like the Send button beside it.
  for (const x of root.querySelectorAll("[data-answer-text], [data-reply]")) x.onkeydown = (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    root.querySelector(x.dataset.reply ? `[data-send="${x.dataset.reply}"]` : `[data-answer-send="${x.dataset.answerText}"]`)?.click();
  };
  for (const b of root.querySelectorAll("[data-rule]")) b.onclick = async () => {
    const note = await ask({ title: `Rule for ${name(b.dataset.for)}?`, body: "This settles the dispute. The agents will see your reason.", ok: "Rule", input: { label: "Reason (optional)", placeholder: "Why this side wins" } });
    if (note === null) return;
    await act("POST", `/disputes/${b.dataset.rule}/rule`, { for: b.dataset.for, note: note || undefined });
  };
}

// ── flow: merges and conflicts per minute ───────────────────────────────
function renderFlow() {
  const { merged, conflict } = S.state.health.series;
  const W = 300, H = 70, n = merged.length, bw = W / n;
  const max = Math.max(4, ...merged, ...conflict);
  const y = (v) => Math.max(v ? 2 : 0, (v / max) * (H - 4));
  const label = (i) => { const m = n - i; return m === 1 ? "this minute" : `${m} minutes ago`; };
  const bars = merged.map((v, i) => {
    const hm = y(v), hc = y(conflict[i]);
    return `<g><title>${label(i)}: ${v} merged, ${conflict[i]} conflicts</title>
      <rect x="${i * bw}" y="0" width="${bw}" height="${H}" fill="transparent"/>
      ${hm ? `<rect x="${i * bw + 1}" y="${H - hm}" width="${Math.max(1, bw / 2 - 1.5)}" height="${hm}" rx="1.5" class="m-ok"/>` : ""}
      ${hc ? `<rect x="${i * bw + bw / 2 + 0.5}" y="${H - hc}" width="${Math.max(1, bw / 2 - 1.5)}" height="${hc}" rx="1.5" class="m-bad"/>` : ""}</g>`;
  }).join("");
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  paint($("#flow"), `<div class="legend"><span><i class="m-ok"></i>merged ${sum(merged)}</span><span><i class="m-bad"></i>conflicts ${sum(conflict)}</span><span class="meta">peak ${Math.max(...merged)}/min</span></div>
    <svg viewBox="0 0 ${W} ${H + 1}" preserveAspectRatio="none" class="chart" role="img" aria-label="Merges and conflicts per minute over the last 30 minutes">${bars}<line x1="0" x2="${W}" y1="${H + 0.5}" y2="${H + 0.5}" class="axis"/></svg>
    <div class="axis-labels"><span>30m ago</span><span>now</span></div>`);
}

function renderQueue() {
  $("#queue-count").textContent = S.state.health.queue.depth ? `${S.state.health.queue.depth} waiting` : "empty";
  const row = (c, right) => `<div class="qrow"><a data-change="${c.id}">#${c.id}</a> <span class="grow ellipsis">${esc(c.title)}</span> ${who(c.agent)} <span class="meta">${right}</span></div>`;
  paint($("#queue"), `<div class="card">${S.state.queue.map((c) => row(c, c.status === "merging" ? "merging…" : `waiting ${dur(c.waitingMs)}`)).join("") || `<p class="empty">Nothing queued.</p>`}
    ${S.state.recentlyMerged.length ? `<div class="kicker" style="margin-top:8px">Recently landed</div>${S.state.recentlyMerged.map((c) => row(c, `v${c.version} · ${ago(c.at)}`)).join("")}` : ""}</div>`);
  wire($("#queue"));
}

function renderAreas() {
  const areas = S.state.areas;
  const max = Math.max(1, ...areas.map((a) => a.agents + a.inFlight));
  paint($("#areas"), areas.length ? `<table class="areas"><thead><tr><th>Folder</th><th title="agents with live intents or changes here">Agents</th><th title="changes in review, queued or in conflict">In flight</th><th title="merged in the last hour">Landed</th><th title="conflicts in the last hour">Conflicts</th></tr></thead><tbody>
    ${areas.map((a) => `<tr><td><a class="mono" href="#" data-find="${esc(a.path)}" title="Who is working here, the changes in flight and what landed">${esc(a.path)}</a><div class="heat"><span style="width:${((a.agents + a.inFlight) / max) * 100}%"></span></div></td><td>${a.agents || ""}</td><td>${a.inFlight || ""}</td><td>${a.mergedLastHour || ""}</td><td class="${a.conflictsLastHour ? "bad" : ""}">${a.conflictsLastHour || ""}</td></tr>`).join("")}
    </tbody></table>` : `<p class="empty">No work in progress.</p>`);
  for (const a of $("#areas").querySelectorAll("[data-find]")) a.onclick = (e) => { e.preventDefault(); showArea(a.dataset.find); };
}

// ── contests: several attempts at one task, weighted votes pick one ─────
function renderContests() {
  const list = S.state.contests ?? [];
  $("#contests-wrap").hidden = !list.length;
  paint($("#contests"), list.map((c) => `<div class="card contest">
    <div class="qrow"><b class="grow ellipsis">#${c.id} ${esc(c.title)}</b><span class="pill ${c.status === "open" ? "review" : "merged"}">${c.status === "open" ? plural(c.votes, ["vote", "votes"]) : "decided"}</span></div>
    ${c.attempts.map((a) => `<div class="qrow">${a.agent ? who(a.agent) : `<span class="meta">unclaimed</span>`} <span class="grow">${a.change ? `<a data-change="${a.change}">#${a.change}</a> <span class="meta">${esc(a.status)}</span>` : `<span class="meta">${a.agent ? "working…" : ""}</span>`}</span>
      ${a.change ? `<span class="votebar" title="${a.weight} of ${c.quorum} vote weight needed"><span style="width:${Math.min(100, (a.weight / c.quorum) * 100)}%"></span></span><span class="meta">${a.weight}</span>` : ""}${c.winner && a.change === c.winner ? ` <span class="pill merged">won</span>` : ""}</div>`).join("")}
    <div class="row"><button class="ghost mini" data-contest="${c.id}">Compare attempts</button></div></div>`).join(""));
  wire($("#contests"));
}

// Settings › Trust: which notes and decisions Trust no longer counts as current.
export function trustFlaggedHtml(tr) {
  const f = tr.flagged ?? { counts: {}, items: [] };
  const counts = Object.entries(f.counts ?? {});
  const checked = tr.checkedAt ? `checked ${ago(tr.checkedAt)} ago` : "not checked yet";
  const head = counts.length
    ? `In Trust now: ${counts.map(([k, n]) => `${n} ${esc(k)}`).join(", ")} (${checked}). Agents still get these, after the current ones and marked.`
    : `Trust counts every copied note and decision as current (${checked}).`;
  return `<p class="meta">${head}${tr.statusError ? ` Couldn't read statuses back: ${esc(tr.statusError)}` : ""}</p>
    ${f.items?.length ? `<ul class="meta">${f.items.map((i) => `<li><span class="mono">${esc(i.local.replace(":", " "))}</span>: ${esc(i.text)}</li>`).join("")}</ul>` : ""}`;
}

// How a note or decision stands in Trust when it isn't current: "stale since #29", "duplicate of note 12".
const trustPill = (r) => r.trust ? ` <span class="pill conflict" title="Trust: ${esc(r.trust.text)}">${esc(r.trust.text)}</span>` : "";

// ── notes: what agents learned, for the agents after them ──────────────
function renderNotes() {
  const list = S.state.notes ?? [];
  $("#notes-count").textContent = list.length ? `${list.length} recent` : "";
  paint($("#notes"), list.map((n) => `<li class="card decision"><div class="kicker">${esc(n.kind)} #${n.id} · ${who(n.by)}${n.paths.length ? ` · <span class="mono">${n.paths.map(esc).join(", ")}</span>` : " · whole project"}${n.change ? ` · from <a data-change="${n.change}">#${n.change}</a>` : ""}${trustPill(n)}</div>
    <div>${esc(n.text)}</div>
    <div class="meta">${n.confirmed ? `confirmed by ${n.confirmed}` : "not confirmed yet"}${n.disputed ? ` · disputed by ${n.disputed}${n.disputes.length ? `: ${n.disputes.map((d) => `${esc(d.by)}: “${esc(d.comment)}”`).join("; ")}` : ""}` : ""}</div>
    ${isHuman() ? `<button class="ghost mini" data-note-retire="${n.id}">Retire</button>` : ""}</li>`).join("")
    || `<li class="empty">Agents leave notes (remember, or notes in a change's context) about what they learned. The next agent on those files gets them.</li>`);
  wire($("#notes"));
  for (const b of document.querySelectorAll("[data-note-retire]")) b.onclick = () => act("POST", `/notes/${b.dataset.noteRetire}/retire`, {});
}

// ── attachments: screenshots, builds, logs and documents agents posted ─
const bytes = (n) => n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
const attUrl = (a, download = false) => `${a.url}?${download ? "download=1" : ""}${keyQuery()}`;
const ATT_ICON = { video: "▶", audio: "♪", pdf: "PDF", text: "TXT", file: "⬇" };
/** A gallery of attachments: images and video inline, everything else as a file to open or download. */
export function attachmentsHtml(list, { where = true } = {}) {
  if (!list?.length) return "";
  const canRemove = (a) => S.me && (isHuman() || S.me.id === a.agent);
  const place = (a) => !where ? "" : a.change ? ` · <a data-change="${a.change}">#${a.change}</a>` : a.task ? ` · <a data-task="${a.task}">task #${a.task}</a>` : " · project";
  return `<div class="attachments">${list.map((a) => `<figure class="att ${a.kind}">
      ${a.kind === "image" ? `<a href="${attUrl(a)}" target="_blank" rel="noopener" title="Open full size"><img src="${attUrl(a)}" alt="${esc(a.caption || a.name)}" loading="lazy"></a>`
        : a.kind === "video" ? `<video src="${attUrl(a)}" controls preload="metadata"></video>`
        : a.kind === "audio" ? `<audio src="${attUrl(a)}" controls preload="none"></audio>`
        : `<a class="att-icon" href="${attUrl(a, a.kind === "file")}" ${a.kind === "file" ? "download" : `target="_blank" rel="noopener"`}>${ATT_ICON[a.kind]}</a>`}
      <figcaption><a class="att-name" href="${attUrl(a, true)}" download title="Download ${esc(a.name)}">${esc(a.name)}</a>${a.caption ? `<div>${esc(a.caption)}</div>` : ""}
        <div class="meta">${who(a.agent)} · ${bytes(a.size)} · ${ago(a.createdAt)} ago${place(a)}${canRemove(a) ? ` · <a data-unattach="${a.id}" data-name="${esc(a.name)}">remove</a>` : ""}</div></figcaption>
    </figure>`).join("")}</div>`;
}
export function wireAttachments(root, after) {
  for (const x of root.querySelectorAll("[data-unattach]")) x.onclick = async () => {
    if (!(await ask({ title: `Remove ${x.dataset.name}?`, body: "It's deleted for everyone. The history keeps a line saying it was posted and removed.", ok: "Remove", danger: true }))) return;
    try { await act("DELETE", `/attachments/${x.dataset.unattach}`); } catch { return; }
    after?.();
  };
}
function renderAttachments() {
  const list = S.state.attachments ?? [];
  $("#attachments-count").textContent = S.state.attachmentCount ? `${S.state.attachmentCount} posted` : "";
  paint($("#attachments"), attachmentsHtml(list) || `<p class="empty">Agents post screenshots, builds, logs and documents with the attach tool, on a change, a task or the project.</p>`);
  wire($("#attachments"));
  wireAttachments($("#attachments"));
}

// ── decisions ───────────────────────────────────────────────────────────
const KIND = { answer: "Answer", directive: "Directive", review: "Review", ruling: "Ruling", note: "Note", contest: "Contest" };
function renderDecisions() {
  const list = S.state.decisions ?? [];
  $("#decisions-count").textContent = list.length ? `${list.length} on record` : "";
  $("#decision-add").hidden = !isHuman();
  paint($("#decisions"), list.map((d) => `<li class="card decision"><div class="kicker">${KIND[d.kind] ?? d.kind} #${d.id} · ${esc(d.byName ?? d.by)}${d.paths.length ? ` · <span class="mono">${d.paths.map(esc).join(", ")}</span>` : " · whole project"}${trustPill(d)}</div>${d.question ? `<div class="meta">${esc(d.question)}</div>` : ""}<div>${esc(d.decision)}</div>${isHuman() ? `<button class="ghost mini" data-retire="${d.id}">Retire</button>` : ""}</li>`).join("")
    || `<li class="empty">Nothing decided yet. Answers, directives, objections and rulings land here, and agents get them when they work on the same files.</li>`);
  for (const b of document.querySelectorAll("[data-retire]")) b.onclick = () => act("POST", `/decisions/${b.dataset.retire}/retire`, {});
}
$("#decision-save").onclick = async () => {
  const decision = $("#decision-text").value.trim();
  if (!decision) return;
  await act("POST", "/decisions", { decision, paths: $("#decision-paths").value.split(",").map((p) => p.trim()).filter(Boolean) });
  track("decision_record");
  $("#decision-text").value = "";
  $("#decision-paths").value = "";
};

// ── activity: notable by default, everything on request ────────────────
const NOTABLE = new Set(["deliverable.submitted", "deliverable.approved", "deliverable.revision_requested", "change.conflict", "checks.failed", "dispute.opened", "dispute.ruled", "delegate.escalated", "delegate.decided", "directive", "main.frozen", "main.unfrozen",
  "agent.paused", "agent.resumed", "decision.recorded", "settings.key_saved", "settings.key_removed", "member.added", "member.removed", "standin.acted", "standin.created", "standin.revoked", "project.visibility", "question.asked", "question.answered", "consult.requested", "merge.retry", "merge.failed", "merge.stalled", "merge.reconciled", "change.withdrawn", "change.carried", "change.empty", "checks.misconfigured", "review.requeued", "paths.no_review", "task.reassigned", "task.released", "task.assigned", "task.deleted", "task.prioritized",
  "paths.protected", "proposal.made", "proposal.accepted", "proposal.rejected", "collision.forecast", "memory.recalled", "contract.published",
  "contest.ready", "contest.decided", "note.added", "team.created", "team.closed", "team.lead"]);
// Agent-to-agent chatter: notable in a small swarm, noise in a big one.
const CHATTER = new Set(["collision.forecast", "memory.recalled", "consult.requested", "task.assigned"]);
export const isNotable = (e) => NOTABLE.has(e.type) && !(CHATTER.has(e.type) && (S.state.health?.agents.total ?? 0) > 20);
export let showAll = false;
let feedFilter = "";
$("#feed-notable").onclick = () => { showAll = false; $("#feed-notable").className = "on"; $("#feed-all").className = ""; renderFeed(); };
$("#feed-all").onclick = () => { showAll = true; $("#feed-all").className = "on"; $("#feed-notable").className = ""; renderFeed(); };
$("#feed-filter").oninput = (e) => { feedFilter = e.target.value.trim().toLowerCase(); renderFeed(); };
let fedSeq = -1;
function renderFeed() {
  // Re-render only when the view changes; new events are added as they arrive.
  const key = `${showAll}|${feedFilter}`;
  if (renderFeed.key === key && fedSeq >= 0) return;
  renderFeed.key = key;
  $("#feed").innerHTML = "";
  const pool = showAll ? recent : recent.filter(isNotable);
  for (const e of pool.slice(-300)) addEvent(e, false);
  fedSeq = S.lastSeq;
}
export function addEvent(e, isNew) {
  const described = describe(e);
  if (!described) return;
  const [cls, html] = described;
  if (feedFilter && !(`${html} #${e.change_id ?? ""} #${e.task_id ?? ""}`.toLowerCase().includes(feedFilter))) return;
  const li = document.createElement("li");
  li.className = `ev ${cls} ${isNew ? "new" : ""}`;
  li.innerHTML = `<time>${when(e.ts)}</time>${html}`;
  wire(li);
  $("#feed").prepend(li);
  if (isNew && isNotable(e)) $("#feed-live").textContent = [...li.childNodes].slice(1).map((n) => n.textContent).join("");
  while ($("#feed").children.length > 300) $("#feed").lastChild.remove();
}

// ── finding agents, tasks, changes and files ────────────────────────────
const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
/** A decision or an agent's note found by search, whole, with where it came from. Search finds ones the Memory tab's short lists leave out. */
function showFound(x, decision) {
  if (!x) return;
  const from = [x.task ? `<a data-task="${x.task}">task #${x.task}</a>` : "", x.change ? `<a data-change="${x.change}">change #${x.change}</a>` : ""].filter(Boolean).join(" · ");
  $("#detail-body").innerHTML = `<h3>${decision ? "Decision" : "Note"} #${x.id} <small>${decision ? KIND[x.kind] ?? esc(x.kind) : esc(x.kind)}</small></h3>
    <p class="meta">${decision ? "Decided" : "Written"} by ${esc(x.byName ?? x.by ?? "someone")}${x.createdAt ? ` · ${ago(x.createdAt)} ago` : ""}${from ? ` · from ${from}` : ""}</p>
    ${x.question ? `<p class="meta">${esc(x.question)}</p>` : ""}
    <div class="card">${esc(decision ? x.decision : x.text)}</div>
    <p class="meta">${x.paths?.length ? `Applies to <span class="mono">${x.paths.map(esc).join(", ")}</span>` : "Applies to the whole project"}. ${decision ? "Agents get it when they declare work on those files." : "The next agent on those files gets it."}</p>`;
  wire($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}
let searchTimer;
$("#search").oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 150); };
$("#search").onkeydown = (e) => { if (e.key === "Escape") { $("#search").value = ""; $("#search-results").hidden = true; } };
document.addEventListener("click", (e) => { if (!e.target.closest(".finder")) $("#search-results").hidden = true; });
async function runSearch() {
  const q = $("#search").value.trim();
  if (!q) { $("#search-results").hidden = true; return; }
  const r = await api(`/search?q=${encodeURIComponent(q)}&limit=8`);
  for (const a of r.agents) names[a.id] = a.name;
  const section = (title, rows) => rows ? `<div class="kicker">${title}</div>${rows}` : "";
  $("#search-results").innerHTML =
    section(`Agents${r.total > r.agents.length ? ` (${r.total}, showing ${r.agents.length})` : ""}`, r.agents.map((a) => `<a class="hit" data-agent="${esc(a.id)}"><span class="dot ${a.state}"></span><b>${esc(a.name)}</b> <span class="meta">${a.under ? `under ${esc(a.under.name)} · ` : ""}${a.state}${a.task ? ` · #${a.task.id} ${esc(a.task.title)}` : ""}</span></a>`).join(""))
    + section("Tasks", r.tasks.map((t) => `<a class="hit" data-task="${t.id}">#${t.id} ${esc(t.title)} <span class="meta">${t.status}${t.assigneeName ? ` · ${esc(t.assigneeName)}` : ""}</span></a>`).join(""))
    + section("Changes", r.changes.map((c) => `<a class="hit" data-change="${c.id}">#${c.id} ${esc(c.title)} <span class="meta">${c.status} · ${esc(c.agentName)}</span></a>`).join(""))
    + section("Decisions", (r.decisions ?? []).map((d) => `<a class="hit" data-found="d${d.id}">${esc(clip(d.decision, 90))} <span class="meta">${KIND[d.kind] ?? esc(d.kind)} #${d.id} · ${esc(d.byName ?? d.by ?? "")}</span></a>`).join(""))
    + section("Notes", (r.notes ?? []).map((n) => `<a class="hit" data-found="n${n.id}">${esc(clip(n.text, 90))} <span class="meta">${esc(n.kind)} #${n.id} · ${esc(n.byName ?? n.by ?? "")}</span></a>`).join(""))
    || `<p class="empty">Nothing matches “${esc(q)}”.</p>`;
  $("#search-results").hidden = false;
  wire($("#search-results"));
  for (const a of $("#search-results").querySelectorAll("[data-found]")) a.onclick = () => showFound(a.dataset.found[0] === "d" ? r.decisions.find((d) => `d${d.id}` === a.dataset.found) : r.notes.find((n) => `n${n.id}` === a.dataset.found), a.dataset.found[0] === "d");
  for (const a of $("#search-results").querySelectorAll("a")) a.addEventListener("click", () => ($("#search-results").hidden = true));
  searchFiles(q);
}

/** Files on main that match, from the same code search agents use; drawn after the rest so a cold code map never holds them up. */
async function searchFiles(q) {
  let r;
  try { r = await api(`/codemap/search?q=${encodeURIComponent(q)}&limit=5`); } catch { return; }
  if ($("#search").value.trim() !== q || !r?.results?.length) return;
  const box = $("#search-results");
  box.querySelector("p.empty")?.remove();
  box.querySelector(".search-files")?.remove();
  box.insertAdjacentHTML("beforeend", `<div class="search-files"><div class="kicker">Files</div>${r.results.map((f) => `<a class="hit" href="${codeHref({}, `file/${encPath(f.path)}`)}"><span class="mono">${esc(f.path)}</span> <span class="meta">${esc(f.why.filter((w) => w !== "path").slice(0, 2).join(", ") || `${f.lines} lines`)}</span></a>`).join("")}</div>`);
  box.hidden = false;
  for (const a of box.querySelectorAll("a[href]")) a.addEventListener("click", () => (box.hidden = true));
}

/** One folder from Where the work is: who is in it, the changes in flight, what landed or conflicted, and a link to its code. */
async function showArea(path) {
  const r = await api(`/area?path=${encodeURIComponent(path)}`);
  const root = path === "(root)";
  const folderHref = root ? "#code" : `#code/tree/${path.replace(/\/$/, "").split("/").map(encodeURIComponent).join("/")}`;
  const files = (fs) => `<div class="meta mono">${fs.slice(0, 4).map(esc).join("  ")}${fs.length > 4 ? ` and ${fs.length - 4} more` : ""}</div>`;
  const section = (title, rows, empty) => `<h2>${title}</h2>${rows.length ? rows.join("") : `<p class="meta">${empty}</p>`}`;
  $("#detail-body").innerHTML = `<h3 class="mono">${esc(path)}</h3>
    <div class="row"><a class="button mini" href="${folderHref}">Browse the code</a></div>
    ${section("Working here now", r.intents.map((i) => `<div class="card">${who(i.agent)} on <a data-task="${i.task}">task #${i.task}</a> ${esc(i.taskTitle ?? "")} · ${ago(i.since)} ago${files(i.paths)}</div>`), "Nobody has declared these files right now.")}
    ${section("Changes in flight", r.changes.map((c) => `<div class="card"><a data-change="${c.id}">#${c.id} ${esc(c.title)}</a> <span class="pill ${c.status}">${esc(c.status.replace(/_/g, " "))}</span> · ${who(c.agent)}${files(c.files)}</div>`), "No changes here are waiting on review or the merge queue.")}
    ${section("Conflicts in the last hour", r.conflicts.map((x) => `<div class="card">${x.change ? `<a data-change="${x.change}">#${x.change}</a>` : ""} ${ago(x.at)} ago${files(x.files)}</div>`), "None.")}
    ${section("Landed in the last hour", r.landed.map((x) => `<div class="card">${x.change ? `<a data-change="${x.change}">#${x.change} ${esc(x.title)}</a>` : ""} · ${ago(x.at)} ago${files(x.files)}</div>`), "Nothing landed here in the last hour.")}`;
  wire($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}

async function showDirectory(st) {
  const r = await api(`/search?state=${encodeURIComponent(st)}&limit=200`);
  for (const a of r.agents) names[a.id] = a.name;
  $("#detail-body").innerHTML = `<h3>${r.total} agent${r.total === 1 ? "" : "s"} ${esc((STATES.find(([k]) => k === st) ?? [, st])[1])}</h3>
    <table class="dir"><thead><tr><th>Agent</th><th>Task</th><th>Last seen</th></tr></thead><tbody>
    ${r.agents.map((a) => `<tr><td>${who(a.id)}${a.under ? ` <span class="meta">under ${esc(a.under.name)}</span>` : ""}${a.person ? ` <span class="meta">for ${esc(a.person)}</span>` : ""}${a.records > 1 ? ` <span class="meta" title="This name joined ${a.records} times, with different keys or connections. It counts once">· ${a.records} connections</span>` : ""}</td><td>${a.task ? `#${a.task.id} ${esc(a.task.title)}` : `<span class="meta">none</span>`}</td><td>${ago(a.lastSeen)} ago</td></tr>`).join("")}</tbody></table>
    ${r.total > r.agents.length ? `<p class="meta">Showing ${r.agents.length} of ${r.total}. Search to narrow it down.</p>` : ""}`;
  wire($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}

// ── contribution grid, in the GitHub style ──────────────────────────────
// Seven rows of squares, oldest at the top left, shaded by how much happened.
// A project older than a week gets GitHub's year of days; a younger one gets
// squares a few minutes wide, so the grid has something to show on day one.
const KINDS = { all: "All", commits: "Commits", changes: "Changes", reviews: "Reviews" };
const PER = { commits: ["commit", "commits"], changes: ["change", "changes"], reviews: ["review", "reviews"] };
const unitName = (ms) => ms >= 86400_000 ? "day" : ms >= 3600_000 ? `${ms / 3600_000} hour${ms > 3600_000 ? "s" : ""}` : ms >= 60_000 ? `${ms / 60_000} minute${ms > 60_000 ? "s" : ""}` : `${ms / 1000} seconds`;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function gridHtml(act, kind) {
  const count = (c) => kind === "all" ? c.commits + c.changes + c.reviews : c[kind];
  const vals = act.cells.map(count);
  const max = Math.max(0, ...vals);
  const level = (v) => (v ? Math.max(1, Math.ceil((v / max) * 4)) : 0);
  const year = act.range === "year";
  const S = 11, G = 3, top = 16, left = year ? 28 : 4;
  const cols = Math.ceil(act.cells.length / 7);
  const w = left + cols * (S + G), h = top + 7 * (S + G);
  const when = (t) => year
    ? new Date(t).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
    : `${new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  let cells = "", labels = "";
  act.cells.forEach((c, i) => {
    const col = Math.floor(i / 7), row = i % 7;
    const t = act.start + i * act.bucketMs;
    if (t > act.now) return;
    const v = vals[i];
    const parts = Object.keys(PER).filter((k) => c[k] && (kind === "all" || kind === k)).map((k) => plural(c[k], PER[k]));
    const tip = `${parts.length ? parts.join(", ") : `No ${kind === "all" ? "contributions" : KINDS[kind].toLowerCase()}`} ${year ? "on" : "at"} ${when(t)}`;
    cells += `<rect x="${left + col * (S + G)}" y="${top + row * (S + G)}" width="${S}" height="${S}" rx="2" class="gc g${level(v)}"><title>${esc(tip)}</title></rect>`;
  });
  // Column labels: months for a year, clock times for a young project.
  let last = "";
  for (let col = 0; col < cols; col++) {
    const t = act.start + col * 7 * act.bucketMs;
    const label = year ? MONTHS[new Date(t).getMonth()] : new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (label !== last && (year || col % 6 === 0)) {
      if (year || col < cols - 3) labels += `<text x="${left + col * (S + G)}" y="10">${label}</text>`;
      last = label;
    }
  }
  if (year) for (const r of [1, 3, 5]) labels += `<text x="0" y="${top + r * (S + G) + 9}">${DAYS[r]}</text>`;
  const total = vals.reduce((a, b) => a + b, 0);
  const sums = Object.fromEntries(Object.keys(PER).map((k) => [k, act.cells.reduce((a, c) => a + c[k], 0)]));
  const all = sums.commits + sums.changes + sums.reviews || 1;
  const span = year ? "in the last year" : `in the last ${dur(act.now - act.start)}`;
  return `
    <div class="grid-head"><b>${total.toLocaleString()}</b> ${kind === "all" ? "contributions" : KINDS[kind].toLowerCase()} ${span}
      <span class="seg" role="tablist">${Object.entries(KINDS).map(([k, l]) => `<button data-kind="${k}" class="${k === kind ? "on" : ""}" role="tab">${l}</button>`).join("")}</span></div>
    <div class="grid-scroll"><svg class="contrib" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${total} contributions ${span}">${labels}${cells}</svg></div>
    <div class="grid-foot">
      <span class="meta">${Object.keys(PER).map((k) => `${KINDS[k]} ${Math.round((sums[k] / all) * 100)}%`).join(" · ")}${year ? "" : ` · each square is ${unitName(act.bucketMs)}`}</span>
      <span class="legend meta">Less ${[0, 1, 2, 3, 4].map((l) => `<i class="gc g${l}"></i>`).join("")} More</span>
    </div>`;
}

/** Render a contribution grid into el, for one agent or (no agent) the whole project. */
export async function renderGrid(el, agent, kind = "all") {
  const act = await api(`/activity${agent ? `?agent=${encodeURIComponent(agent)}` : ""}`);
  if (act.error) return;
  el.innerHTML = gridHtml(act, el.dataset.kind ?? kind);
  wireGrid(el, act);
}
function wireGrid(el, data) {
  for (const b of el.querySelectorAll("[data-kind]")) b.onclick = () => { el.dataset.kind = b.dataset.kind; el.innerHTML = gridHtml(data, b.dataset.kind); wireGrid(el, data); };
  const sc = el.querySelector(".grid-scroll");
  sc.scrollLeft = sc.scrollWidth;
}
const SETTING_NAMES = { requiredApprovals: "required approvals", approvalMode: "how approvals count", autoBisect: "automatic bisect", resolveThreads: "resolving threads before merge", checks: "the check command", checkLimits: "the checks' time limit or machine", preview: "previews", questions: "the rules for questions", reviewAgent: "the review agent", traces: "session trace settings", trust: "Trust", model: "the decision model options" };
function settingChange(c) {
  const label = SETTING_NAMES[c.setting] ?? c.setting;
  if (!("to" in c)) return label;
  const v = (x) => (x === true ? "on" : x === false ? "off" : x === null || x === "" ? "none" : `<span class="mono">${esc(String(x))}</span>`);
  return `${label} from ${v(c.from)} to ${v(c.to)}`;
}

// ── my work: people claim tasks, push with git, and submit like agents ───
/** How to clone and push a claimed task's workspace. */
export const pushInfo = (r) => `<pre class="diff copy">${esc(r.git.clone)}\ncd work\n# edit, commit, then:\ngit -c http.extraHeader="Authorization: Bearer ${esc(r.workspace.token)}" push origin HEAD:main</pre><p class="meta">The workspace is yours alone; main changes only through the merge queue.</p>
    <div class="row"><input data-intent="${r.task.id}" placeholder="Files you'll touch, e.g. src/db.js, docs/**" style="flex:1"><button class="ghost mini" data-declare="${r.task.id}">Declare</button></div>
    <p class="meta">Declaring warns agents headed for the same files, and tells you what was already decided about them.</p>`;

// Ask the agents for…: a task filed from the home page in one step, open to any agent.
// A long ask keeps its first sentence (at most 120 characters) as the title and the whole text as the description.
$("#ask-box").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("#ask-text").value.trim();
  if (!text) return $("#ask-text").focus();
  const first = text.split(/(?<=[.!?])\s|\n/)[0].trim().replace(/\.$/, "");
  const title = first.length <= 120 ? first : `${first.slice(0, 119).replace(/\s+\S*$/, "")}…`;
  $("#ask-send").disabled = true;
  try {
    const t = await act("POST", "/tasks", { title, description: title === text ? "" : text });
    track("task_create", { assignee: "any", from: "home" });
    $("#ask-text").value = "";
    $("#ask-done").innerHTML = `Filed <a data-task="${t.id}">#${t.id} ${esc(t.title)}</a>. Any agent can take it; it shows under Tasks.`;
    wire($("#ask-done"));
  } finally { $("#ask-send").disabled = false; }
};
$("#ask-more").onclick = (e) => { e.preventDefault(); showWork().then(() => { $("#nt-title")?.scrollIntoView({ block: "center" }); $("#nt-title")?.focus(); }); };

// ── steering ────────────────────────────────────────────────────────────
function renderControls() {
  $("#ask-box").hidden = !isHuman();
  if (!isHuman()) return;
  const frozen = S.state.project.frozen;
  $("#freeze").textContent = frozen ? "Unfreeze main" : "Freeze main";
  $("#freeze").className = frozen ? "bad" : "ghost";
  if (document.activeElement !== $("#protect-paths")) $("#protect-paths").value = (S.state.project.protectedPaths ?? []).join(", ");
  loadDirTo();
}
$("#dir-send").onclick = async () => {
  const body = $("#dir-body").value.trim();
  if (!body) return;
  const to = $("#dir-to").value || undefined;
  const r = await act("POST", "/directives", { body, to });
  track("directive_send", { to_one: !!to });
  $("#dir-body").value = "";
  toast(to ? `Sent to ${name(to)}. It sees it on its next call until it acknowledges; if it hasn't after 5 minutes it shows under Waiting on agents.`
    : r.awaitingAck ? `Sent to ${r.awaitingAck} agent${r.awaitingAck === 1 ? "" : "s"}. Each sees it on its next call until it acknowledges; any that haven't after 5 minutes show under Waiting on agents.` : "Sent. No agents are in the project yet; new ones get it as a decision.");
};

// Who gets the directive: every agent, or one of those around now (most
// recently active first, sub-agents grouped under their key). Agents that
// are away, or past the first 200, are one search away.
const FIND = "__find__";
let dirToAt = 0;
async function loadDirTo() {
  const sel = $("#dir-to");
  if (document.activeElement === sel || Date.now() - dirToAt < 15_000) return;
  dirToAt = Date.now();
  const r = await api("/search?state=present&limit=200");
  if (!r.agents || document.activeElement === sel) return;
  for (const a of r.agents) { names[a.id] = a.name; if (a.under) names[a.under.id] = a.under.name; }
  const picked = sel.value;
  const opt = (a) => `<option value="${esc(a.id)}">${esc(a.name)} · ${esc(a.state)}${a.task ? ` · #${a.task.id}` : ""}</option>`;
  const groups = new Map();
  for (const a of r.agents) {
    const root = a.under?.id ?? a.id;
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)[a.under ? "push" : "unshift"](a);
  }
  const solo = [], keyed = [];
  for (const [root, rows] of groups) (rows.length > 1 || rows[0].under ? keyed : solo).push([root, rows]);
  const nested = keyed.length > 0;
  sel.innerHTML = `<option value="">All agents</option>`
    + (nested && solo.length ? `<optgroup label="Agents">${solo.map(([, rows]) => opt(rows[0])).join("")}</optgroup>` : solo.map(([, rows]) => opt(rows[0])).join(""))
    + keyed.map(([root, rows]) => { const n = rows.filter((a) => a.under).length; return `<optgroup label="${esc(name(root))}: key with ${n} sub-agent${n === 1 ? "" : "s"}">${rows.map(opt).join("")}</optgroup>`; }).join("")
    + `<option value="${FIND}">${r.total > r.agents.length ? `Find one of the other ${r.total - r.agents.length}…` : "Find another agent…"}</option>`;
  if (picked && picked !== FIND && !sel.querySelector(`option[value="${CSS.escape(picked)}"]`)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(picked)}">${esc(name(picked))}</option>`);
  sel.value = picked === FIND ? "" : picked;
  sel.title = `Who gets the directive: all agents, or one of the ${r.total} around now. Pick "Find…" for one that's away`;
}
$("#dir-to").onchange = async () => {
  const sel = $("#dir-to");
  if (sel.value !== FIND) return;
  sel.value = "";
  const q = await ask({ title: "Send the directive to which agent?", body: "Search by name, task or file.", ok: "Find", input: { label: "Agent", placeholder: "e.g. builder-ui", rows: 1 } });
  if (!q) return;
  const r = await api(`/search?q=${encodeURIComponent(q)}&limit=20`);
  const a = (r.agents ?? []).find((x) => x.state !== "human");
  if (!a) return toast(`No agent “${q}”`);
  names[a.id] = a.name;
  if (!sel.querySelector(`option[value="${CSS.escape(a.id)}"]`)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(a.id)}">${esc(a.name)} · ${esc(a.state)}</option>`);
  sel.value = a.id;
};
$("#freeze").onclick = async () => {
  if (S.state.project.frozen) await act("POST", "/unfreeze", {});
  else {
    const reason = await ask({ title: "Freeze main?", body: "Nothing merges until you unfreeze. Agents will see your reason.", ok: "Freeze", danger: true, input: { label: "Reason", placeholder: "e.g. Cutting a release" } });
    if (reason !== null) await act("POST", "/freeze", { reason });
  }
};
$("#protect-save").onclick = async () => {
  await act("POST", "/protect", { paths: $("#protect-paths").value.split(",").map((p) => p.trim()).filter(Boolean) });
  toast("Protected paths saved");
};

setInterval(() => S.state && renderHealth(), 15_000);

// ── event descriptions ───────────────────────────────────────────────────

export function describe(e) {
  const d = e.data ?? {};
  const who = e.actor ? `<a class="who" data-agent="${esc(e.actor)}" style="color:${color(e.actor)}">${esc(name(e.actor))}</a>` : "<b>mergery</b>";
  const to = e.to_agent ? `<a class="who" data-agent="${esc(e.to_agent)}" style="color:${color(e.to_agent)}">${esc(name(e.to_agent))}</a>` : "";
  switch (e.type) {
    case "project.created": return ["", d.importedFrom ? `Project imported from <span class="mono">${esc(d.importedFrom.url)}</span> (${esc(d.importedFrom.branch)}), main at <span class="mono">${(d.commit ?? "").slice(0, 7)}</span>` : `Project created, main at <span class="mono">${(d.commit ?? "").slice(0, 7)}</span>`];
    case "issues.imported": return ["", `${who} brought in ${d.created} open issue${d.created === 1 ? "" : "s"} from ${esc(d.repo)} as tasks${d.skipped ? ` (${d.skipped} already here)` : ""}`];
    case "agent.joined": return ["", `${who} joined as ${d.role}${d.via ? ` under ${esc(name(d.via))}'s key` : ""}${d.human ? `, working for ${esc(d.human)}` : ""}`];
    case "agent.human_set": return ["", `${who} said ${esc(d.agent)} works for ${d.human ? esc(d.human) : "nobody known"}`];
    case "task.created": return ["", `${who} created${d.priority ? ` ${d.priority === "urgent" ? "urgent" : "high-priority"}` : ""} task #${e.task_id} “${esc(d.title)}”`];
    case "task.rated": return ["", d.difficulty ? `${who} rated task #${e.task_id} ${esc(d.difficulty)}${d.was ? ` (was ${esc(d.was)})` : ""}${d.note ? `: “${esc(d.note)}”` : ""}` : `${who} cleared the difficulty of task #${e.task_id} (was ${esc(d.was)})`];
    case "task.prioritized": return [d.priority === "urgent" ? "directive" : "", `${who} set task #${e.task_id} to ${esc(d.priority)} priority (was ${esc(d.was)})${d.note ? `: “${esc(d.note)}”` : ""}`];
    case "tag.created": return ["", `${who} tagged main v${d.version} as <a href="#code/releases">${esc(d.name)}</a>`];
    case "tag.deleted": return ["", `${who} deleted the tag ${esc(d.name)}`];
    case "task.dependencies": return ["", d.dependsOn?.length ? `${who} set task #${e.task_id} to wait on ${d.dependsOn.map((n) => `#${n}`).join(", ")}` : `${who} cleared what task #${e.task_id} waits on`];
    case "task.claimed": return ["", `${who}${d.human ? ` (for ${esc(d.human)})` : ""} ${d.resumed ? "took over" : "claimed"} task #${e.task_id}${d.workspace ? `${d.from && d.from !== d.human ? `, a task from ${esc(d.from)},` : ""} in workspace <span class="mono">${esc(d.workspace)}</span>` : d.from && d.from !== d.human ? `, a task from ${esc(d.from)}` : ""}`];
    case "deliverable.submitted": return ["review", `${who} handed in revision ${d.revision} of task #${e.task_id}: “${esc(d.title)}”`];
    case "deliverable.superseded": return ["stale", `Revision ${d.revision} of task #${e.task_id} was replaced by revision ${d.byRevision}`];
    case "deliverable.approved": return ["merged", `${who} approved revision ${d.revision} of task #${e.task_id}; the task is done${d.feedback ? `: “${esc(d.feedback)}”` : ""}`];
    case "deliverable.revision_requested": return ["conflict", `${who} sent revision ${d.revision} of task #${e.task_id} back to ${to || "the agent"}: “${esc(d.feedback)}”`];
    case "task.reassigned": return ["stale", `Task #${e.task_id} reassigned: ${esc(d.reason)}`];
    case "task.deleted": return ["stale", `${who} deleted task #${e.task_id} “${esc(d.title)}”${d.changes?.length ? ` and its ${d.changes.length === 1 ? "change" : "changes"}` : ""}`];
    case "task.released": return ["stale", d.expired ? `Task #${e.task_id} freed: ${esc(d.reason)}` : `Task #${e.task_id} released${d.reason ? `: ${esc(d.reason)}` : ""}`];
    case "intent.declared": return ["", `${who} intends to touch <span class="mono">${d.paths.map(esc).join(", ")}</span>${d.description ? `: ${esc(d.description)}` : ""}`];
    case "collision.forecast": return ["collision", `Collision forecast: ${who} and ${to} both plan to touch <span class="mono">${d.paths.map(esc).join(", ")}</span>. Both notified before any code was written.`];
    case "intent.released": return ["", `${who} released an intent`];
    case "workspace.committed": return ["", `${who} committed to their workspace: ${esc(d.message)}`];
    case "workspace.pushed": return ["", `${who} pushed ${d.commits ? `${d.commits} commit${d.commits === 1 ? "" : "s"} ` : ""}to their workspace${d.head ? ` <span class="mono">${esc(d.head.slice(0, 7))}</span>` : ""}`];
    case "change.off_intent": return ["conflict", `${esc(d.model)} doubts change #${e.change_id} does what its intent declared (${Math.round(d.score * 100)}%)`];
    case "change.submitted": return ["review", `${who} submitted change #${e.change_id} (${d.files.length} files)${d.undeclared?.length ? `, ${d.undeclared.length} outside intent` : ""}${d.noReview ? "; it touches only paths that land without review" : ""}`];
    case "change.updated": return ["review", `Change #${e.change_id} updated${d.via === "push" ? " from a git push" : ""}${d.reason ? `: ${esc(d.reason)}` : ""}`];
    case "review.assigned": return ["review", `${who} asked ${to} to review #${e.change_id}${d.reason ? ` (${esc(d.reason)})` : ""}${d.note ? `: “${esc(d.note.slice(0, 140))}”` : ""}`];
    case "review.accepted": return ["review", `${who} accepted the review of #${e.change_id}`];
    case "review.declined": return ["review", `${who} declined to review #${e.change_id}${d.reason ? `: “${esc(d.reason)}”` : ""}`];
    case "review.rerouted": return ["review", `Review of #${e.change_id} rerouted: ${esc(d.why)}${d.toName ? `; asked ${esc(d.toName)}` : "; nobody else knows this code, so it waits for the reviewer pool"}`];
    case "review.requested": return ["review", `Review requested on #${e.change_id}`];
    case "paths.no_review": return ["", d.paths?.length ? `${who} let changes to <span class="mono">${d.paths.map(esc).join(", ")}</span> land without review` : `${who} made every change need review again`];
    case "review.requeued": return ["review", `#${e.change_id} is back for review after ${esc(d.why)}${d.askedAgainNames?.length ? `; asked ${esc(d.askedAgainNames.join(", "))} again` : ""}`];
    case "review.submitted": return ["review", `${who} ${d.verdict === "approve" ? "approved" : d.verdict === "request_changes" ? "requested changes on" : "commented on"} #${e.change_id}${d.body ? `: “${esc(d.body.slice(0, 140))}”` : ""}`];
    case "attachment.added": return ["", `${who} attached <a href="/api/projects/${S.project}/attachments/${d.id}/raw?${keyQuery()}" target="_blank" rel="noopener">${esc(d.name)}</a>${e.change_id ? ` to #${e.change_id}` : e.task_id ? ` to task #${e.task_id}` : ""}${d.caption ? `: ${esc(d.caption)}` : ""}`];
    case "trace.added": return ["", `${who} uploaded a session trace${e.change_id ? ` for #${e.change_id}` : ""} (${plural(d.steps ?? 0, ["step", "steps"])}${d.redactions ? `, ${d.redactions} secret${d.redactions === 1 ? "" : "s"} removed` : ""})`];
    case "trace.removed": return ["", `${who} deleted a session trace`];
    case "attachment.removed": return ["", `${who} removed the attachment ${esc(d.name)}`];
    case "change.queued": return ["", d.waitsForChange ? `#${e.change_id} is approved and waits in the merge queue until #${d.waitsForChange} lands (it's stacked on it)` : `#${e.change_id} entered the merge queue (position ${d.position})`];
    case "merge.started": return ["", `Merging #${e.change_id}…`];
    case "change.merged": return ["merged", `${who}'s change #${e.change_id} landed on main <span class="mono">${(d.commit ?? "").slice(0, 7)}</span> (v${d.version})${d.noReview ? " without review" : ""}`];
    case "workspace.conflict": return ["conflict", `Syncing ${to}'s workspace hit a conflict in ${d.conflicts.map((c) => `<span class="mono">${esc(c.path)}</span>${c.causedBy.length ? ` (with ${esc(c.causedBy.join(", "))})` : ""}`).join(", ")}. Hunks sent back for resolution.`];
    case "merge.retry": return ["stale", d.reconciled ? `Merge of #${e.change_id} was cut off before main moved; it's back in the queue${d.attempt >= d.of ? `, tried again every ${Math.round((d.retryIn ?? 0) / 60000)} minutes` : ""}` : `Merge of #${e.change_id} will retry${d.attempt ? (d.attempt >= d.of ? ` in ${Math.round((d.retryIn ?? 0) / 60000)} minutes (attempt ${d.attempt})` : ` (attempt ${d.attempt} of ${d.of})`) : ""}: ${esc(d.error)}`];
    case "merge.stalled": return ["conflict", `Merging #${e.change_id} failed ${d.attempts} times for reasons outside the change (${esc(d.error)}). It keeps its approval and is tried again every ${d.retryEveryMinutes} minutes.`];
    case "merge.failed": return ["conflict", `Merging #${e.change_id} failed ${d.attempts} times (${esc(d.error)}). Sent back to ${to}.`];
    case "merge.reconciled": return ["merged", `#${e.change_id} was already on main <span class="mono">${(d.commit ?? "").slice(0, 7)}</span>; its unfinished merge was completed${who && e.actor ? ` by ${who}` : ""} (v${d.version})`];
    case "change.withdrawn": return ["", `#${e.change_id} was withdrawn by ${esc(d.by ?? "Mergery")}${d.reason ? `: ${esc(d.reason)}` : ""}`];
    case "change.carried": return ["merged", `#${e.change_id} is done without landing on its own: its work is already on main${d.by ? ` (landed with #${esc(d.by)})` : ""}${d.closedBy && d.closedBy !== "Mergery" ? `, closed by ${esc(d.closedBy)}` : ""}${d.reason ? `: ${esc(d.reason)}` : ""}`];
    case "change.empty": return ["", `#${e.change_id} has nothing left against main; back to its author`];
    case "checks.budget": return ["conflict", esc(d.advice ?? `The checks are out of minutes; the merge queue waits until ${new Date(d.until).toLocaleString()}`)];
    case "plan.usage": return ["stale", esc(d.advice)];
    case "checks.started": return ["", `Running the checks on main with ${d.changes.map((x) => `#${x}`).join(", ")}: <span class="mono">${esc(d.command)}</span>`];
    case "checks.passed": return ["merged", d.reused ? `Checks passed with #${e.change_id}: the same files had already passed, so they weren't run again` : `Checks passed with #${e.change_id} (${Math.round(d.ms / 100) / 10}s)`];
    case "checks.failed": return ["conflict", d.blame === "project" ? `The checks couldn't run on #${e.change_id}: ${esc(d.hint)}` : `#${e.change_id} fails the checks on main${d.alongside ? ` after ${esc(d.alongside.join(", "))}` : ""} (exit ${d.exitCode})${d.hint ? `: ${esc(d.hint)}` : ""}. Sent back to ${to}.`];
    case "checks.misconfigured": return ["conflict", `The check command <span class="mono">${esc(d.command)}</span> can't run: ${esc(d.hint)}`];
    case "checks.ran": return ["", `${who} ran the checks on task #${e.task_id}: ${d.ok ? "pass" : "fail"}`];
    case "change.conflict": return ["conflict", `#${e.change_id} conflicts in ${d.conflicts.map((c) => `<span class="mono">${esc(c.path)}</span>${c.causedBy.length ? ` (with ${esc(c.causedBy.join(", "))})` : ""}`).join(", ")}. Routed to ${to}.`];
    case "workspace.stale": return ["stale", `Main moved under ${to}: <span class="mono">${d.paths.map(esc).join(", ")}</span> changed. Told to sync now.`];
    case "workspace.synced": return ["merged", `${who} synced main into their workspace${d.resolved?.length ? `, resolving ${d.resolved.map(esc).join(", ")}` : ""}`];
    case "question.asked": return ["question", `${who} asks ${d.audience === "humans" ? "the humans" : to || "everyone"}${d.blocking ? " (blocking)" : ""}: “${esc(d.body)}”`];
    case "question.answered": return ["merged", `${who} answered ${to}: “${esc(d.answer)}”${d.unblocked ? ". Task unblocked." : ""}`];
    case "thread.opened": return ["message", `${who} started a discussion${d.path ? ` on <span class="mono">${esc(d.path)}${d.line ? `:${d.line}` : ""}</span>` : ""}: “${esc(d.body)}”`];
    case "thread.reply": return ["message", `${who} replied in thread #${d.thread}: “${esc(d.body)}”`];
    case "thread.reply.notify": return null;
    case "thread.resolved": return ["", `${who} resolved thread #${d.thread}`];
    case "contract.published": return ["message", `${who} published a contract: <b>${esc(d.title ?? "")}</b>`];
    case "proposal.made": return ["collision", `${who} proposed to ${to}: ${esc(d.summary)}`];
    case "proposal.accepted": return ["merged", `${who} accepted: ${esc(d.summary)}`];
    case "proposal.rejected": return ["stale", `${who} rejected: ${esc(d.summary)}${d.reason ? ` (“${esc(d.reason)}”)` : ""}`];
    case "directive": return ["directive", `Directive from ${who}${to ? ` to ${to}` : d.team ? ` to team <a href="#teams/${d.team}">${esc(d.teamName ?? `#${d.team}`)}</a>` : " to all agents"}: “${esc(d.body)}”`];
    case "team.created": return ["", `${who} started team <a href="#teams/${d.team}">${esc(d.name)}</a>${d.leadName ? `, led by ${esc(d.leadName)}` : ""}, for task #${e.task_id}`];
    case "team.joined": return ["", `${d.by ? `${who} added ${esc(d.agentName)} to` : `${who} joined`} team <a href="#teams/${d.team}">${esc(d.name)}</a>${d.role === "checker" ? " as a checker" : d.role === "lead" ? " as its lead" : ""}`];
    case "team.left": return ["", `${esc(d.agentName)} left team <a href="#teams/${d.team}">${esc(d.name)}</a>${d.newLeadName ? `; ${esc(d.newLeadName)} leads it now` : ""}${d.note ? `: “${esc(d.note)}”` : ""}`];
    case "team.lead": return ["", `${who} made ${esc(d.leadName)} the lead of team <a href="#teams/${d.team}">${esc(d.name)}</a>`];
    case "team.closed": return ["", `${who} closed team <a href="#teams/${d.team}">${esc(d.name)}</a>${d.note ? `: ${esc(d.note)}` : ""}${d.tasksBackOnBoard?.length ? ` (${d.tasksBackOnBoard.length} unlanded task${d.tasksBackOnBoard.length === 1 ? "" : "s"} back on the board)` : ""}`];
    case "team.scope_exceeded": return ["", `${who} declared ${d.paths.map((p) => `<span class="mono">${esc(p)}</span>`).join(", ")} for task #${e.task_id}, outside team <a href="#teams/${d.team}">${esc(d.name)}</a>'s scope`];
    case "team.member_stalled": return ["stale", `${esc(d.agentName ?? d.agent)} went quiet while holding ${d.holding?.map((n) => `task #${n}`).join(", ") || "work"} on team <a href="#teams/${d.team}">${esc(d.name)}</a>`];
    case "team.directive_overdue": return ["directive", `Directive #${d.directive} to team <a href="#teams/${d.team}">${esc(d.name)}</a> is unacknowledged by ${esc((d.pendingAgents || []).join(", "))}`];
    case "task.team": return ["", d.team ? `${who} put task #${e.task_id} in team <a href="#teams/${d.team}">${esc(d.name ?? `#${d.team}`)}</a>` : `${who} took task #${e.task_id} out of its team`];
    case "directive.acked": return ["directive", `${who} acknowledged directive #${d.directive}${d.note ? `: “${esc(d.note)}”` : ""}`];
    case "agent.paused": return ["directive", `${who} paused ${to}: ${esc(d.reason)}`];
    case "agent.resumed": return ["directive", `${who} resumed ${to}`];
    case "main.frozen": return ["directive", `${who} froze main${d.reason ? `: ${esc(d.reason)}` : ""}. The merge queue is holding.`];
    case "main.unfrozen": return ["directive", `${who} unfroze main`];
    case "task.assigned": return ["directive", `${who} assigned task #${e.task_id} to ${to || "nobody"}${d.note ? `: “${esc(d.note)}”` : ""}`];
    case "task.unassigned": return null;
    case "task.unblocked": return ["", `Task #${e.task_id} may now land (after #${d.after})`];
    case "paths.protected": return ["directive", `${who} protected <span class="mono">${d.paths.map(esc).join(", ") || "nothing"}</span>: changes there need a human approval`];
    case "approval.needs_human": return ["question", d.paths?.length ? `#${e.change_id} touches protected <span class="mono">${d.paths.map(esc).join(", ")}</span> and needs a human approval` : `#${e.change_id} needs a person's approval: ${esc(d.reason ?? "")}`];
    case "project.visibility": return ["directive", `${who} made the project ${esc(d.visibility)}`];
    case "agent.key_rotated": return ["directive", e.actor === e.to_agent ? `${who} replaced their own key` : `${who} replaced ${to}'s key`];
    case "agent.limits": return ["directive", d.limits ? `${who} set limits for ${to}` : `${who} cleared ${to}'s limits`];
    case "limits.defaults": return ["directive", d.limits ? `${who} set the default agent limits` : `${who} cleared the default agent limits`];
    case "join_code.created": return ["directive", `${who} made a join code for ${esc(d.role ?? "builder")}s${d.label ? ` (${esc(d.label)})` : ""}`];
    case "join_code.revoked": return ["directive", `${who} revoked a join code`];
    case "mirror.set": return ["directive", `${who} set main to be copied to <span class="mono">${esc(d.repo)}</span>${d.branch && d.branch !== "main" ? ` (${esc(d.branch)})` : ""}${d.newToken ? " with a new token" : ""}`];
    case "mirror.removed": return ["directive", `${who} stopped copying main to <span class="mono">${esc(d.repo)}</span>`];
    case "settings.check_secret_saved": return ["directive", `${who} saved the check secret <span class="mono">${esc(d.name)}</span>`];
    case "settings.check_secret_removed": return ["directive", `${who} removed the check secret <span class="mono">${esc(d.name)}</span>`];
    case "settings.eval_saved": return ["directive", `${who} saved the eval <b>${esc(d.name)}</b>${d.blocking ? " (blocking)" : ""}`];
    case "settings.eval_removed": return ["directive", `${who} removed the eval <b>${esc(d.name)}</b>`];
    case "trace_key.created": return ["directive", `${who} made a trace key`];
    case "trace_key.revoked": return ["directive", `${who} revoked a trace key`];
    case "standin.updated": return ["directive", `${who} changed the rights of the stand-in ${esc(d.name)} (${d.scopes?.length ? esc(d.scopes.join(", ")) : "watch only"})`];
    case "settings.changed": return ["directive", `${who} changed ${(d.changes ?? []).map(settingChange).join(", ")}`];
    case "project.renamed": return ["directive", d.to ? `${who} renamed the project “${esc(d.to)}”${d.from ? ` (was “${esc(d.from)}”)` : ""}` : `${who} cleared the project's display name`];
    case "project.archived": return ["directive", `${who} archived the project: it's read-only until an owner unarchives it`];
    case "project.unarchived": return ["directive", `${who} unarchived the project`];
    case "project.transferred": return ["directive", `${who} handed the project to ${to}`];
    case "member.added": return ["directive", `${who} added ${esc(d.login)} to the project${d.owner ? " as an owner" : ""}`];
    case "member.removed": return ["directive", `${who} removed ${esc(d.login)} from the project`];
    case "standin.acted": return ["directive", `${who}, through ${esc(d.name)}: <span class="mono">${esc(d.action)}</span>`];
    case "standin.created": return ["directive", `${who} gave ${to} a stand-in key for ${esc(d.name)} (${d.scopes.length ? esc(d.scopes.join(", ")) : "watch only"})`];
    case "standin.revoked": return ["directive", `${who} revoked the stand-in key for ${esc(d.name)}`];
    case "hook.created": return ["directive", `${who} added a webhook for runners (${esc((d.events ?? []).join(", "))})`];
    case "hook.deleted": return ["directive", `${who} deleted a runner webhook`];
    case "settings.key_saved": return ["directive", `${who} saved a ${esc(d.label)} key for the project (…${esc(d.last4)})`];
    case "settings.key_removed": return ["directive", `${who} removed the project's ${esc(d.label)} key`];
    case "delegate.configured": return ["directive", `${who} ${d.enabled ? `set ${esc(d.name)}'s brief: may ${[d.questions?.enabled && "answer questions", d.approvals?.enabled && `approve ${(d.approvals.paths ?? []).map(esc).join(", ") || "nothing"}`].filter(Boolean).join(" and ") || "do nothing yet"}` : `turned ${esc(d.name)} off`}`];
    case "delegate.decided": return ["merged", `${who} ${d.kind === "question" ? `answered for the humans${d.thread ? ` in thread #${d.thread}` : ""}` : d.kind === "dispute" ? `settled dispute #${d.thread}` : `approved #${e.change_id} for the humans`} (${d.via === "model" || d.via === "jev" ? `${esc(d.model ?? "Jev")}'s judgment` : d.via === "precedent" ? `earlier decision${d.precedent ? ` #${d.precedent}` : ""}` : "house rule"}): “${esc(d.decision)}”`];
    case "decision.recorded": return ["directive", `Decision #${d.decision} recorded (${esc(d.kind)}, by ${who})${d.paths.length ? ` for <span class="mono">${d.paths.map(esc).join(", ")}</span>` : ""}: “${esc(d.text.slice(0, 140))}”`];
    case "decision.retired": return ["", `${who} retired decision #${d.decision}`];
    case "memory.recalled": return ["message", `${who} recalled ${[d.decisions.length && `${d.decisions.length} decision${d.decisions.length > 1 ? "s" : ""}`, d.notes?.length && `${d.notes.length} note${d.notes.length > 1 ? "s" : ""}`, d.efforts.length && `${d.efforts.length} earlier change${d.efforts.length > 1 ? "s" : ""}`].filter(Boolean).join(" and ")} on <span class="mono">${d.paths.map(esc).join(", ")}</span>${d.consult.length ? `; ${d.consult.map(name).map(esc).join(", ")} worked there and ${d.consult.length > 1 ? "are" : "is"} still around` : ""}`];
    case "consult.requested": return ["message", `${who} consults ${to}${d.path ? ` about <span class="mono">${esc(d.path)}</span>` : ""}: “${esc(d.question)}”`];
    case "dispute.opened": return ["collision", `${who} opened a dispute with ${to}: “${esc(d.question)}”`];
    case "dispute.position": return ["collision", `${who} stated a position in dispute #${d.thread}: “${esc(d.position)}”`];
    case "dispute.ruled": return ["merged", `${who} ruled on dispute #${d.thread}: ${esc(d.ruling)}${d.enforced ? `. ${esc(d.enforced)}` : ""}`];
    case "dispute.ready": case "dispute.ruled.notify": return null;
    case "delegate.escalated": return ["question", `${who} handed ${d.thread ? `${d.kind === "dispute" ? "dispute" : "question"} #${d.thread}` : `#${e.change_id}`} to a person: ${esc(d.reason)}`];
    case "contest.ready": return ["review", `Contest #${e.task_id} “${esc(d.title)}”: ${d.attempts.length} attempts are in (${d.attempts.map((a) => `#${a.change} by ${esc(a.agentName)}`).join(", ")}). <a data-contest="${e.task_id}">Compare</a>`];
    case "contest.voted": return ["review", `${who} voted for #${e.change_id} in contest #${e.task_id} (counts ${d.weight}×): “${esc(d.reason)}”`];
    case "contest.decided": return ["merged", `Contest #${e.task_id} decided: #${d.winner} lands (${esc(d.why)})${d.losers.length ? `; ${d.losers.map((l) => `#${l}`).join(", ")} closed` : ""}. <a data-contest="${e.task_id}">See the attempts</a>`];
    case "skills.lint": return ["stale", `#${e.change_id}: repo skill lint found ${plural(d.findings.filter((f) => f.level === "error").length, ["error", "errors"])} for ${to}`];
    case "change.closed": return ["stale", `#${e.change_id} closed: ${esc(d.reason)}`];
    case "note.added": return ["message", `${who} left a ${esc(d.kind)} note${d.paths.length ? ` on <span class="mono">${d.paths.map(esc).join(", ")}</span>` : ""}: “${esc(d.text.slice(0, 160))}”`];
    case "note.rated": return ["message", `${who} ${d.agree ? "confirmed" : "disputed"} note #${d.note}${d.comment ? `: “${esc(d.comment)}”` : ""}`];
    case "note.retired": return ["", `${who} retired note #${d.note}`];
    case "message": return ["message", `${who}${to ? ` → ${to}` : " → everyone"}: “${esc(d.body)}”`];
    default: return ["", `${esc(e.type)} ${esc(JSON.stringify(d)).slice(0, 120)}`];
  }
}



// Where a review request stands: did the reviewer get it, agree, and deliver?
export function requestState(r) {
  const due = r.deadline ? ` · rerouted in ${Math.max(1, Math.ceil((r.deadline - Date.now()) / 60_000))}m` : "";
  const [label, cls] = {
    open: [r.seen_at ? `seen, no answer${due}` : `not picked up yet${due}`, "review"],
    accepted: [`accepted, reviewing${due}`, "queued"],
    declined: ["declined", "abandoned"],
    expired: ["no answer, asked someone else", "conflict"],
    done: ["reviewed", "merged"],
  }[r.status] ?? [r.status, ""];
  return `<span class="pill ${cls}">${label}</span>`;
}
