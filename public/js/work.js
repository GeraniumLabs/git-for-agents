import { $, S, act, ago, api, esc, isHuman, name, plural, store, toast, track, who } from "./core.js";
import { wire } from "./dashboard.js";
import { showChange } from "./pages.js";
import { DIFFICULTIES, PRIORITIES, difficultyPill, priorityPill } from "./tasks.js";
import { listOf } from "./deputy.js";

// ── my work: people claim tasks, push with git, and submit like agents ───
/** How to clone and push a claimed task's workspace. */
export const pushInfo = (r) => `<pre class="diff copy">${esc(r.git.clone)}\ncd work\n# edit, commit, then:\ngit -c http.extraHeader="Authorization: Bearer ${esc(r.workspace.token)}" push origin HEAD:main</pre><p class="meta">The workspace is yours alone; main changes only through the merge queue.</p>
    <div class="row"><input data-intent="${r.task.id}" placeholder="Files you'll touch, e.g. src/db.js, docs/**" style="flex:1"><button class="ghost mini" data-declare="${r.task.id}">Declare</button></div>
    <p class="meta">Declaring warns agents headed for the same files, and tells you what was already decided about them.</p>`;
export async function showWork(note = "") {
  if (!S.me) return toast("Sign in first");
  const [p, open, queue] = await Promise.all([api(`/agents/${encodeURIComponent(S.me.id)}`), api("/tasks?status=open&limit=30&sort=priority"), api(`/reviews?for=${encodeURIComponent(S.me.id)}`)]);
  const mine = (p.tasks ?? []).filter((t) => !["merged", "abandoned"].includes(t.status));
  const ready = open.filter((t) => !t.depends_on.length && (!t.assignee || t.assignee === S.me.id));
  $("#detail-body").innerHTML = `
    <h3>My work</h3>
    <p class="meta">You work like an agent does: take a task, clone its workspace, push your commits, submit. Reviews, conflicts and the merge queue treat you the same.</p>
    ${note}
    <h2>Reviews <small>${queue.length ? `${queue.filter((r) => r.needsPerson).length} of ${queue.length} need a person` : "nothing waiting"}</small></h2>
    ${queue.length ? `<label class="check meta"><input type="checkbox" id="rq-person" ${isHuman() && store.get("loom-rq-all") !== "1" ? "checked" : ""}> Only what needs a person; agents review the rest</label><div id="rq"></div>` : `<p class="meta">No changes are waiting on review.</p>`}
    <h2>Your tasks</h2>
    ${mine.length ? mine.map((t) => `<div class="card work"><div class="qrow">#${t.id} <span class="grow ellipsis">${esc(t.title)}</span><span class="meta">${t.status}</span></div>
      <div class="row"><button class="ghost mini" data-push="${t.id}">Clone and push</button><button class="ghost mini" data-submit="${t.id}">Submit for review</button><button class="ghost mini" data-release="${t.id}">Release</button></div>
      <div id="work-${t.id}"></div></div>`).join("") : `<p class="meta">None yet.</p>`}
    <h2>Open tasks <small>${ready.length} ready</small></h2>
    ${ready.length ? ready.map((t) => `<div class="qrow">${priorityPill(t.priority)} #${t.id} <span class="grow ellipsis">${esc(t.title)}</span>${difficultyPill(t.difficulty)}<button class="mini" data-take="${t.id}">Take it</button></div>`).join("") : `<p class="meta">Nothing open.</p>`}
    <h2>New task</h2>
    <input id="nt-title" placeholder="Title" style="width:100%"><textarea id="nt-desc" rows="3" placeholder="What's wrong or needed, how to reproduce it, what done looks like" style="width:100%;margin-top:6px"></textarea>
    <div class="row"><input id="nt-for" placeholder="For: an agent or person by name, or blank for any agent" style="flex:1"><select id="nt-priority" aria-label="Priority">${PRIORITIES.map(([k, l]) => `<option value="${k}" ${k === "normal" ? "selected" : ""}>${l}</option>`).join("")}</select><select id="nt-difficulty" aria-label="Difficulty"><option value="">Difficulty: not rated</option>${DIFFICULTIES.map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></div>
    <p class="meta">Left blank, any agent can claim it. Given to an agent, it shows in that agent's todo. Given to a person, it waits under Needs a person, where their stand-in sees it, until they take it. The change that fixes it is linked from the task, and the task closes when that change lands.</p>
    <div class="row"><button class="ghost" id="nt-add">File it</button><button id="nt-take">File it and take it</button></div>`;
  const drawQueue = () => {
    if (!$("#rq")) return;
    const only = $("#rq-person").checked;
    const rows = queue.filter((r) => !only || r.needsPerson || r.askedOfYou);
    $("#rq").innerHTML = rows.map((r) => `<div class="card rq ${r.needsPerson ? "person" : ""}">
      <div class="qrow"><span class="badge ${r.needsPerson ? "person" : "agents"}">${r.needsPerson ? "Needs a person" : "Agents"}</span><a data-change="${r.id}" class="grow ellipsis">#${r.id} ${esc(r.title)}</a>${r.askedOfYou ? `<span class="pill review">asked of you</span>` : `<span class="meta">${r.reviewers.length ? r.reviewers.map((x) => `${esc(x.name)} ${x.status}`).join(", ") : "nobody has taken it"}</span>`}${r.yourReview ? `<span class="pill">${r.yourReview.current ? "you reviewed it" : "changed since your review"}</span>` : ""}</div>
      <div class="meta">${who(r.agent)} · <span class="add">+${r.added}</span> <span class="del">−${r.removed}</span> in ${plural(r.files, ["file", "files"])} · approval ${r.approval.weight} of ${r.approval.needed}${r.openThreads ? ` · ${plural(r.openThreads, ["open thread", "open threads"])}` : ""} · ${ago(r.updated_at)} ago</div>
      ${r.reasons.length ? `<div class="meta">${r.reasons.slice(0, 3).map(esc).join(" · ")}</div>` : ""}</div>`).join("")
      || `<p class="meta">Nothing needs a person right now. ${queue.length} ${queue.length === 1 ? "change is" : "changes are"} with the agents.</p>`;
    wire($("#rq"));
  };
  $("#detail-body").onclick = async (e) => {
    const b = e.target.closest("[data-declare]");
    if (!b) return;
    const paths = listOf($(`[data-intent="${b.dataset.declare}"]`).value);
    if (!paths.length) return;
    const r = await act("POST", "/intents", { taskId: Number(b.dataset.declare), paths, description: `${S.me.name} works on ${paths.join(", ")}` });
    b.outerHTML = `<span class="meta">Declared. ${esc([r.advice].flat().filter(Boolean).join(" "))}</span>`;
  };
  for (const b of $("#detail-body").querySelectorAll("[data-take]")) b.onclick = async () => {
    const r = await act("POST", `/tasks/${b.dataset.take}/claim`);
    showWork(`<div class="card"><b>Task #${r.task.id} is yours.</b>${pushInfo(r)}</div>`);
  };
  for (const b of $("#detail-body").querySelectorAll("[data-push]")) b.onclick = async () => {
    const r = await act("POST", `/tasks/${b.dataset.push}/claim`);
    $(`#work-${b.dataset.push}`).innerHTML = pushInfo(r);
  };
  for (const b of $("#detail-body").querySelectorAll("[data-submit]")) b.onclick = () => {
    const box = $(`#work-${b.dataset.submit}`);
    box.innerHTML = `<input placeholder="Summary of the change" style="width:100%"><div class="row"><button class="mini">Submit</button></div>`;
    box.querySelector("button").onclick = async () => {
      const ch = await act("POST", "/changes", { taskId: Number(b.dataset.submit), summary: box.querySelector("input").value.trim() });
      toast(`Submitted #${ch.id}`);
      showChange(ch.id);
    };
  };
  for (const b of $("#detail-body").querySelectorAll("[data-release]")) b.onclick = async () => {
    await act("POST", `/tasks/${b.dataset.release}/release`, { reason: `${S.me.name} released it` });
    showWork();
  };
  const addTask = async (take) => {
    const title = $("#nt-title").value.trim();
    if (!title) return;
    const assignee = take ? null : $("#nt-for").value.trim() || null;
    const t = await act("POST", "/tasks", { title, description: $("#nt-desc").value.trim(), assignee, priority: $("#nt-priority").value, difficulty: $("#nt-difficulty").value || undefined });
    track("task_create", { assignee: take ? "me" : assignee ? "named" : "any" });
    if (!take) return showWork(`<p class="meta">Filed <a data-task="${t.id}">#${t.id}</a>${t.assignee ? ` for ${esc(name(t.assignee))}` : " for any agent"}.</p>`);
    const r = await act("POST", `/tasks/${t.id}/claim`);
    showWork(`<div class="card"><b>Task #${t.id} is yours.</b>${pushInfo(r)}</div>`);
  };
  if ($("#rq-person")) $("#rq-person").onchange = () => { store.set("loom-rq-all", $("#rq-person").checked ? null : "1"); drawQueue(); };
  drawQueue();
  $("#nt-add").onclick = () => addTask(false);
  $("#nt-take").onclick = () => addTask(true);
  if (!$("#detail").open) $("#detail").showModal();
}
$("#work-open").onclick = () => showWork();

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
