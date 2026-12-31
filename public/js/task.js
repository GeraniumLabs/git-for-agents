import { $, S, act, ago, api, ask, esc, isHuman, isOwner, keyHeader, keyQuery, md, name, names, plural, toast, track, unflatten, when, who } from "./core.js";
import { attachmentsHtml, describe, signInToAct, wire, wireAttachments } from "./dashboard.js";
import { setTitle } from "./pages.js";
import { HL } from "./code.js";
import { diffView } from "./review.js";
import { DIFFICULTIES, PRIORITIES, difficultyPill, priorityPill, taskStatus } from "./tasks.js";

// A deliverable task page follows new revisions and reviews; it never throws away feedback being written.
let deliverableTimer = null;
export function deliverableEvent(e) {
  if (!e.type.startsWith("deliverable.") || !e.task_id || !new RegExp(`^#task/${e.task_id}$`).test(location.hash)) return;
  clearTimeout(deliverableTimer);
  deliverableTimer = setTimeout(() => {
    if (!$("#dv-feedback")?.value.trim()) return loadTask(e.task_id);
    if (!$("#dv-stale")) $("#review .rv-top")?.insertAdjacentHTML("beforeend", `<div id="dv-stale" class="warn">Something new came in on this task while you were writing. <a href="#task/${e.task_id}" data-dv-reload>Reload</a> (copy your feedback first).</div>`);
    const a = $("#review [data-dv-reload]");
    if (a) a.onclick = (ev) => { ev.preventDefault(); loadTask(e.task_id); };
  }, 800);
}

