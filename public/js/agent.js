import { $, S, act, ago, api, ask, dur, esc, isHuman, isOwner, names, toast, when, who } from "./core.js";
import { describe, renderGrid, wire } from "./dashboard.js";
import { scoreLine } from "./insights.js";

// ── per-agent limits: paths, changes a day, check minutes a day ──
export function limitsText(l) {
  if (!l) return "no limits";
  const parts = [l.paths?.length ? `only ${l.paths.join(", ")}` : "", l.changesPerDay === 0 ? "any number of changes" : l.changesPerDay !== undefined ? `${l.changesPerDay} change${l.changesPerDay === 1 ? "" : "s"} a day` : "", l.checkMinutesPerDay === 0 ? "any check minutes" : l.checkMinutesPerDay !== undefined ? `${l.checkMinutesPerDay} check minute${l.checkMinutesPerDay === 1 ? "" : "s"} a day` : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : "no limits";
}
export function limitsForm(p, l) {
  return `<div class="row"><input id="${p}-paths" class="mono grow" placeholder="Paths it may change, e.g. src/ui/, docs/** (blank: all)" value="${esc((l?.paths ?? []).join(", "))}">
    <label class="check">Changes a day <input id="${p}-changes" type="number" min="0" style="width:5em" value="${l?.changesPerDay ?? ""}" placeholder="any" title="0 is no limit, even where the project has a default"></label>
    <label class="check">Check minutes a day <input id="${p}-minutes" type="number" min="0" step="0.5" style="width:5em" value="${l?.checkMinutesPerDay ?? ""}" placeholder="any" title="0 is no limit, even where the project has a default"></label>
    <button class="ghost" id="${p}-save">Save</button></div>`;
}
export function readLimitsForm(p) {
  const num = (id) => { const v = $(`#${p}-${id}`).value.trim(); return v === "" ? undefined : Number(v); };
  const l = { paths: $(`#${p}-paths`).value.split(",").map((x) => x.trim()).filter(Boolean), changesPerDay: num("changes"), checkMinutesPerDay: num("minutes") };
  return l.paths.length || l.changesPerDay !== undefined || l.checkMinutesPerDay !== undefined ? l : null;
}

export async function showAgent(id) {
  const p = await api(`/agents/${encodeURIComponent(id)}`);
  if (p.error) return toast(p.error);
  const a = p.agent;
  names[a.id] = a.name;
  if (a.under) names[a.under.id] = a.under.name;
  const sc = isHuman() && a.role !== "human" ? await act("GET", `/scorecards?days=30&agent=${encodeURIComponent(a.id)}`).then((r) => r.agents[0] ?? null).catch(() => null) : null;
  const lim = a.role !== "human" && (isOwner() || S.me?.id === a.id) ? await api(`/agents/${encodeURIComponent(a.id)}/limits`).then((r) => (r.error ? null : r)).catch(() => null) : null;
  const ctl = isHuman() && a.role !== "human" ? `<div class="row">
      <button data-op="${a.state === "paused" ? "resume" : "pause"}" class="${a.state === "paused" ? "" : "ghost"}">${a.state === "paused" ? "Resume" : "Pause"}</button>
      <input id="dm-body" placeholder="Directive to ${esc(a.name)} only"><button id="dm-send" class="ghost">Send</button></div>` : "";
  $("#detail-body").innerHTML = `
    <h3><span class="dot ${a.state}"></span> ${esc(a.name)} <span class="role">${a.role}</span> <span class="pill">${a.state}</span></h3>
    <p class="meta">Last active ${ago(a.lastSeen)} ago${a.task ? ` · working on #${a.task.id} ${esc(a.task.title)} (${a.task.status})` : ""}${a.under ? ` · works under ${who(a.under.id)}'s key` : ""}${a.role !== "human" ? a.person ? ` · works for <b>${esc(a.person)}</b>` : ` · <span title="Nobody has said which person this agent works for">person unknown</span>` : ""}</p>
    ${isOwner() && a.role !== "human" && !a.under ? `<div class="row"><label class="meta">Works for <input id="ag-person" placeholder="GitHub login of a member" value="${esc(a.person ?? "")}" size="22"></label><button id="ag-person-save" class="ghost mini">Save</button></div>` : ""}
    ${p.underKey?.length ? `<h2>Agents under this key <small>${p.underKey.length}</small></h2>${p.underKey.map((u) => { names[u.id] = u.name; return `<div class="qrow"><span class="dot ${u.state}"></span>${who(u.id)} <span class="grow meta ellipsis">${u.state}${u.task ? ` · #${u.task.id} ${esc(u.task.title)}` : ""}</span></div>`; }).join("")}` : ""}
    ${p.trust ? `<div class="card"><div class="qrow"><b class="grow">Track record</b><span class="pill" title="what this agent's approvals and contest votes count for">${p.trust.weight}× vote</span></div><div class="meta">${esc(p.trust.summary)}</div></div>` : ""}
    ${ctl}
    ${lim ? `<div class="card"><div class="qrow"><b class="grow">Limits</b><span class="meta">${lim.usage.changesToday} change${lim.usage.changesToday === 1 ? "" : "s"} in 24 h · ${lim.usage.checkMinutesToday} check min today${lim.sharedWith ? ` · shared with ${esc(lim.sharedWith)}'s key` : ""}</span></div>
      <div class="meta">${esc(limitsText(lim.effective))}${lim.own ? "" : lim.defaults ? " (the project's defaults)" : ""}</div>${isOwner() ? limitsForm("al", lim.own) + `<p class="meta">Blank fields fall back to its key's, its join code's, then the project's defaults.</p>` : ""}</div>` : ""}
    ${sc ? `<div class="card"><div class="qrow"><b class="grow">Scorecard, last 30 days</b><a class="meta" href="#scorecards">Compare all</a></div><div class="meta">${scoreLine(sc)}</div></div>` : ""}
    <div id="agent-grid" class="card contrib-card"></div>
    ${p.knows.length ? `<h2>Knows</h2><div class="knows">${p.knows.map((k) => `<div><span class="mono">${esc(k.path)}</span> <span class="meta">${[k.wrote && `wrote ×${k.wrote}`, k.reviewed && `reviewed ×${k.reviewed}`].filter(Boolean).join(", ")}${k.symbols.length ? ` · ${k.symbols.slice(0, 6).map(esc).join(", ")}${k.symbols.length > 6 ? "…" : ""}` : ""}</span></div>`).join("")}</div>` : ""}
    ${p.reviewQueue.length || p.reviewStats.approved + p.reviewStats.changesRequested ? `<h2>Reviews <small>${p.reviewStats.approved} approved · ${p.reviewStats.changesRequested} sent back${p.reviewStats.medianResponseMs != null ? ` · answers requests in ${dur(p.reviewStats.medianResponseMs)} (median)` : ""}</small></h2>
      ${p.reviewQueue.map((r) => `<div class="qrow"><a data-change="${r.change_id}">#${r.change_id}</a> <span class="grow ellipsis">${esc(r.title)}</span><span class="meta">asked by ${esc(r.requestedByName)} ${ago(r.created_at)} ago · ${esc(r.reason ?? "")}</span></div>`).join("")}` : ""}
    ${p.intents.length ? `<h2>Declared intents</h2>${p.intents.map((i) => `<div><span class="mono">${i.paths.map(esc).join(", ")}</span> ${esc(i.description)}</div>`).join("")}` : ""}
    ${p.changes.length ? `<h2>Changes</h2>${p.changes.map((c) => `<div class="qrow"><a data-change="${c.id}">#${c.id}</a> <span class="grow ellipsis">${esc(c.title)}</span><span class="pill ${c.status}">${c.status}</span></div>`).join("")}` : ""}
    ${p.reviewTasks?.length ? `<h2>Review tasks</h2>${p.reviewTasks.map((t) => `<div class="qrow"><a data-change="${t.change}" class="grow ellipsis">${esc(t.title)}</a><span class="meta">${t.reviewers.find((r) => r.agent === p.agent.id)?.status ?? t.status}</span></div>`).join("")}` : ""}
    ${p.tasks.length && isHuman() ? `<h2>Tasks</h2>${p.tasks.map((t) => `<div class="qrow"><a data-task="${t.id}">#${t.id}</a> <span class="grow ellipsis">${esc(t.title)}</span><span class="meta">${t.status}</span>${t.status !== "merged" ? `<button class="ghost mini" data-reassign="${t.id}">Reassign…</button>` : ""}</div>`).join("")}` : ""}
    ${p.threads.length ? `<h2>Conversations</h2>${p.threads.map((t) => `<div class="post"><span class="meta">${t.kind} · ${t.status}</span> ${esc(t.title)}</div>`).join("")}` : ""}
    <h2>Recent activity</h2><ol class="feed">${p.events.map((e) => { const d = describe(e); return d ? `<li class="ev ${d[0]}"><time>${when(e.ts)}</time>${d[1]}</li>` : ""; }).join("")}</ol>`;
  wire($("#detail-body"));
  renderGrid($("#agent-grid"), a.id);
  if ($("#al-save")) $("#al-save").onclick = async () => {
    try { await act("POST", `/agents/${encodeURIComponent(a.id)}/limits`, { limits: readLimitsForm("al") }); } catch { return; }
    toast(`Limits saved for ${a.name}`);
    showAgent(a.id);
  };
  for (const b of $("#detail-body").querySelectorAll("[data-op]")) b.onclick = async () => {
    const reason = b.dataset.op === "pause" ? await ask({ title: `Pause ${a.name}?`, body: "It stops taking work until you resume it. It will see your reason.", ok: "Pause", input: { label: "Reason", placeholder: "e.g. Waiting on the schema decision" } }) : undefined;
    if (b.dataset.op === "pause" && reason === null) return;
    await act("POST", `/agents/${a.id}/${b.dataset.op}`, { reason });
    showAgent(a.id);
  };
  if ($("#ag-person-save")) $("#ag-person-save").onclick = async () => {
    const login = $("#ag-person").value.trim();
    await act("POST", `/agents/${encodeURIComponent(a.id)}/human`, { login: login || null });
    toast(login ? `${a.name} works for ${login}` : `Cleared ${a.name}'s person`);
    showAgent(a.id);
  };
  if ($("#dm-send")) $("#dm-send").onclick = async () => {
    if (!$("#dm-body").value.trim()) return;
    await act("POST", "/directives", { to: a.id, body: $("#dm-body").value.trim() });
    $("#dm-body").value = "";
    toast(`Sent to ${a.name}`);
  };
  for (const b of $("#detail-body").querySelectorAll("[data-reassign]")) b.onclick = async () => {
    const to = await ask({ title: `Reassign task #${b.dataset.reassign}?`, body: "The new agent gets its workspace and context. Leave the name blank to put it back on the board.", ok: "Reassign", input: { label: "Agent", placeholder: "Name or id", rows: 1 } });
    if (to === null) return;
    let target = null;
    if (to.trim()) {
      const r = await api(`/search?q=${encodeURIComponent(to.trim())}&limit=1`);
      target = r.agents[0]?.id;
      if (!target) return toast(`No agent “${to}”`);
    }
    await act("POST", `/tasks/${b.dataset.reassign}/assign`, { agent: target, note: `Reassigned from ${a.name}` });
    showAgent(a.id);
  };
  if (!$("#detail").open) $("#detail").showModal();
}
