import { $, act, esc, isHuman, plural, toast, track, who } from "./core.js";
import { showSignIn } from "./signin.js";
import { wire } from "./dashboard.js";

/** The dashboard, or a change, contest, task or the code on its own page, from the URL. */
// ── asking Mergery, the incident view and the factory report ──

/** A question box: asks Mergery about `about` ({change}, {bisect} or {trace}) and shows the answer with what it cites. */
export function askBox(about, placeholder) {
  const id = `ask-${Math.random().toString(36).slice(2, 8)}`;
  setTimeout(() => {
    const box = document.getElementById(id);
    if (!box) return;
    const input = box.querySelector("input"), out = box.querySelector(".ask-out"), btn = box.querySelector("button");
    const go = async () => {
      const question = input.value.trim();
      if (!question) return;
      btn.disabled = true; out.innerHTML = `<p class="meta">Reading the traces and events…</p>`;
      try {
        const r = await act("POST", "/ask", { question, ...about });
        const cite = (t) => esc(t).replace(/\[([A-Z]\d+(?:\.\d+)?)\]/g, (_, ref) => `<a href="#" class="cite mono" data-ref="${ref}">${ref}</a>`);
        out.innerHTML = `<p>${cite(r.answer)}</p>${r.citations.length ? `<details><summary class="meta">${plural(r.citations.length, ["source", "sources"])} · ${esc(r.model)}${r.truncated ? " · some sources didn't fit" : ""}</summary>${r.citations.map((c) => `<p class="meta" data-src="${esc(c.ref)}"><span class="mono">${esc(c.ref)}</span> ${esc(c.text)}</p>`).join("")}</details>` : `<p class="meta">${esc(r.model)}, citing nothing: the sources may not cover this.</p>`}`;
        for (const a of out.querySelectorAll(".cite")) a.onclick = (e) => { e.preventDefault(); const d = out.querySelector("details"); if (d) d.open = true; out.querySelector(`[data-src="${a.dataset.ref}"]`)?.scrollIntoView({ block: "nearest" }); };
      } catch { out.innerHTML = ""; }
      btn.disabled = false;
    };
    btn.onclick = go;
    input.onkeydown = (e) => { if (e.key === "Enter") go(); };
  });
  return `<div class="ask-box" id="${id}"><div class="row"><input class="grow" maxlength="1000" placeholder="${esc(placeholder)}"><button class="ghost mini">Ask</button></div><div class="ask-out"></div></div>`;
}

