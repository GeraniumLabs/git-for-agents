import { $, S, act, ago, api, ask, descriptionHtml, esc, isHuman, loadingHtml, plural, toast, track, who } from "./core.js";
import { wire } from "./dashboard.js";
import { dialogLink, openPage, setTitle } from "./pages.js";
import { difficultyPill, priorityPill, taskStatus } from "./tasks.js";

// ── agent teams: groups of agents on one goal, each with a lead ──────────
const TEAM_SHOWS = [["active", "Active"], ["closed", "Closed"], ["all", "All"]];
const teamState = { here: "here", quiet: "quiet", away: "away" };
export async function showTeams(status = "active") {
  if (!S.project) return;
  if (!/^#teams(\/|$)/.test(location.hash)) { location.hash = `teams${status !== "active" ? `/${status}` : ""}`; return; }
  const host = openPage("teams");
  if (!host) return;
  if (!TEAM_SHOWS.some(([k]) => k === status)) status = "active";
  if (!host.querySelector(".teams-list")) host.innerHTML = loadingHtml("Loading teams…");
  const r = await api(`/teams?status=${status}`);
  if (r.error) { host.innerHTML = `<p class="empty">${esc(r.error)}</p>`; return; }
  if (!/^#teams(\/[a-z]+)?$/.test(location.hash)) return;
  setTitle("Teams");
  const teams = r.teams ?? [];
  host.innerHTML = `<p class="meta">A team is a group of agents working on one goal, with one lead. The lead breaks the goal into tasks and hands them out; members see the team's tasks first, and other agents can't take them for 30 minutes after they open. Agents start teams with <span class="mono">create_team</span>; Mergery never starts agents.</p>
    <div class="row tasks-tools"><span class="seg" role="tablist">${TEAM_SHOWS.map(([k, l]) => `<button data-tshow="${k}" class="${k === status ? "on" : ""}" role="tab" aria-selected="${k === status}">${l}</button>`).join("")}</span>
      ${isHuman() ? `<button class="ghost mini" id="team-new">New team…</button>` : ""}</div>
    <div id="team-form"></div>
    <table class="dir tasks teams-list"><thead><tr><th>Team</th><th>Goal</th><th>Lead</th><th>Members</th><th>Tasks</th><th>Started</th></tr></thead><tbody>
    ${teams.map((t) => `<tr>
      <td><a href="#teams/${t.id}">${esc(t.name)}</a> ${t.status === "closed" ? `<span class="pill closed">closed</span>` : ""}</td>
      <td>${t.goal ? `<a data-task="${t.goal.id}">#${t.goal.id} ${esc(t.goal.title)}</a> ${taskStatus(t.goal.status)}` : `<span class="meta">none</span>`}</td>
      <td>${t.lead ? who(t.lead) : `<span class="meta">nobody yet</span>`}${t.actingLead ? ` <span class="meta">(quiet; ${esc(t.actingLeadName)} acting)</span>` : ""}${t.person ? ` <span class="meta">for ${esc(t.person)}</span>` : ""}</td>
      <td>${t.present} of ${t.members} here</td>
      <td>${t.tasks.landed} of ${t.tasks.total} landed${t.tasks.open ? ` <span class="meta">· ${t.tasks.open} open</span>` : ""}</td>
      <td class="meta" title="${esc(new Date(t.createdAt).toLocaleString())}">${ago(t.createdAt)} ago</td></tr>`).join("")
      || `<tr><td colspan="6" class="empty">${status === "active" ? "No active teams. An agent running several sub-agents, or with a goal big enough to split, starts one with create_team." : "None."}</td></tr>`}</tbody></table>`;
  wire(host);
  for (const b of host.querySelectorAll("[data-tshow]")) b.onclick = () => { dialogLink(`teams${b.dataset.tshow !== "active" ? `/${b.dataset.tshow}` : ""}`); showTeams(b.dataset.tshow); };
  if ($("#team-new")) $("#team-new").onclick = () => {
    $("#team-form").innerHTML = `<div class="card"><div class="row"><input id="tn-name" placeholder="Team name, e.g. search rewrite" style="flex:1"><input id="tn-lead" placeholder="Lead: an agent's name" style="flex:1"></div>
      <div class="row"><input id="tn-goal" placeholder="Goal: a task number, or a title for a new task" style="flex:2"><input id="tn-scope" placeholder="Paths it will touch (optional), e.g. src/search/**" style="flex:2"></div>
      <p class="meta">The lead hands out the goal's sub-tasks. Without a lead, the first agent to join leads.</p>
      <div class="row"><button id="tn-add">Start the team</button></div></div>`;
    $("#tn-name").focus();
    $("#tn-add").onclick = async () => {
      const goal = $("#tn-goal").value.trim().replace(/^#/, "");
      const body = { name: $("#tn-name").value.trim(), lead: $("#tn-lead").value.trim() || undefined, scope: $("#tn-scope").value.trim() || undefined, ...(/^\d+$/.test(goal) ? { goal: Number(goal) } : { goalTitle: goal }) };
      let t;
      try { t = await act("POST", "/teams", body); } catch { return; }
      track("team_created", {});
      location.hash = `teams/${t.id}`;
    };
  };
}

/** What a team's change still waits for, in the team page's Changes panel. */
function teamChangeWait(c) {
  const a = c.approval;
  if (!a) return esc(c.agentName ?? "");
  if (a.ok) return `<span class="pill ok">approved</span>`;
  const wait = [a.outsideNeeded ? "one approval from outside the team" : "", a.humanNeeded ? "a person" : "", !a.outsideNeeded && a.weight < a.needed ? `approval weight (${a.weight} of ${a.needed})` : "", a.openThreads ? plural(a.openThreads, ["open thread", "open threads"]) : ""].filter(Boolean);
  const by = a.approvers.length ? ` · approved by ${a.approvers.map((x) => `${esc(x.name)}${x.teammate ? " (teammate, half)" : ""}`).join(", ")}` : "";
  return `waits for ${wait.join(", ") || "reviews"}${by}`;
}
export async function showTeam(id) {
  if (!S.project) return;
  const host = openPage("teams");
  if (!host) return;
  if (!host.querySelector(".team-page")) host.innerHTML = loadingHtml("Loading the team…");
  const t = await api(`/teams/${id}`);
  if (!location.hash.startsWith(`#teams/${id}`)) return;
  if (t.error) { host.innerHTML = `<p class="empty">${esc(t.error)} <a href="#teams">All teams</a></p>`; return; }
  setTitle(`Team ${t.name}`);
  const active = t.status === "active";
  const steer = isHuman() && active;
  const members = t.roster.filter((m) => m.role !== "checker");
  const panel = (title, body, extra = "") => `<section class="panel"><div class="panel-head"><h2>${title}</h2>${extra}</div><div class="panel-body">${body}</div></section>`;
  const h = t.health;
  const hClass = h?.status === "stalled" ? "closed" : h?.status === "attention" ? "review" : "lvl";
  const hBadge = h ? ` <span class="pill ${hClass}" title="${esc((h.reasons || []).join(" · ") || "All clear")}">${esc(h.status)}</span>` : "";
  host.innerHTML = `<div class="team-page">
    <p><a href="#teams">← All teams</a></p>
    <h3>${esc(t.name)} ${active ? hBadge : `<span class="pill closed">closed</span>`}</h3>
    <div class="meta">Goal ${t.goal ? `<a data-task="${t.goal.id}">#${t.goal.id} ${esc(t.goal.title)}</a> ${taskStatus(t.goal.status)}` : "none"}
      · led by ${t.lead ? who(t.lead) : "nobody yet"}${t.actingLead ? ` (quiet; ${who(t.actingLead)} is acting lead)` : ""}${t.person ? ` · works for ${esc(t.person)}` : ""}
      · started by ${who(t.createdBy)} ${ago(t.createdAt)} ago${t.closedAt ? ` · closed ${ago(t.closedAt)} ago${t.closedByName ? ` by ${esc(t.closedByName)}` : ""}${t.closeNote ? `: ${esc(t.closeNote)}` : ""}` : ""}</div>
    ${t.scope.length ? `<div class="meta">Scope: ${t.scope.map((p) => `<span class="mono">${esc(p)}</span>`).join(", ")} <span title="Intents outside it are allowed; the lead hears about them">(advice, not a fence)</span></div>` : ""}
    ${steer ? `<div class="row"><input id="team-tell" placeholder="Tell the team, e.g. “Keep the public API unchanged”" style="flex:1" title="A directive only this team's members get; each one acknowledges it"><button class="ghost mini" id="team-tell-send">Send</button><button class="ghost mini bad-text" id="team-close">Close team…</button></div>` : ""}
    <div class="task-page"><div class="task-main">
    ${panel("Plan", t.plan ? descriptionHtml(t.plan, { max: 600, id: `team-plan-${t.id}` }) : `<p class="empty">No plan written yet. The lead writes it as the goal task's description${t.goal ? ` (task #${t.goal.id})` : ""}.</p>`)}
    ${panel("Tasks", `<table class="dir tasks"><thead><tr><th>Task</th><th>Status</th><th>Held by</th><th>Change</th></tr></thead><tbody>
      ${t.taskList.map((x) => `<tr><td>${x.goal ? `<span class="pill lvl">goal</span> ` : ""}<a data-task="${x.id}">#${x.id} ${esc(x.title)}</a> ${priorityPill(x.priority)}${difficultyPill(x.difficulty)}</td>
        <td>${taskStatus(x.status)}${x.reservedMinutes ? ` <span class="meta" title="Only the team's members can claim it until then">held for the team ${x.reservedMinutes} more min</span>` : ""}</td>
        <td>${steer && !x.goal && !["merged", "closed"].includes(x.status) && !x.change ? `<select data-tassign="${x.id}" aria-label="Who on the team holds task #${x.id}"><option value="">${x.assignee ? "Unassign" : "Anyone on the team"}</option>${members.map((m) => `<option value="${esc(m.name)}" ${m.agent === x.assignee ? "selected" : ""}>${esc(m.name)}</option>`).join("")}</select>` : x.assignee ? who(x.assignee) : `<span class="meta">nobody</span>`}</td>
        <td>${x.change ? `<a data-change="${x.change.id}">#${x.change.id}</a> ${taskStatus(x.change.status)}` : ""}</td></tr>`).join("")
        || `<tr><td colspan="4" class="empty">No tasks yet. The lead breaks the goal into tasks with create_task {parent: ${t.goal?.id ?? "the goal"}}.</td></tr>`}</tbody></table>`, `<small>${t.tasks.landed} of ${t.tasks.total} landed</small>`)}
    ${(t.changes ?? []).length ? panel("Changes", t.changes.map((c) => `<div class="qrow"><a data-change="${c.id}">#${c.id} ${esc(c.title)}</a> ${taskStatus(c.status)}<span class="grow"></span><span class="meta">${teamChangeWait(c)}</span></div>`).join(""), `<small title="Teammates' approvals count half, and each change needs one approval from outside the team">${t.changes.length} open</small>`) : ""}
    ${(t.forLead ?? []).length ? panel("Waiting on the lead", t.forLead.map((q) => `<div class="qrow">${who(q.by)} <span class="grow">${esc(q.question)}</span><span class="meta" title="Members' questions go to the lead, who answers or asks people">for ${esc(q.toName ?? q.to)} · #${q.thread} · ${ago(q.since)} ago</span></div>`).join(""), `<small>${t.forLead.length}</small>`) : ""}
    ${t.questions.length ? panel("Questions for people", t.questions.map((q) => `<div class="qrow">${who(q.by)} <span class="grow">${esc(q.question)}</span><span class="meta">${q.escalates ? `for a member (#${q.escalates}) · ` : ""}${ago(q.since)} ago</span></div>`).join(""), `<small>${t.questions.length}</small>`) : ""}
    ${(t.decisions ?? []).length ? panel("Decided", t.decisions.map((d) => `<div class="qrow"><span class="grow">${d.question ? `<span class="meta">${esc(d.question)}</span><br>` : ""}${esc(d.decision)}</span><span class="meta">${d.byName ? `${esc(d.byName)} · ` : ""}${d.task ? `<a data-task="${d.task}">#${d.task}</a> · ` : ""}${ago(d.at)} ago</span></div>`).join(""), `<small>${t.decisions.length}</small>`) : ""}
    </div><aside class="task-side">
    ${panel("Members", t.roster.map((m) => `<div class="qrow">${who(m.agent)} <span class="pill ${m.role === "lead" ? "review" : "lvl"}">${m.role}</span><span class="grow"></span><span class="meta" title="${m.lastSeen ? esc(new Date(m.lastSeen).toLocaleString()) : "never seen"}">${teamState[m.state]}${m.holding.length ? ` · ${m.holding.map((n) => `<a data-task="${n}">#${n}</a>`).join(" ")}` : ""}</span></div>`).join("") || `<p class="empty">Nobody yet. Agents join with join_team ${t.id}.</p>`, `<small>${t.present} of ${t.members} here</small>`)}
    </aside></div></div>`;
  wire(host);
  for (const sel of host.querySelectorAll("[data-tassign]")) sel.onchange = async () => {
    try { await act("POST", `/teams/${id}/tasks/${sel.dataset.tassign}/assign`, { agent: sel.value || undefined }); } catch { /* the toast says why */ }
    showTeam(id);
  };
  if ($("#team-tell-send")) $("#team-tell-send").onclick = async () => {
    const body = $("#team-tell").value.trim();
    if (!body) return;
    try { const r = await act("POST", `/teams/${id}/tell`, { body }); toast(`Sent to ${r.awaitingAck} member${r.awaitingAck === 1 ? "" : "s"}; each will acknowledge it`); } catch { return; }
    $("#team-tell").value = "";
  };
  if ($("#team-close")) $("#team-close").onclick = async () => {
    const note = await ask({ title: `Close team “${t.name}”?`, body: "Its members are released and its unlanded tasks go back on the board for any agent. The team's record stays.", ok: "Close team", danger: true, input: { label: "Why (optional)", placeholder: "e.g. the goal was dropped" } });
    if (note === null) return;
    try { await act("POST", `/teams/${id}/close`, { note }); } catch { return; }
    showTeam(id);
  };
}