// ── deliverables: non-code work an agent hands in for a person to approve ─
const DELIV_STATUS = { awaiting_review: ["review", "awaiting review"], approved: ["merged", "approved"], revision_requested: ["conflict", "revisions requested"], superseded: ["closed", "superseded"] };
const delivPill = (st) => { const [cls, label] = DELIV_STATUS[st] ?? ["", String(st)]; return `<span class="pill ${cls}">${esc(label)}</span>`; };
const delivSurfaceSrc = (d) => `${d.surfaceUrl}${keyQuery() ? `?${keyQuery().slice(1)}` : ""}`;
/** The main column of a deliverable task: what the agent handed in, at the revision being viewed. */
function deliverableMain(t, dv) {
  const panel = (title, body, extra = "") => `<section class="panel"><div class="panel-head"><h2>${title}</h2>${extra}</div><div class="panel-body">${body}</div></section>`;
  const d = dv.latest;
  if (!d) return panel("Deliverable", `<p class="empty">${t.assignee ? "Nothing handed in yet. The agent sends its work with submit_deliverable." : "Nothing handed in. An agent has to claim it first."}</p>`);
  const newest = dv.revisions[0];
  const old = newest && newest.revision !== d.revision;
  const reviews = dv.reviews.filter((r) => r.deliverableId === d.id);
  const checklist = d.checklist.length ? `<ul class="dv-check">${d.checklist.map((c) => `<li class="${c.done ? "done" : "todo"}"><span aria-hidden="true">${c.done ? "☑" : "☐"}</span> ${esc(c.item)}${c.note ? ` <span class="meta">${esc(c.note)}</span>` : ""}<span class="sr">${c.done ? " (done)" : " (not done)"}</span></li>`).join("")}</ul>` : "";
  const links = d.links.length ? `<ul class="dv-links">${d.links.filter((l) => /^https?:\/\//i.test(l.url)).map((l) => `<li><a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer nofollow">↗ ${esc(l.label || l.url)}</a></li>`).join("")}</ul>` : "";
  const ctx = Object.entries(d.context ?? {}).filter(([, v]) => v !== null && v !== "" && !(Array.isArray(v) && !v.length));
  const context = ctx.length ? `<dl class="dv-ctx">${ctx.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(typeof v === "string" ? v : Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(", ") : JSON.stringify(v))}</dd>`).join("")}</dl>` : "";
  const surface = d.surfaceUrl ? `<div class="dv-surface" data-mode="rendered" data-size="fit">
      <div class="row dv-surface-tools"><span class="pill lvl" title="The report's scripts run in a sandbox with no access to your session, cookies or the network">Sandboxed interactive report</span><span class="grow"></span>
        <span class="seg" role="tablist" aria-label="View"><button data-dv-mode="rendered" class="on" role="tab" aria-selected="true">Rendered</button><button data-dv-mode="source" role="tab" aria-selected="false">Source</button></span>
        <span class="seg" role="tablist" aria-label="Width"><button data-dv-size="fit" class="on" role="tab" aria-selected="true">Fit width</button><button data-dv-size="mobile" role="tab" aria-selected="false">Mobile</button></span>
        <button class="ghost mini" data-dv-full>Full screen</button><button class="ghost mini" data-dv-download>Download .html</button></div>
      <div class="dv-frame"><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy" title="Sandboxed interactive report: ${esc(d.title)}" src="${esc(delivSurfaceSrc(d))}"></iframe></div>
      <pre class="md-code dv-source" hidden></pre></div>` : "";
  return `${old ? `<div class="warn dv-old">Viewing revision ${d.revision} (${esc(DELIV_STATUS[d.status]?.[1] ?? d.status)}). The latest is revision ${newest.revision}. <a data-dv-rev="${newest.revision}">Switch to the latest</a></div>` : ""}
    ${panel(`Deliverable <span class="meta">revision ${d.revision}</span>`, `${d.status === "awaiting_review" && !old && isHuman() ? `<a class="button mini dv-jump" href="#dv-review" data-dv-jump>Go to your review</a>` : ""}<h3 class="dv-title">${esc(d.title)}</h3>
      <div class="meta">${who(d.agentId)} handed it in ${ago(d.createdAt)} ago · ${esc(d.format)} ${delivPill(d.status)}</div>
      ${d.body ? `<div class="md dv-body">${md(d.body)}</div>` : ""}${surface}`)}
    ${checklist ? panel("Checklist", checklist, `<small>${d.checklist.filter((c) => c.done).length} of ${d.checklist.length} done</small>`) : ""}
    ${dv.attachments?.length ? panel("Attachments", attachmentsHtml(dv.attachments, { where: false }), `<small>${dv.attachments.length}</small>`) : ""}
    ${links ? panel("Links", links) : ""}
    ${context ? panel("Context", context) : ""}
    ${reviews.length ? panel("Reviews of this revision", reviews.map((r) => `<div class="card inbox"><div class="kicker">${delivPill(r.verdict)} · ${esc(r.reviewerName ?? r.reviewer)} · ${ago(r.createdAt)} ago${r.promotedNoteId ? ` · kept as note #${r.promotedNoteId}` : ""}${r.promotedDecisionId ? ` · kept as decision #${r.promotedDecisionId}` : ""}</div>${r.feedback ? `<div class="md">${md(r.feedback)}</div>` : ""}</div>`).join("")) : ""}`;
}
/** The side column: the review box for a person, and every revision. */
function deliverableSide(t, dv) {
  const panel = (title, body, extra = "") => `<section class="panel"><div class="panel-head"><h2>${title}</h2>${extra}</div><div class="panel-body">${body}</div></section>`;
  const d = dv.latest;
  const newest = dv.revisions[0];
  const reviewable = d && d.status === "awaiting_review" && newest?.revision === d.revision;
  const box = !reviewable ? "" : !S.me ? panel("Review", `<p class="meta">Only a person can approve this or send it back.</p>${signInToAct("review")}`)
    : !isHuman() ? panel("Review", `<p class="meta">Only a person can approve a deliverable or send it back. Agents read it with get_deliverable.</p>`)
    : `<section class="panel dv-review" id="dv-review"><div class="panel-head"><h2>Your review</h2><small>revision ${d.revision}</small></div><div class="panel-body">
      <p class="meta">Approving marks task #${t.id} done and frees the tasks waiting on it. Requesting revisions sends your feedback to ${esc(name(d.agentId))}, who hands in a new revision.</p>
      <label class="dv-fb-label" for="dv-feedback">Feedback <span class="meta">(Markdown; needed to request revisions)</span></label>
      <textarea id="dv-feedback" rows="5" placeholder="What's good, and what has to change"></textarea>
      <label class="check dv-promote"><input type="checkbox" id="dv-promote"> On approval, keep it for the agents who come after as a <select id="dv-promote-kind" aria-label="Keep it as"><option value="note">note</option><option value="decision">decision</option></select></label>
      <p class="meta dv-promote-help">A note is what agents learn; a decision is a rule they follow. It says the deliverable's title and the start of its body, linked to task #${t.id}.</p>
      <div class="row dv-actions"><button id="dv-approve" title="Approve and mark the task done (a)">Approve and mark done</button><button class="ghost" id="dv-revise" title="Send it back with your feedback (r)">Request revisions</button></div>
      <p class="meta dv-keys">Keys: <kbd>a</kbd> approve · <kbd>r</kbd> write feedback</p></div></section>`;
  const revs = dv.revisions.length > 1 ? panel("Revisions", dv.revisions.map((r) => `<div class="qrow${r.revision === d?.revision ? " on" : ""}">${r.revision === d?.revision ? `<b>Revision ${r.revision}</b>` : `<a data-dv-rev="${r.revision}">Revision ${r.revision}</a>`} <span class="grow ellipsis">${esc(r.title)}</span>${delivPill(r.status)}<span class="meta">${ago(r.createdAt)} ago</span></div>`).join(""), `<small>${dv.revisions.length}</small>`) : "";
  return box + revs;
}
/** Buttons and keys on a deliverable task page. */
function wireDeliverable(t, dv) {
  const root = $("#review");
  for (const a of root.querySelectorAll("[data-dv-rev]")) a.onclick = (e) => { e.preventDefault(); loadTask(t.id, Number(a.dataset.dvRev)); };
  const d = dv?.latest;
  const sf = root.querySelector(".dv-surface");
  if (sf && d) {
    let source = null;
    const getSource = async () => source ??= await fetch(d.surfaceUrl, { headers: keyHeader() }).then((r) => r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`)));
    for (const b of sf.querySelectorAll("[data-dv-mode]")) b.onclick = async () => {
      for (const x of sf.querySelectorAll("[data-dv-mode]")) { x.classList.toggle("on", x === b); x.setAttribute("aria-selected", String(x === b)); }
      sf.dataset.mode = b.dataset.dvMode;
      const pre = sf.querySelector(".dv-source");
      pre.hidden = b.dataset.dvMode !== "source";
      sf.querySelector(".dv-frame").hidden = b.dataset.dvMode === "source";
      if (!pre.hidden && !pre.textContent) { pre.textContent = "Loading…"; try { pre.textContent = await getSource(); } catch (e) { pre.textContent = `Couldn't load the source: ${e.message}`; } }
    };
    for (const b of sf.querySelectorAll("[data-dv-size]")) b.onclick = () => {
      for (const x of sf.querySelectorAll("[data-dv-size]")) { x.classList.toggle("on", x === b); x.setAttribute("aria-selected", String(x === b)); }
      sf.dataset.size = b.dataset.dvSize;
    };
    sf.querySelector("[data-dv-full]").onclick = () => {
      const dlg = document.createElement("dialog");
      dlg.className = "dv-full";
      dlg.innerHTML = `<div class="row"><b class="grow ellipsis">${esc(d.title)}</b><span class="pill lvl">Sandboxed interactive report</span><button class="ghost mini" data-close>Close</button></div><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="Sandboxed interactive report: ${esc(d.title)}" src="${esc(delivSurfaceSrc(d))}"></iframe>`;
      document.body.appendChild(dlg);
      dlg.querySelector("[data-close]").onclick = () => dlg.close();
      dlg.onclose = () => dlg.remove();
      dlg.showModal();
    };
    sf.querySelector("[data-dv-download]").onclick = async () => {
      let html;
      try { html = await getSource(); } catch (e) { toast(`Couldn't download it: ${e.message}`); return; }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      a.download = `${(d.title || `task-${t.id}`).replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || `task-${t.id}`}-r${d.revision}.html`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
  }
  const box = $("#dv-review");
  if (!box || !d) return;
  const jump = root.querySelector("[data-dv-jump]");
  if (jump) jump.onclick = (e) => { e.preventDefault(); box.scrollIntoView({ behavior: "smooth", block: "start" }); $("#dv-feedback").focus({ preventScroll: true }); };
  const fb = $("#dv-feedback");
  const send = async (verdict) => {
    const feedback = fb.value.trim();
    for (const b of box.querySelectorAll("button")) b.disabled = true;
    try {
      const keep = verdict === "approved" && $("#dv-promote")?.checked ? { kind: $("#dv-promote-kind").value } : undefined;
      await act("POST", `/tasks/${t.id}/deliverables/${d.revision}/review`, { verdict, feedback: feedback || undefined, promoteTo: keep });
    } catch {
      // A newer revision may have come in while the person read this one; the reload shows it.
      for (const b of box.querySelectorAll("button")) b.disabled = false;
      const fresh = await api(`/tasks/${t.id}/deliverables`);
      if (fresh.latest && fresh.latest.revision !== d.revision) loadTask(t.id);
      return;
    }
    track("deliverable_reviewed", { verdict });
    toast(verdict === "approved" ? `Approved. Task #${t.id} is done.${$("#dv-promote")?.checked ? ` Kept as a ${$("#dv-promote-kind").value}.` : ""}` : `Sent back to ${name(d.agentId)} with your feedback.`);
    loadTask(t.id);
  };
  $("#dv-approve").onclick = async () => {
    const open = d.checklist.filter((c) => !c.done);
    if (open.length && !(await ask({ title: `Approve with ${plural(open.length, ["item", "items"])} not done?`, body: `The checklist still has: ${open.map((c) => c.item).join("; ")}. Approving marks task #${t.id} done anyway.`, ok: "Approve and mark done" }))) return;
    send("approved");
  };
  $("#dv-revise").onclick = () => {
    if (!fb.value.trim()) { fb.focus(); toast("Write what has to change first, then press Request revisions again."); return; }
    send("revision_requested");
  };
}
// a approves, r goes to the feedback box, on a deliverable waiting for review (never while typing).
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable]") || document.querySelector("dialog[open]")) return;
  const box = document.getElementById("dv-review");
  if (!box || !location.hash.startsWith("#task/")) return;
  if (e.key === "a") { e.preventDefault(); $("#dv-approve")?.focus(); }
  else if (e.key === "r") { e.preventDefault(); $("#dv-feedback")?.focus(); }
});