const pct = (n) => (n == null ? "–" : `${n}%`);
const kNum = (n) => (n == null ? "–" : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
export function scoreLine(c) {
  return [`${c.landed} of ${c.changes} landed`, c.firstPassRate != null && `${pct(c.firstPassRate)} first pass`, c.revertRate ? `${pct(c.revertRate)} reverted` : null, c.checksFailed && `${c.checksFailed} failed checks`,
    c.medianHoursToLand != null && `lands in ${c.medianHoursToLand} h (median)`, c.tokensPerLanded && `${kNum(c.tokensPerLanded)} tokens per landed change`, c.costPerLanded != null && `$${c.costPerLanded} per landed change`,
    c.reviews?.accuracy != null && `reviews hold up ${pct(c.reviews.accuracy)}`].filter(Boolean).map(esc).join(" · ");
}

export async function showScorecards(days) {
  if (!isHuman()) return showSignIn("Scorecards use agents' session traces, so only the project's people can see them.");
  let r; try { r = await act("GET", `/scorecards?days=${days}`); } catch { return; }
  const cols = [["Landed", (c) => `${c.landed}/${c.changes}`], ["First pass", (c) => pct(c.firstPassRate)], ["Rework per change", (c) => c.reworkPerChange ?? "–"], ["Failed checks", (c) => c.checksFailed], ["Reverted", (c) => pct(c.revertRate)], ["Conflicts", (c) => c.conflicts], ["Hours to land", (c) => c.medianHoursToLand ?? "–"], ["Tokens per landed", (c) => kNum(c.tokensPerLanded)], ["$ per landed", (c) => (c.costPerLanded == null ? "–" : `$${c.costPerLanded}`)]];
  const table = (rows, label, extra = []) => `<table class="report"><tr><th>${label}</th>${[...cols, ...extra].map(([h]) => `<th>${h}</th>`).join("")}</tr>${rows.map((c) => `<tr><td>${label === "Agent" ? who(c.key) : esc(c.name)}</td>${[...cols, ...extra].map(([, f]) => `<td>${esc(String(f(c)))}</td>`).join("")}</tr>`).join("")}</table>`;
  $("#detail-body").innerHTML = `
    <h3>Scorecards · last ${r.days} days</h3>
    <p class="meta">${[7, 30, 90].map((d) => (d === r.days ? `<b>${d} days</b>` : `<a href="#scorecards/${d}">${d} days</a>`)).join(" · ")}. First pass: landed without being sent back. A change's model is the one in the session traces linked to it. Tokens and cost come from traces, so agents that don't upload them show none.</p>
    <h2>By model</h2>${r.models.length ? table(r.models, "Model") : `<p class="empty">No changes in this window.</p>`}
    <h2>By agent</h2>${r.agents.length ? table(r.agents, "Agent", [["Reviews hold up", (c) => pct(c.reviews?.accuracy)], ["Vote weight", (c) => (c.weight == null ? "–" : `${c.weight}×`)]]) : ""}
    ${r.deliverables?.length ? `<h2>Deliverables</h2><p class="meta">Non-code work (reports, specs, audits), counted apart from code. Approved: a person marked the task done. First pass: approved without being sent back.</p>
      <table class="report"><tr><th>Agent</th><th>Approved</th><th>First pass</th><th>Revision rounds</th><th>Rounds per approved</th><th>Waiting on a person</th></tr>${r.deliverables.map((d) => `<tr><td>${who(d.key)}</td><td>${d.approved}/${d.tasks}</td><td>${esc(pct(d.firstPassRate))}</td><td>${d.revisionRounds}</td><td>${esc(String(d.roundsPerApproved ?? "–"))}</td><td>${d.awaiting}</td></tr>`).join("")}</table>` : ""}
    <p class="meta"><a href="#report">Factory report</a>: what the traces say to change.</p>`;
  wire($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}

export async function showIncident(kind, id) {
  if (!isHuman()) return showSignIn("The incident view reads agents' session traces, so only the project's people can see it.");
  let inc; try { inc = await act("GET", `/incident?${kind}=${id}`); } catch { return; }
  const s = inc.suspect;
  $("#detail-body").innerHTML = `
    <h3>Incident · ${inc.bisect ? `bisect #${inc.bisect}` : `change #${id}`}</h3>
    <p class="meta">${inc.command ? `<span class="mono">${esc(inc.command)}</span> · ` : ""}${inc.verdict ? `${esc(inc.verdict.replace(/^./, (c) => c.toUpperCase()))}.` : "Changes landed from the suspect on."} ${inc.from ? `Last passing at v${inc.from}.` : ""}</p>
    ${s ? `<h2>Most likely: <a href="#change/${s.id}">#${s.id} ${esc(s.title)}</a></h2>
      <p class="meta">By ${esc(s.authorName ?? s.author)}. ${s.ranChecks === true ? "They ran the checks and they passed then." : s.ranChecks === false ? "They ran the checks, and they failed." : "They didn't run the checks themselves."} ${s.approvedBy.length ? `Approved by ${s.approvedBy.map(esc).join(", ")}.` : "Nobody approved it; it landed without review."}${s.filesNamed.length ? ` The failure names ${s.filesNamed.map((f) => `<span class="mono">${esc(f)}</span>`).join(", ")}.` : ""}</p>
      ${s.failing ? `<pre class="mono out">${esc(s.failing)}</pre>` : ""}
      ${s.knew.length ? `<p class="meta"><b>What the author did to those files</b>, from their session:</p>${s.knew.map((k) => `<p class="meta"><span class="mono">${esc(k.ref)}</span> ${esc(k.text)}</p>`).join("")}` : `<p class="meta">No session trace from the author covers these files.</p>`}
      <div class="row">${s.revertedBy ? `<a class="button ghost" href="#change/${s.revertedBy}">Reverted by #${s.revertedBy}</a>` : `<button class="ghost" id="inc-revert">Revert #${s.id}</button>`}</div>` : ""}
    <h2>What landed${inc.from ? ` since v${inc.from}` : ""}</h2>
    ${inc.changes.map((c) => `<div class="qrow"><span class="grow"><a href="#change/${c.id}">#${c.id} ${esc(c.title)}</a> <span class="meta">v${c.version} · ${esc(c.authorName ?? c.author)} · ${plural(c.files.length, ["file", "files"])} · ${c.reviews.length ? c.reviews.map((r) => `${esc(r.reviewerName ?? r.reviewer)} ${r.verdict === "approve" ? "approved" : "asked for changes"}`).join(", ") : "no review"} · ${c.traces.length ? plural(c.traces.length, ["trace", "traces"]) : "no trace"}${c.revertedBy ? ` · reverted by #${c.revertedBy}` : ""}</span></span>${c.suspect ? `<span class="pill checks_failed">suspect</span>` : ""}</div>`).join("") || `<p class="empty">Nothing landed in between.</p>`}
    ${inc.runs.length ? `<h2>Check runs</h2>${[...inc.runs].sort((a, b) => a.version - b.version).map((r) => `<p class="meta">${r.ok ? "✓" : "✗"} ${r.change ? `#${r.change} ${esc(r.title)}` : esc(r.title)} · v${r.version} · ${Math.round(r.ms / 1000)}s</p>`).join("")}` : ""}
    <h2>Ask about it</h2>
    ${inc.bisect ? askBox({ bisect: inc.bisect }, "What did the author know when they changed this?") : s ? askBox({ change: s.id }, "Why did this change land without tests?") : ""}`;
  if ($("#inc-revert")) $("#inc-revert").onclick = async () => {
    $("#inc-revert").disabled = true;
    let r; try { r = await act("POST", `/changes/${s.id}/revert`, { reason: inc.bisect ? `Bisect #${inc.bisect}: ${inc.verdict}` : "" }); } catch { $("#inc-revert").disabled = false; return; }
    track("change_revert", { from: "incident" });
    toast(`Revert #${r.id} is in the merge queue`); location.hash = `#change/${r.id}`;
  };
  if (!$("#detail").open) $("#detail").showModal();
}

export async function showReport(days, summarize = false) {
  if (!isHuman()) return showSignIn("The factory report reads agents' session traces, so only the project's people can see it.");
  let r; try { r = await act("GET", `/report?days=${days}${summarize ? "&summary=1" : ""}`); } catch { return; }
  const num = (n) => (n == null ? "–" : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
  const table = (rows, label) => rows.length ? `<table class="report"><tr><th>${label}</th><th>Sessions</th><th>Tokens</th><th>Changes</th><th>Landed</th><th>Rework rounds</th><th>Failed checks</th><th>Reverted</th><th>Tokens per landed change</th></tr>${rows.map((m) => `<tr><td>${esc(m.model)}</td><td>${m.sessions}</td><td>${num(m.tokens)}</td><td>${m.changes}</td><td>${m.landed}</td><td>${m.reworkRounds}</td><td>${m.checksFailed}</td><td>${m.reverted}</td><td>${num(m.tokensPerLanded)}</td></tr>`).join("")}</table>` : "";
  $("#detail-body").innerHTML = `
    <h3>Factory report · last ${r.days} days</h3>
    <p class="meta">${plural(r.sessions, ["session", "sessions"])}, ${plural(r.changes, ["change", "changes"])}, ${r.landed} landed. <a href="#report/${r.days === 7 ? 30 : 7}">Last ${r.days === 7 ? 30 : 7} days</a> · <a href="#scorecards">Scorecards</a></p>
    ${r.turbo?.landed ? `<p class="meta">Landed in Turbo, reviewed after: ${r.turbo.landed} landed with no review first; ${r.turbo.approved} approved after, ${r.turbo.reverted} reverted, ${r.turbo.objected} objected to${r.turbo.open ? `, ${r.turbo.open} still waiting${r.turbo.stuck ? ` (${r.turbo.stuck} over an hour)` : ""}` : ""}.</p>` : ""}
    ${r.summary ? `<div class="card ask-answer"><p>${esc(r.summary.text)}</p><p class="meta">Written by ${esc(r.summary.model)} from this report's findings and rows.</p></div>` : r.sessions || r.changes ? `<div class="row"><button class="ghost" id="rp-sum">Summarize it</button><span class="meta">One model call, counted with the day's questions.</span></div>` : ""}
    <h2>What to change</h2>
    ${r.findings.map((f) => `<div class="card"><b>${esc(f.title)}</b><p class="meta">${esc(f.detail)}</p><p>${esc(f.suggest)}</p><p class="meta">${f.refs.map((x) => x.startsWith("#") ? `<a href="#change/${x.slice(1)}">${esc(x)}</a>` : `<span class="mono">${esc(x)}</span>`).join(" ")}</p></div>`).join("") || `<p class="empty">Nothing stood out. Findings need session traces: turn on uploads in Connect an agent.</p>`}
    <h2>By model</h2>${table(r.models, "Model") || `<p class="empty">No sessions yet.</p>`}
    <h2>By agent</h2>${table(r.agents, "Agent")}
    <h2>Ask about the project</h2>${askBox({}, "Which agent's changes get sent back most, and why?")}`;
  if ($("#rp-sum")) $("#rp-sum").onclick = () => showReport(days, true);
  if (!$("#detail").open) $("#detail").showModal();
}
