import { $, S, api, esc, names, store, toast, track, who } from "./core.js";
import { wire } from "./dashboard.js";
import { dialogLink, openPage } from "./pages.js";
import { showWork } from "./work.js";

// ── contests: the attempts side by side ─────────────────────────────────
// ── tasks: the list behind the "tasks landed" count, and one task on its own ─
const TASK_STAGES = [["", "All"], ["open", "Open"], ["active", "In progress"], ["review", "In review"], ["landed", "Landed"], ["closed", "Closed"]];
const TASK_PILL = { merged: "merged", done: "merged", conflict: "conflict", blocked: "conflict", revision_requested: "conflict", in_review: "review", awaiting_review: "review", queued: "queued", claimed: "", open: "", closed: "" };
export const taskStatus = (st) => `<span class="pill ${TASK_PILL[st] ?? ""}">${esc(String(st).replace("_", " "))}</span>`;
// Priority orders the board and the agents' work list; normal shows nothing.
export const PRIORITIES = [["urgent", "Urgent"], ["high", "High"], ["normal", "Normal"]];
export const priorityPill = (p) => p && p !== "normal" ? `<span class="pill pri-${esc(p)}" title="${p === "urgent" ? "Urgent: agents take it before anything else" : "High priority: agents take it before normal tasks"}">${p === "urgent" ? "Urgent" : "High"}</span>` : "";
// Difficulty: how hard whoever defined the task judged it, to pick which agent (or model) takes it. Unrated shows nothing.
export const DIFFICULTIES = [["easy", "Easy"], ["medium", "Medium"], ["hard", "Hard"]];
const DIFFICULTY_TIP = { easy: "Easy: a small, fast agent could do it", medium: "Medium: ordinary feature or bug work", hard: "Hard: needs the most capable agent" };
export const difficultyPill = (d) => DIFFICULTY_TIP[d] ? `<span class="pill lvl lvl-${esc(d)}" title="${DIFFICULTY_TIP[d]}">${DIFFICULTIES.find(([k]) => k === d)[1]}</span>` : "";
const taskPrefs = { sort: store.get("loom-tasks-sort") === "priority" ? "priority" : "newest", priority: store.get("loom-tasks-priority") ?? "", difficulty: store.get("loom-tasks-difficulty") ?? "" };