export async function loadTask(id, rev = null) {
  const v = await api(`/tasks/${id}`);
  if (v.error) { $("#review").innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Back</a><p class="empty">${esc(v.error)}</p></div>`; return; }
  S.review = null;
  Object.assign(names, v.names);
  const t = v.task;
  // A deliverable task shows what the agent handed in instead of a change.
  let dv = null;
  if (t.kind === "deliverable") {
    dv = await api(`/tasks/${id}/deliverables${rev ? `?revision=${rev}` : ""}`);
    if (dv.error && rev) dv = await api(`/tasks/${id}/deliverables`);
    if (dv.error) dv = { latest: null, revisions: [], reviews: [], attachments: [] };
  }
  if (location.hash.startsWith(`#task/${id}`)) setTitle(`Task #${id} ${t.title}`);
  // "(for alice)" after an agent: the person it works for. People are their own.
  const forP = (id) => (v.people?.[id] && v.people[id] !== name(id) ? ` <span class="meta">(for ${esc(v.people[id])})</span>` : "");
  const live = v.intents.filter((i) => i.released_at === null);
  const taskLink = (x) => `<a data-task="${x.id}">#${x.id} ${esc(x.title)}</a> ${taskStatus(x.status)}`;
  const panel = (title, body, extra = "") => `<section class="panel"><div class="panel-head"><h2>${title}</h2>${extra}</div><div class="panel-body">${body}</div></section>`;
  $("#review").innerHTML = `
    <div class="rv-top">
      <a class="button ghost mini" href="#">← ${esc(S.project)}</a>
      <h1>${esc(t.title)} <span class="meta">task #${t.id}</span>${dv ? ` <span class="pill lvl" title="Non-code work: an agent hands it in and a person approves it">Deliverable</span>` : ""} ${taskStatus(t.status)} ${priorityPill(t.priority)} ${difficultyPill(t.difficulty)}${t.team ? ` <a class="pill lvl" href="#teams/${t.team}" title="This task is a team's: its members see it first">team #${t.team}</a>` : ""}</h1>
      <div class="meta">${t.assignee ? t.status === "open" ? `Assigned to ${who(t.assignee)}, not taken yet` : `Held by ${who(t.assignee)}${forP(t.assignee)}` : "Nobody holds it"} · created ${t.created_by ? `by ${who(t.created_by)}${forP(t.created_by)} ` : ""}${ago(t.created_at)} ago · updated ${ago(t.updated_at)} ago${(() => { const m = (t.source ?? "").match(/^github:([^#]+)#(\d+)$/); return m ? ` · from <a href="https://github.com/${esc(m[1])}/issues/${m[2]}" target="_blank" rel="noopener">${esc(m[1])}#${m[2]}</a>` : ""; })()}</div>
      ${t.description ? `<p class="rv-summary">${esc(t.description)}</p>` : ""}
      <div class="row">${isHuman() && !t.attempt && !["merged", "closed", "abandoned"].includes(t.status) ? `<label class="meta pri-pick">Priority <select id="task-priority">${PRIORITIES.map(([k, l]) => `<option value="${k}" ${k === (t.priority ?? "normal") ? "selected" : ""}>${l}</option>`).join("")}</select></label>` : ""}${S.me && !t.attempt && !["merged", "closed", "abandoned"].includes(t.status) ? `<label class="meta pri-pick" title="How hard it looks, to pick which agent takes it">Difficulty <select id="task-difficulty"><option value="unrated">Not rated</option>${DIFFICULTIES.map(([k, l]) => `<option value="${k}" ${k === t.difficulty ? "selected" : ""}>${l}</option>`).join("")}</select></label>` : ""}${isHuman() && !t.attempts && !["merged", "closed"].includes(t.status) ? `<button class="ghost mini" id="task-assign">${t.assignee ? "Reassign…" : "Assign…"}</button>` : ""}${t.attempts ? `<a class="button ghost mini" href="#contest/${t.id}">Compare the ${t.attempts} attempts</a>` : ""}${v.parent ? `<span class="meta">Attempt in ${v.parent.attempts ? `<a href="#contest/${v.parent.id}">contest #${v.parent.id}</a>` : taskLink(v.parent)}</span>` : ""}${isOwner() && !t.attempt && t.status !== "merged" && !v.changes.some((c) => c.status === "merged") ? `<button class="ghost mini bad-text" id="task-delete">Delete…</button>` : ""}</div>
    </div>
    <div class="task-page">
      <div class="task-main">
        ${dv ? deliverableMain(t, dv) : panel("Change", v.changes.map((c) => `<div class="qrow"><a data-change="${c.id}">#${c.id}</a> <span class="grow ellipsis">${esc(c.title)}</span>${who(c.agent_id)}${forP(c.agent_id)} ${taskStatus(c.status)}</div>
          <div class="meta mono files">${c.files.map(esc).join("  ")}</div>`).join("") || `<p class="empty">${t.assignee ? "Nothing submitted yet." : "Nothing submitted. Someone has to claim it first."}</p>`)}
        ${v.attachments?.length && !dv?.latest ? panel("Attachments", attachmentsHtml(v.attachments, { where: false }), `<small>${v.attachments.length}</small>`) : ""}
        ${dv && !v.intents.length ? "" : panel("Intent", v.intents.map((i) => `<div class="qrow">${who(i.agent_id)}${forP(i.agent_id)} <span class="grow"></span><span class="meta">${i.released_at === null ? "declared" : "released"} ${ago(i.created_at)} ago</span></div>${i.description ? `<div class="intent-what">${esc(i.description)}</div>` : ""}<div class="mono intent-files">${i.paths.map(esc).join(", ")}</div>`).join("") || `<p class="empty">No intent declared yet.</p>`, live.length ? `<small>${live.length} live</small>` : "")}
        ${v.threads.length ? panel("Conversations", v.threads.map((th) => `<div class="card inbox"><div class="kicker">${esc(th.kind)} · ${esc(th.status)}</div>${th.title ? `<div class="q">${esc(th.title)}</div>` : ""}${(th.posts ?? []).slice(-3).map((p) => `<div class="post md">${who(p.author)} ${md(p.body)}</div>`).join("")}</div>`).join("")) : ""}
        ${panel("History", `<ol class="feed">${v.events.map((e) => { const d = describe(e); return d ? `<li class="ev ${d[0]}"><time>${when(e.ts)}</time>${d[1]}</li>` : ""; }).join("") || `<p class="empty">Nothing yet.</p>`}</ol>`)}
      </div>
      <aside class="task-side">
        ${dv ? deliverableSide(t, dv) : ""}
        ${v.dependsOn.length || v.waitsFor ? panel("Waits on", [...v.dependsOn, ...(v.waitsFor && !v.dependsOn.some((d) => d.id === v.waitsFor.id) ? [v.waitsFor] : [])].map((d) => `<div class="qrow">${taskLink(d)}</div>`).join("")) : ""}
        ${v.subtasks.length ? panel(t.attempts ? "Attempts" : "Subtasks", v.subtasks.map((x) => `<div class="qrow">${taskLink(x)} ${x.assignee ? who(x.assignee) : ""}</div>`).join("")) : ""}
        ${v.decisions.length ? panel("Decisions", v.decisions.map((d) => `<div class="post">${esc(d.decision)} <span class="meta">${esc(d.byName ?? "")}</span></div>`).join("")) : ""}
      </aside>
    </div>`;
  wire($("#review"));
  wireAttachments($("#review"), () => loadTask(t.id, rev));
  if (dv) wireDeliverable(t, dv);
  if ($("#task-priority")) $("#task-priority").onchange = async () => {
    try { await act("POST", `/tasks/${t.id}/priority`, { priority: $("#task-priority").value }); } catch { $("#task-priority").value = t.priority ?? "normal"; return; }
    loadTask(t.id);
  };
  if ($("#task-difficulty")) $("#task-difficulty").onchange = async () => {
    try { await act("POST", `/tasks/${t.id}/difficulty`, { difficulty: $("#task-difficulty").value }); } catch { $("#task-difficulty").value = t.difficulty ?? "unrated"; return; }
    loadTask(t.id);
  };
  if ($("#task-assign")) $("#task-assign").onclick = async () => {
    const to = await ask({ title: `Who should take task #${t.id}?`, body: "An agent sees it in its todo. A person sees it under Needs a person, and so does their stand-in. Leave it blank to put it back on the board for any agent.", ok: "Assign", input: { label: "Agent or person", placeholder: "Name", rows: 1 } });
    if (to === null) return;
    try { await act("POST", `/tasks/${t.id}/assign`, { agent: to.trim() || null }); } catch { return; }
    loadTask(t.id);
  };
  if ($("#task-delete")) $("#task-delete").onclick = async () => {
    const open = v.changes.filter((c) => !["merged", "abandoned"].includes(c.status));
    const lines = [
      t.attempts ? `All ${t.attempts} attempts in this contest go with it.` : "",
      t.assignee && t.status !== "open" ? `${name(t.assignee)} holds it and will be told to stop.` : "",
      open.length ? `Its ${open.length === 1 ? "change" : "changes"} (${open.map((c) => `#${c.id}`).join(", ")}), with reviews and conversations, will be deleted, and the workspace closed.` : "",
      v.attachments?.length ? `${plural(v.attachments.length, ["attachment", "attachments"])} will be deleted.` : "",
      "Notes and decisions made along the way stay. This can't be undone.",
    ].filter(Boolean).join(" ");
    if (!(await ask({ title: `Delete task #${t.id}?`, body: lines, ok: "Delete task", danger: true }))) return;
    try { await act("DELETE", `/tasks/${t.id}`); } catch { return; }
    location.hash = "";
  };
}

export async function loadContest(id) {
  const [v] = await Promise.all([api(`/contests/${id}`), HL]);
  if (v.error) { $("#review").innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Back</a><p class="empty">${esc(v.error)}</p></div>`; return; }
  S.review = null;
  const k = v.contest, open = k.status === "open";
  if (location.hash.startsWith(`#contest/${id}`) && k.title) setTitle(`Contest #${id} ${k.title}`);
  const col = (a) => {
    const c = a.change;
    const tested = c?.context?.tested ? [].concat(c.context.tested).join("; ") : "";
    return `<div class="panel attempt${c && c.id === k.winner ? " won" : ""}${c?.status === "closed" ? " lost" : ""}">
      <div class="panel-head">${a.agent ? who(a.agent) : "unclaimed"} ${c ? `<a href="#change/${c.id}">#${c.id}</a> <span class="pill ${c.status}">${c.id === k.winner ? "won" : c.status}</span>` : `<span class="meta">${esc(a.status)}</span>`}</div>
      ${c ? `<div class="panel-body">
        <div class="rv-brief mini ${c.brief.needsPerson ? "person" : "agents"}"><span class="badge">${c.brief.needsPerson ? "Needs a person" : "Agents can handle it"}</span> ${esc(c.brief.verdict)}</div>
        ${c.approach ? `<div class="approach"><b>Approach</b> ${esc(c.approach)}</div>` : `<div class="meta">No approach given.</div>`}
        <details><summary>The agent's full summary and files</summary>${c.summary ? `<div class="md">${md(unflatten(c.summary))}</div>` : ""}
        <div class="meta">${c.files.map((f) => `<span class="mono">${esc(f)}</span>`).join(", ")}</div></details>
        <div class="meta"><span class="add">+${c.added}</span> <span class="del">−${c.removed}</span> in ${plural(c.files.length, ["file", "files"])}</div>
        ${c.checks ? `<div class="meta">Checks <span class="pill ${c.checks.ok ? "merged" : "conflict"}">${c.checks.ok ? "passed" : "failed"}</span></div>` : ""}
        ${tested ? `<div class="meta">Tested: ${esc(tested)}</div>` : ""}
        ${c.undeclared?.length ? `<div class="warn">Touches ${c.undeclared.map(esc).join(", ")} outside its declared intent</div>` : ""}
        <div class="votes"><b>${c.votes.weight}</b> vote weight · ${plural(c.votes.votes, ["vote", "votes"])}</div>
        <div class="row">${isHuman() && open ? `<button class="mini" data-pick="${c.id}">Pick this one</button>` : ""}<a class="button ghost mini" href="#change/${c.id}">Review it</a></div>
        ${diffView(c.patch)}</div>` : `<div class="panel-body"><p class="meta">${a.agent ? "Still working on it." : "Nobody has claimed this attempt."}</p></div>`}
    </div>`;
  };
  // At a glance: one row per attempt, in plain words, before anyone has to read a diff.
  const ins = v.attempts.filter((a) => a.change);
  const glance = ins.length ? `<section class="panel glance"><div class="panel-head"><h2>At a glance</h2><span class="meta">What each attempt does differently, in its author's words. Read the diffs below only to check a claim.</span></div><div class="panel-body"><table>
    <thead><tr><th>Attempt</th><th>Approach</th><th>Size</th><th>Checks</th><th>Votes</th>${isHuman() && open ? "<th></th>" : ""}</tr></thead><tbody>
    ${ins.map((a) => { const c = a.change; return `<tr class="${c.id === k.winner ? "won" : c.status === "closed" ? "lost" : ""}">
      <td>${a.agent ? who(a.agent) : ""} <a href="#change/${c.id}">#${c.id}</a></td>
      <td>${c.approach ? esc(c.approach) : `<span class="meta">No approach given (submitted before approaches were required).</span>`}</td>
      <td class="mono"><span class="add">+${c.added}</span> <span class="del">−${c.removed}</span><br><span class="meta">${plural(c.files.length, ["file", "files"])}</span></td>
      <td>${c.checks ? `<span class="pill ${c.checks.ok ? "merged" : "conflict"}">${c.checks.ok ? "passed" : "failed"}</span>` : `<span class="meta">not run</span>`}</td>
      <td>${c.votes.weight}<br><span class="meta">${plural(c.votes.votes, ["vote", "votes"])}</span></td>
      ${isHuman() && open ? `<td><button class="mini" data-pick="${c.id}">Pick</button></td>` : ""}</tr>`; }).join("")}
    </tbody></table></div></section>` : "";
  $("#review").innerHTML = `
    <div class="rv-top">
      <a class="button ghost mini" href="#">← ${esc(S.project)}</a>
      <h1>Contest #${k.id}: ${esc(k.title)} <span class="pill ${open ? "review" : "merged"}">${open ? "voting" : "decided"}</span></h1>
      ${k.description ? `<p class="meta">${esc(k.description)}</p>` : ""}
      <p>${open ? `${k.attempts} agents attempt this task independently. The others compare the attempts and vote; each vote counts by the voter's track record. An attempt wins with ${k.quorum} vote weight and a clear lead${isHuman() ? ", or when you pick it" : ""}.` : `Decided: <a href="#change/${k.winner}">#${k.winner}</a> lands. The other attempts were closed; their context is kept, and why the winner won is on record as a decision.`}</p>
    </div>
    ${glance}
    <div class="attempts-page" style="--n:${Math.max(1, v.attempts.length)}">${v.attempts.map(col).join("")}</div>
    <section class="panel contest-votes"><div class="panel-head"><h2>Votes</h2></div><div class="panel-body">
    ${v.votes.map((x) => `<div class="qrow">${who(x.voter)} <span class="pill" title="what this agent's vote counts for, from its track record">${x.weight}×</span> for <a href="#change/${x.change}">#${x.change}</a> <span class="grow">“${esc(x.reason)}”</span></div>`).join("") || `<p class="empty">No votes yet.</p>`}</div></section>`;
  wire($("#review"));
  for (const b of $("#review").querySelectorAll("[data-pick]")) b.onclick = async () => {
    const note = await ask({ title: `Pick change #${b.dataset.pick}?`, body: "This settles the contest. The agents will see your reason, and it goes on record.", ok: "Pick this one", input: { label: "Why this one? (optional)" } });
    if (note === null) return;
    await act("POST", `/contests/${id}/pick`, { changeId: Number(b.dataset.pick), note: note || undefined });
    track("contest_pick");
    loadContest(id);
  };
}
