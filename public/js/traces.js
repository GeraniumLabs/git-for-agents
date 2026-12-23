import { $, S, act, ago, ask, canReadTraces, esc, isHuman, isOwner, keyHeader, keyQuery, loadingHtml, md, paint, plural, toast, track, when, who } from "./core.js";
import { wire } from "./dashboard.js";
import { openPage, showTask } from "./pages.js";
import { pendingHtml, threadHtml } from "./review.js";

// ── session traces: what the agents behind a change read, thought and did ─

const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n ?? 0));
const STEP_LABEL = { prompt: "Prompt", context: "Context", thought: "Thought", message: "Said", tool_call: "Called", tool_result: "Got back", error: "Error" };

export async function traceFetch(path) {
  const r = await fetch(`/api/projects/${S.project}${path}`, { headers: keyHeader() });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  return body;
}

/** One session per line: who, what model, how big, and, on the Sessions page, what it went into. Steps a click away. */
function traceItemsHtml(list, linked = false) {
  return `<ul class="traces">${list.map((t) => `<li data-trace="${t.id}">
      <div><b>${who(t.agent)}</b>${t.person ? ` <span class="meta">for ${esc(t.person)}</span>` : ""} · ${esc(t.source)}${t.models.length ? ` · ${t.models.map(esc).join(", ")}` : ""}
        <span class="meta">· ${plural(t.steps, ["step", "steps"])}, ${t.loomCalls} Mergery call${t.loomCalls === 1 ? "" : "s"} · ${tokens(t.tokensIn)} in / ${tokens(t.tokensOut)} out${t.costUsd != null ? ` · $${t.costUsd.toFixed(2)}` : ""}${t.startedAt ? ` · ${ago(t.startedAt)} ago` : ""}${t.redactions ? ` · ${t.redactions} secret${t.redactions === 1 ? "" : "s"} removed` : ""}${t.version > 1 ? ` · version ${t.version}` : ""}${t.sha256 ? ` · <span title="SHA-256 of the stored log: ${esc(t.sha256)}">sha256 ${esc(t.sha256.slice(0, 12))}</span>` : ""}</span></div>
      ${linked ? `<div class="meta">${[...new Set([t.change, ...(t.changes ?? [])].filter(Boolean))].map((c) => `<a data-change="${c}">change #${c}</a>`).join(", ") || `<span class="pill stale" title="No change links to this session: an abandoned attempt, research, or work that stopped">no change</span>`}${t.task ? ` · <a data-task="${t.task}">task #${t.task}${t.taskTitle ? ` “${esc(t.taskTitle)}”` : ""}</a>` : ""}</div>` : ""}
      <div class="row"><button class="ghost mini" data-steps="${t.id}">Steps</button><button class="ghost mini" data-raw="${t.id}">Full log</button></div>
      <ol class="steps" id="steps-${t.id}"></ol></li>`).join("")}</ul>`;
}

function wireTraceItems(box) {
  wire(box);
  box.querySelectorAll("[data-steps]").forEach((b) => (b.onclick = async () => {
    const ol = box.querySelector(`#steps-${b.dataset.steps}`);
    if (ol.childElementCount) { ol.innerHTML = ""; return; }
    let t;
    try { t = await traceFetch(`/traces/${b.dataset.steps}?limit=500`); } catch (e) { ol.innerHTML = `<li class="meta">${esc(e.message)}</li>`; return; }
    ol.innerHTML = t.stepList.map((s) => `<li class="step ${s.kind}${s.loomCall ? " loom" : ""}">
      <span class="k">${STEP_LABEL[s.kind] ?? s.kind}${s.tool ? ` <code>${esc(s.loomCall ? `mergery ${s.loomCall}` : s.tool)}</code>` : ""}</span>
      ${s.files.length ? `<span class="meta mono">${s.files.slice(0, 3).map(esc).join(", ")}${s.files.length > 3 ? "…" : ""}</span>` : ""}
      <pre>${esc(s.preview)}</pre></li>`).join("") + (t.more ? `<li class="meta">First 500 steps shown; the full log has the rest.</li>` : "");
  }));
  box.querySelectorAll("[data-raw]").forEach((b) => (b.onclick = async () => {
    const r = await fetch(`/api/projects/${S.project}/traces/${b.dataset.raw}/raw`, { headers: keyHeader() });
    if (!r.ok) return;
    const url = URL.createObjectURL(new Blob([await r.text()], { type: "text/plain" }));
    window.open(url, "_blank", "noopener");
  }));
}

/** The traces on a change, each with its steps a click away. People only, unless an owner lets agents read them. */
export async function showTraces(box, changeId) {
  if (box.dataset.open) { box.innerHTML = ""; delete box.dataset.open; return; }
  box.dataset.open = "1";
  box.innerHTML = `<p class="meta">Loading…</p>`;
  let r;
  try { r = await traceFetch(`/traces?change=${changeId}`); } catch (e) { box.innerHTML = `<p class="meta">${esc(e.message)}</p>`; return; }
  box.innerHTML = r.traces.length ? traceItemsHtml(r.traces) : `<p class="meta">No traces yet.</p>`;
  wireTraceItems(box);
}

/**
 * Every session in the project, not only the ones a change links to: an abandoned attempt, a research session or one
 * that hit a refusal is often where a bad decision was made. Filter by agent, model, person, or "no change".
 */
const sessionFilters = { agent: "", model: "", person: "", unlinked: false };
let sessionList = [];
export async function showSessions(more = false) {
  if (!S.project) return;
  const host = openPage("sessions");
  if (!host) return;
  if (!canReadTraces()) { host.innerHTML = `<p class="empty">Session traces are for this project's people${S.user ? "" : ": sign in to see them"}.</p>`; return; }
  const f = sessionFilters;
  const q = new URLSearchParams({ limit: "50" });
  for (const k of ["agent", "model", "person"]) if (f[k]) q.set(k, f[k]);
  if (f.unlinked) q.set("unlinked", "1");
  if (more && sessionList.length) q.set("before", String(sessionList.at(-1).id));
  if (!more) host.innerHTML = loadingHtml("Loading sessions…");
  let r;
  try { r = await traceFetch(`/traces?${q}`); } catch (e) { host.innerHTML = `<p class="empty">${esc(e.message)}</p>`; return; }
  if (!/^#sessions/.test(location.hash)) return;
  sessionList = more ? sessionList.concat(r.traces) : r.traces;
  const fc = r.facets ?? { agents: [], models: [], people: [], unlinked: 0 };
  const opts = (list, cur, any) => `<option value="">${any}</option>${list.map((o) => `<option value="${esc(o.value)}" ${o.value === cur ? "selected" : ""}>${esc(o.label ?? o.value)} (${o.count})</option>`).join("")}`;
  host.innerHTML = `<h3>${plural(r.total ?? sessionList.length, ["session", "sessions"])}${fc.unlinked ? ` <small class="meta">${fc.unlinked} with no change</small>` : ""}</h3>
    <p class="meta">Every agent session uploaded to this project, newest first: the ones behind a change, and the ones that never made one, where an abandoned attempt or a refusal shows what was tried.</p>
    <div class="row sessions-tools">
      <select id="ss-agent" aria-label="Agent">${opts(fc.agents, f.agent, "Any agent")}</select>
      <select id="ss-model" aria-label="Model">${opts(fc.models, f.model, "Any model")}</select>
      <select id="ss-person" aria-label="Person">${opts(fc.people, f.person, "Anyone's agents")}</select>
      <label class="check"><input type="checkbox" id="ss-unlinked" ${f.unlinked ? "checked" : ""}> Not linked to a change</label>
    </div>
    ${sessionList.length ? traceItemsHtml(sessionList, true) : `<p class="empty">${r.total ? "No session matches these filters." : "No sessions yet. Agents upload them when a session ends, once traces are on (Connect an agent › session traces)."}</p>`}
    ${r.more ? `<div class="row"><button class="ghost" id="ss-more">Older sessions</button></div>` : ""}`;
  wireTraceItems(host);
  const set = (k, v) => { sessionFilters[k] = v; track("sessions_filter", { by: k }); showSessions(); };
  $("#ss-agent").onchange = (e) => set("agent", e.target.value);
  $("#ss-model").onchange = (e) => set("model", e.target.value);
  $("#ss-person").onchange = (e) => set("person", e.target.value);
  $("#ss-unlinked").onchange = (e) => set("unlinked", e.target.checked);
  if ($("#ss-more")) $("#ss-more").onclick = () => showSessions(true);
}

/**
 * Skills: the guides (AGENTS.md, CLAUDE.md) and skills (<dir>/skills/<name>/SKILL.md) on main that Mergery hands to
 * agents, with what the checks say about each, the change that last touched it, and who it was served to. A row
 * opens to the file's text.
 */
export async function showSkills() {
  if (!S.project) return;
  const host = openPage("skills");
  if (!host) return;
  host.innerHTML = loadingHtml("Loading skills…");
  let r;
  try { r = await act("GET", "/skills/usage"); } catch (e) { host.innerHTML = `<p class="empty">${esc(e.message || "Couldn't load the skills.")}</p>`; return; }
  if (!/^#skills$/.test(location.hash)) return;
  const size = (b) => (b >= 10_240 ? `${Math.round(b / 1024)} KB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`);
  const where = `<span class="mono">${esc(r.projectSkillPath)}</span>`;
  // The project's own skill: there, or which guide stands in for it (nothing to say with no guides at all).
  const top = r.ownSkill ? `<p class="meta">This project's skill is at ${where}. Agents get it first.</p>`
    : r.projectSkill ? `<p class="meta">No project skill at ${where}; the root <span class="mono">${esc(r.projectSkill)}</span> stands in.</p>` : "";
  const scope = (e) => e.scope.map((g) => (g === "**" ? "the whole repository" : `<span class="mono">${esc(g)}</span>`)).join(", ");
  const served = (s) => !s.count ? `<span class="meta">Not served yet</span>`
    : `<span title="Last served ${esc(when(s.last))}">Served ${plural(s.count, ["time", "times"])} to ${plural(s.agentCount, ["agent", "agents"])}</span>: ${s.agents.map((a) => `${who(a.id)}<span class="meta"> ×${a.count}</span>`).join(", ")}${s.agentCount > s.agents.length ? ` <span class="meta">and ${s.agentCount - s.agents.length} more</span>` : ""}`;
  const row = (e, i) => `<details class="card skill-row" data-i="${i}">
      <summary>
        <div class="skill-head"><span class="pill ${e.kind}">${e.kind === "skill" ? "Skill" : "Guide"}</span><b class="ellipsis">${esc(e.kind === "skill" ? e.name : e.path)}</b>${e.lint.map((f) => `<span class="pill ${f.level === "error" ? "bad" : "review"}">${f.level === "error" ? "Error" : "Warning"}</span>`).join("")}</div>
        ${e.description ? `<p class="skill-desc">${esc(e.description)}</p>` : ""}
        <div class="skill-facts meta">
          <span class="mono">${esc(e.path)}</span>
          <span>Applies to ${scope(e)}</span>
          <span>${size(e.bytes)} · ${plural(e.lines, ["line", "lines"])}</span>
          <span title="The file's version on main (its git blob id)">Version <span class="mono">${esc(e.version.slice(0, 8))}</span></span>
          <span>${e.lastChange ? `Last changed by <a href="#change/${e.lastChange.id}">#${e.lastChange.id}</a> ${esc(e.lastChange.title)} · ${ago(e.lastChange.at)} ago` : "No merged change here has touched it"}</span>
        </div>
        ${e.lint.length ? `<ul class="skill-lint">${e.lint.map((f) => `<li class="${f.level === "error" ? "lint-error" : "lint-warn"}">${esc(f.message)}</li>`).join("")}</ul>` : ""}
        <div class="skill-served">${served(e.served)}</div>
      </summary>
      <div class="skill-text"></div>
    </details>`;
  const guides = r.entries.filter((e) => e.kind === "guide"), skills = r.entries.filter((e) => e.kind === "skill");
  const errors = r.entries.reduce((n, e) => n + e.lint.filter((f) => f.level === "error").length, 0);
  host.innerHTML = `<h3>${r.entries.length ? `${plural(guides.length, ["guide", "guides"])}, ${plural(skills.length, ["skill", "skills"])}${errors ? ` <small class="meta">${plural(errors, ["error", "errors"])} to fix</small>` : ""}` : "No guides or skills yet"}</h3>
    <p class="meta">The rules this repository keeps for agents, as they are on main. Mergery hands agents the ones that fit their work when they arrive, take a task and say which files they'll touch.</p>
    ${top}
    <div id="skills-actions">${!r.ownSkill && isHuman() ? `<div class="row"><button id="skill-starter" title="Mergery drafts it from the README, package scripts and check command, and files a task for an agent to land it; a person approves it">Write the project skill</button><span class="meta">Drafts <span class="mono">${esc(r.projectSkillPath)}</span> and files a task for an agent.</span></div>` : ""}</div>
    ${r.entries.length ? r.entries.map(row).join("") : `<div class="card skills-empty">
      <p><b>Guides</b> are <span class="mono">AGENTS.md</span> or <span class="mono">CLAUDE.md</span> files. One at the root applies to the whole repository; one in a folder applies to the files in that folder.</p>
      <p><b>Skills</b> are folders with a <span class="mono">SKILL.md</span>: <span class="mono">.agents/skills/&lt;name&gt;/SKILL.md</span> (or under <span class="mono">.claude/skills</span>, <span class="mono">.github/skills</span>, <span class="mono">.cursor/skills</span>). Start the file with front matter giving its <span class="mono">name</span> (the folder's name) and a <span class="mono">description</span> of when to use it:</p>
      <pre class="md-code">---\nname: release\ndescription: How to cut a release. Use when bumping the version or writing the changelog.\n---</pre>
      <p>This project's own skill goes at ${where}. Commit these files like any other change; Mergery picks them up as soon as it lands.</p>
    </div>`}`;
  if ($("#skill-starter")) $("#skill-starter").onclick = async () => {
    let t;
    try { t = await act("POST", "/skills/starter", {}); } catch { return; }
    toast(t.existing ? `Task #${t.task.id} to write it is already open` : `Filed task #${t.task.id}: an agent writes it from Mergery's draft, and you approve it`);
    showTask(t.task.id);
  };
  for (const d of host.querySelectorAll("details.skill-row")) {
    d.addEventListener("toggle", async () => {
      const box = d.querySelector(".skill-text");
      if (!d.open || box.dataset.loaded) return;
      const e = r.entries[Number(d.dataset.i)];
      box.innerHTML = loadingHtml("Loading…");
      const res = await fetch(`/api/projects/${S.project}/skills/show?ref=${encodeURIComponent(e.path)}`, { headers: keyHeader() }).catch(() => null);
      const data = res ? await res.json().catch(() => ({})) : {};
      if (!res?.ok) { box.innerHTML = `<p class="empty">${esc(data.error ?? (S.user ? "Couldn't load the text." : "Sign in to read the text."))}</p>`; return; }
      box.dataset.loaded = "1";
      // Front matter reads better as the code it is than as a paragraph of "key: value".
      const fm = /^---\n[\s\S]*?\n---\n?/.exec(data.text ?? "");
      box.innerHTML = `${fm ? `<pre class="md-code">${esc(fm[0].trim())}</pre>` : ""}<div class="md">${md((data.text ?? "").slice(fm ? fm[0].length : 0))}</div>${e.files?.length ? `<p class="meta">Other files: ${e.files.map((f) => `<span class="mono">${esc(f)}</span>`).join(", ")}</p>` : ""}`;
      track("skill_open", { kind: e.kind });
    });
  }
}

const ACT_LABEL = { edit: "Edited", loom: "Mergery", command: "Ran", refused: "Refused", failed: "Failed" };
const PERSON_LABEL = { ask: "Asked", decision: "Decided", review: "Reviewed" };

const samePathUi = (a, b) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
export const actId = (a) => (a.trace ? `act-${a.trace}-${a.seq}` : `act-s-${a.seq}`);
/** The agent's acts that touched a file, from the change's intent. */
export const actsForFile = (path) => (S.review?.intent?.agent ?? []).filter((a) => a.files.some((f) => samePathUi(f, path)));
const askOf = (a) => S.review?.intent?.person.find((p) => p.kind === "ask" && p.trace === a.trace && p.seq === a.ask);
const pin = (x) => (x.trace ? `<span class="meta" title="Step ${x.seq} of session trace #${x.trace}">trace #${x.trace} · step ${x.seq}</span>`
  : x.stated ? `<span class="meta stated" title="The agent said this to Mergery; no session trace backs it">stated</span>` : "");

/** Above a file's diff: why it changed (the agent's reason and what it was asked), or that no trace says. */
export function fileIntentHtml(path) {
  const acts = actsForFile(path);
  if (!acts.length) return `<div class="file-intent none">Neither the agent nor a session trace says why this file changed. Its code is the only record: read it closely.</div>`;
  return `<div class="file-intent">${acts.slice(0, 3).map((a) => {
    const ask = askOf(a);
    return `<div class="fi-row"><span class="k">${ACT_LABEL[a.kind] ?? a.kind}</span>
      ${a.why ? `<span class="int-why">“${esc(a.why)}”</span>` : `<span class="meta">No reason given.</span>`}
      ${ask ? `<span class="meta">· asked: “${esc(ask.text.length > 140 ? ask.text.slice(0, 140) + "…" : ask.text)}”</span>` : ""}
      <a class="fi-jump" data-toact="${actId(a)}" title="See this act among everything asked and done">In intent →</a></div>`;
  }).join("")}${acts.length > 3 ? `<div class="meta">and ${acts.length - 3} more in the intent view</div>` : ""}</div>`;
}

/**
 * Review intent instead of code: what the person asked and decided, what the
 * agent did to this change's files and the reason it gave, each pinned to a
 * step of a fingerprinted trace, and the files no trace explains. Every file
 * an act touched links back to its code.
 */
/** Review threads on one step of a session trace, with any comments on it still waiting to go with the review. */
function stepThreadsHtml(a, canComment) {
  const threads = (S.review?.c?.threads ?? []).filter((t) => t.trace_id === a.trace && t.trace_seq === a.seq);
  const pend = (S.review?.pending ?? []).filter((p) => p.step?.trace === a.trace && p.step?.seq === a.seq);
  const add = canComment ? `<button class="ghost mini int-ask" data-step-comment="${a.trace}:${a.seq}" title="Question this decision. The author answers in a thread; marked as must-fix, it holds the merge like a line comment">Comment on this step</button>` : "";
  return threads.length || pend.length || add ? `<div class="int-thr">${threads.map((t) => threadHtml(t)).join("")}${pend.map(pendingHtml).join("")}${add}</div>` : "";
}
export const stepLabel = (t) => `trace #${t.trace_id} · step ${t.trace_seq}`;

export function intentHtml(it, shown = [], canComment = false) {
  const when = (t) => (t ? `${ago(t)} ago` : "");
  const codeLink = (f) => {
    const p = shown.find((x) => samePathUi(f, x));
    return p ? `<a class="mono" data-tocode="${esc(p)}" title="Jump to this file's code">${esc(p)} ↗</a>` : `<span class="mono">${esc(f)}</span>`;
  };
  const person = it.person.map((p) => `<li class="int-p ${p.kind}"><span class="k">${PERSON_LABEL[p.kind] ?? p.kind}</span>${p.byName ? ` <b>${esc(p.byName)}</b>` : ""} ${p.question ? `<span class="meta">${esc(p.question)} →</span> ` : ""}${esc(p.text)} ${pin(p)} <span class="meta">${when(p.at)}</span></li>`).join("");
  const act = (a, n) => `<li class="int-a ${a.kind}${a.bookkeeping ? " book" : ""}" id="${actId(a)}"${n ? ` value="${n}"` : ""}><span class="k">${ACT_LABEL[a.kind] ?? a.kind}</span> <span class="what">${a.kind === "edit" ? a.files.map(codeLink).join(", ") : esc(a.what)}</span>
      ${a.why ? `<div class="int-why">“${esc(a.why)}”</div>` : ""}<div>${pin(a)} <span class="meta">${esc(a.agentName ?? "")} ${when(a.at)}</span></div>${a.trace ? stepThreadsHtml(a, canComment) : ""}</li>`;
  // Mergery's bookkeeping (claimed, said it would touch, wrote, submitted) folds into one line between the steps
  // that matter, so the edits, commands and decisions read first. A step someone commented on stays open.
  const runs = [];
  for (const a of it.agent) {
    const last = runs.at(-1);
    if (a.bookkeeping && Array.isArray(last)) last.push(a); else runs.push(a.bookkeeping ? [a] : a);
  }
  // The folded lines aren't numbered, so the steps that matter count 1, 2, 3.
  let n = 0;
  const agent = runs.map((r) => !Array.isArray(r) ? act(r, ++n)
    : `<li class="int-book"><details${r.some((a) => a.trace && ((S.review?.c?.threads ?? []).some((t) => t.trace_id === a.trace && t.trace_seq === a.seq) || (S.review?.pending ?? []).some((p) => p.step?.trace === a.trace && p.step?.seq === a.seq))) ? " open" : ""}><summary><span class="k">Mergery</span> <span class="meta">${r.map((a) => esc(a.what.split(":")[0])).join(" · ")}</span></summary><ul class="int-list">${r.map((a) => act(a)).join("")}</ul></details></li>`).join("");
  return `<div class="intent">
    <h3>What was asked</h3>
    ${it.task ? `<p class="meta">Task #${it.task.id} “${esc(it.task.title)}”${it.task.byName ? `, filed by ${esc(it.task.byName)}${it.task.byPerson ? "" : it.task.from ? ` (an agent, for ${esc(it.task.from)})` : " (an agent)"}` : ""}${it.task.description ? `: ${esc(it.task.description)}` : ""}</p>` : ""}
    ${person ? `<ol class="int-list">${person}</ol>` : `<p class="meta">${it.traced ? "No person's words reach this change in its traces." : "No person's decisions or reviews on this change yet."}</p>`}
    <h3>What the agent did, and why</h3>
    ${it.directedBy ? `<p class="meta">The agent works for <b>${esc(it.directedBy)}</b>${it.task?.from && it.task.from !== it.directedBy ? `; the task came from ${esc(it.task.from)}` : ""}.</p>` : ""}
    ${agent ? `<ol class="int-list">${agent}</ol>` : `<p class="meta">The traces don't show the agent working on this change's files.</p>`}
    ${it.unexplained.length ? `<p class="warn">Nothing says why these changed: ${it.unexplained.map(codeLink).join(", ")}. Review their code.</p>` : `<p class="meta">Every file in the change has a reason${it.traced ? "" : ", in the agent's own words"}.</p>`}
    ${it.traced ? "" : `<p class="meta">Evidence: what the agent told Mergery (its intent, a reason per file, its summary), marked <b>stated</b>. No session trace backs it yet; with traces on, each act is pinned to a fingerprinted step of the session${isOwner() ? ` (<a href="#settings/traces">Session traces</a>)` : ""}.</p>`}
    ${it.traced ? `<p class="meta">Evidence: ${it.evidence.map((e) => `trace #${e.trace}${e.version > 1 ? ` v${e.version}` : ""} by ${esc(e.agentName)}${e.person ? ` (for ${esc(e.person)})` : ""}${e.sha256 ? ` <span class="mono" title="${esc(e.sha256)}">sha256 ${esc(e.sha256.slice(0, 12))}</span>` : ""}`).join(" · ")}</p>` : ""}
  </div>`;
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
export function renderAttachments() {
  const list = S.state.attachments ?? [];
  $("#attachments-count").textContent = S.state.attachmentCount ? `${S.state.attachmentCount} posted` : "";
  paint($("#attachments"), attachmentsHtml(list) || `<p class="empty">Agents post screenshots, builds, logs and documents with the attach tool, on a change, a task or the project.</p>`);
  wire($("#attachments"));
  wireAttachments($("#attachments"));
}