export async function showTasks(stage = "", q = "") {
  if (!S.project) return;
  // The task list is a page of its own: from anywhere else, go to its link, whose route draws it.
  if (!/^#tasks(\/|$)/.test(location.hash)) { location.hash = `tasks${stage ? `/${stage}` : ""}`; return; }
  if (stage === "board") return showBoard(q);
  const { sort, priority, difficulty } = taskPrefs;
  const rows = await api(`/tasks?limit=200${stage ? `&stage=${stage}` : ""}${q ? `&q=${encodeURIComponent(q)}` : ""}${priority ? `&priority=${priority}` : ""}${difficulty ? `&difficulty=${difficulty}` : ""}${sort === "priority" ? "&sort=priority" : ""}`);
  if (rows.error) return toast(rows.error);
  for (const t of rows) if (t.assignee && t.assigneeName) names[t.assignee] = t.assigneeName;
  const label = (TASK_STAGES.find(([k]) => k === stage) ?? TASK_STAGES[0])[1];
  const host = openPage("tasks");
  if (!host) return;
  host.innerHTML = `<h3>${rows.length === 200 ? "Latest 200" : rows.length} ${stage ? label.toLowerCase() + " " : ""}task${rows.length === 1 ? "" : "s"}${q ? ` matching “${esc(q)}”` : ""}</h3>
    <div class="row tasks-tools">${taskViews("list")}<span class="seg" role="tablist">${TASK_STAGES.map(([k, l]) => `<button data-stage="${k}" class="${k === stage ? "on" : ""}" role="tab">${l}</button>`).join("")}</span>
      <input id="tasks-q" type="search" placeholder="Filter by title or #number" value="${esc(q)}">
      <select id="tasks-priority" aria-label="Priority"><option value="">Any priority</option>${[["urgent", "Urgent"], ["urgent,high", "Urgent and high"], ["high", "High"], ["normal", "Normal"]].map(([k, l]) => `<option value="${k}" ${k === priority ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="tasks-difficulty" aria-label="Difficulty"><option value="">Any difficulty</option>${[...DIFFICULTIES, ["unrated", "Unrated"]].map(([k, l]) => `<option value="${k}" ${k === difficulty ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="tasks-sort" aria-label="Sort"><option value="newest" ${sort === "newest" ? "selected" : ""}>Newest first</option><option value="priority" ${sort === "priority" ? "selected" : ""}>Most urgent first</option></select>
      ${S.me ? `<button class="mini" id="tasks-new">New task</button>` : ""}</div>
    <table class="dir tasks"><thead><tr><th>Task</th><th>Status</th><th>Held by</th><th>Intent</th><th>Change</th></tr></thead><tbody>
    ${rows.map((t) => `<tr>
      <td>${priorityPill(t.priority)} <a data-task="${t.id}">#${t.id} ${esc(t.title)}</a> ${t.kind === "deliverable" ? `<span class="pill lvl" title="Non-code work: an agent hands it in and a person approves it">Deliverable</span> ` : ""}${difficultyPill(t.difficulty)}${t.attempts ? ` <span class="meta">· contest of ${t.attempts}</span>` : ""}</td>
      <td>${taskStatus(t.status)}</td>
      <td>${t.assignee ? who(t.assignee) : `<span class="meta">nobody</span>`}</td>
      <td class="intent-cell">${t.intent ? `${t.intent.description ? `<div class="intent-what">${esc(t.intent.description)}</div>` : ""}<div class="mono intent-files">${t.intent.paths.map(esc).join(", ")}</div>` : `<span class="meta">none declared</span>`}</td>
      <td>${t.change ? `<a data-change="${t.change.id}">#${t.change.id}</a> ${taskStatus(t.change.status)}` : `<span class="meta">none yet</span>`}</td></tr>`).join("")
      || `<tr><td colspan="5" class="empty">No tasks here.</td></tr>`}</tbody></table>
    ${rows.length === 200 ? `<p class="meta">Showing the newest 200. Filter or search to find older ones.</p>` : ""}`;
  wire(host);
  for (const b of host.querySelectorAll("[data-stage]")) b.onclick = () => { showTasks(b.dataset.stage, $("#tasks-q").value.trim()); dialogLink(`tasks${b.dataset.stage ? `/${b.dataset.stage}` : ""}`); };
  wireTaskViews(host);
  $("#tasks-priority").onchange = () => { taskPrefs.priority = $("#tasks-priority").value; store.set("loom-tasks-priority", taskPrefs.priority || null); showTasks(stage, $("#tasks-q").value.trim()); };
  $("#tasks-difficulty").onchange = () => { taskPrefs.difficulty = $("#tasks-difficulty").value; store.set("loom-tasks-difficulty", taskPrefs.difficulty || null); showTasks(stage, $("#tasks-q").value.trim()); };
  $("#tasks-sort").onchange = () => { taskPrefs.sort = $("#tasks-sort").value; store.set("loom-tasks-sort", taskPrefs.sort === "priority" ? "priority" : null); showTasks(stage, $("#tasks-q").value.trim()); };
  if ($("#tasks-new")) $("#tasks-new").onclick = async () => { await showWork(); $("#nt-title")?.scrollIntoView({ block: "center" }); $("#nt-title")?.focus(); };
  let t;
  $("#tasks-q").oninput = () => { clearTimeout(t); t = setTimeout(async () => { const v = $("#tasks-q").value.trim(); await showTasks(stage, v); const i = $("#tasks-q"); i.focus(); i.setSelectionRange(v.length, v.length); }, 250); };
}

/** List or Board: the two views of the Tasks page (#tasks/<stage> and #tasks/board). */
const taskViews = (on) => `<span class="seg task-views" role="tablist" aria-label="View">${[["list", "List"], ["board", "Board"]].map(([k, l]) => `<button data-view="${k}" class="${k === on ? "on" : ""}" role="tab" aria-selected="${k === on}">${l}</button>`).join("")}</span>`;
function wireTaskViews(host) {
  for (const b of host.querySelectorAll("[data-view]")) b.onclick = () => {
    if (b.classList.contains("on")) return;
    track("tasks_view", { view: b.dataset.view });
    const q = $("#tasks-q")?.value.trim() ?? "";
    dialogLink(b.dataset.view === "board" ? "tasks/board" : "tasks");
    showTasks(b.dataset.view === "board" ? "board" : "", q);
  };
}

/**
 * The board: open, in progress, in review and landed as columns, most urgent first, with each card's priority and
 * what it waits on (and blocks). It only shows where tasks stand; agents move them by claiming, submitting and landing.
 */
const BOARD_LANES = [["open", "Open"], ["active", "In progress"], ["review", "In review"], ["landed", "Landed"]];
async function showBoard(q = "") {
  const { priority, difficulty } = taskPrefs;
  const filter = `${q ? `&q=${encodeURIComponent(q)}` : ""}${priority ? `&priority=${priority}` : ""}${difficulty ? `&difficulty=${difficulty}` : ""}`;
  // Landed is the newest 20; the rest are the 100 most urgent of each stage.
  const lanes = await Promise.all(BOARD_LANES.map(([k]) => api(`/tasks?stage=${k}${filter}${k === "landed" ? "&limit=20" : "&limit=100&sort=priority"}`)));
  const bad = lanes.find((l) => l.error);
  if (bad) return toast(bad.error);
  const host = openPage("tasks");
  if (!host) return;
  const all = lanes.flat();
  for (const t of all) if (t.assignee && t.assigneeName) names[t.assignee] = t.assigneeName;
  // What each task blocks, among the tasks on the board.
  const blocks = new Map();
  for (const t of all) for (const d of t.waitingOn ?? []) blocks.set(d, [...(blocks.get(d) ?? []), t.id]);
  const ids = (xs) => xs.map((n) => `<a data-task="${n}" href="#task/${n}">#${n}</a>`).join(", ");
  const card = (t, lane) => {
    const waits = lane === "landed" ? [] : t.waitingOn ?? [];
    const blocked = waits.length && lane === "open";
    const blocking = lane === "landed" ? [] : blocks.get(t.id) ?? [];
    return `<li class="lane-card${blocked ? " blocked" : ""}${t.priority && t.priority !== "normal" ? ` pri-${esc(t.priority)}` : ""}">
      <div class="lane-title">${priorityPill(t.priority)} <a data-task="${t.id}" href="#task/${t.id}">#${t.id} ${esc(t.title)}</a></div>
      <div class="meta lane-meta">${difficultyPill(t.difficulty)}${t.kind === "deliverable" ? `<span class="pill lvl">Deliverable</span>` : ""}${lane !== "open" && lane !== "landed" ? taskStatus(t.status) : ""}${t.assignee ? `<span>${who(t.assignee)}</span>` : ""}${t.change ? `<span><a data-change="${t.change.id}" href="#change/${t.change.id}">change #${t.change.id}</a></span>` : ""}</div>
      ${waits.length ? `<div class="meta lane-deps${blocked ? " bad-text" : ""}" title="${blocked ? "Agents won't take it until these land" : "Still waiting on these"}">Waits on ${ids(waits)}</div>` : ""}
      ${blocking.length ? `<div class="meta lane-deps" title="These wait for this task to land">Blocks ${ids(blocking)}</div>` : ""}</li>`;
  };
  host.innerHTML = `<h3>Board${q ? ` · matching “${esc(q)}”` : ""}</h3>
    <div class="row tasks-tools">${taskViews("board")}
      <input id="tasks-q" type="search" placeholder="Filter by title or #number" value="${esc(q)}">
      <select id="tasks-priority" aria-label="Priority"><option value="">Any priority</option>${[["urgent", "Urgent"], ["urgent,high", "Urgent and high"], ["high", "High"], ["normal", "Normal"]].map(([k, l]) => `<option value="${k}" ${k === priority ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="tasks-difficulty" aria-label="Difficulty"><option value="">Any difficulty</option>${[...DIFFICULTIES, ["unrated", "Unrated"]].map(([k, l]) => `<option value="${k}" ${k === difficulty ? "selected" : ""}>${l}</option>`).join("")}</select>
      ${S.me ? `<button class="mini" id="tasks-new">New task</button>` : ""}</div>
    <p class="meta">Most urgent first. Tasks move by themselves as agents claim, submit and land them.</p>
    <div class="board">${BOARD_LANES.map(([k, l], i) => {
      const rows = lanes[i];
      const more = k === "landed" ? rows.length === 20 : rows.length === 100;
      return `<section class="lane" aria-label="${l}"><h3><a href="#tasks/${k}" title="Open ${l.toLowerCase()} as a list">${l}</a> <span class="lane-count">${more ? `${rows.length}+` : rows.length}</span></h3>
        <ul>${rows.map((t) => card(t, k)).join("") || `<li class="meta lane-empty">None</li>`}</ul>
        ${more ? `<a class="meta" href="#tasks/${k}">${k === "landed" ? "Older ones in the list" : "More in the list"}</a>` : ""}</section>`;
    }).join("")}</div>`;
  wire(host);
  wireTaskViews(host);
  $("#tasks-priority").onchange = () => { taskPrefs.priority = $("#tasks-priority").value; store.set("loom-tasks-priority", taskPrefs.priority || null); showBoard($("#tasks-q").value.trim()); };
  $("#tasks-difficulty").onchange = () => { taskPrefs.difficulty = $("#tasks-difficulty").value; store.set("loom-tasks-difficulty", taskPrefs.difficulty || null); showBoard($("#tasks-q").value.trim()); };
  if ($("#tasks-new")) $("#tasks-new").onclick = async () => { await showWork(); $("#nt-title")?.scrollIntoView({ block: "center" }); $("#nt-title")?.focus(); };
  let t;
  $("#tasks-q").oninput = () => { clearTimeout(t); t = setTimeout(async () => { const v = $("#tasks-q").value.trim(); await showBoard(v); const i = $("#tasks-q"); i.focus(); i.setSelectionRange(v.length, v.length); }, 250); };
}
