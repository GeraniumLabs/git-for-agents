import { $, S, act, api, ask, esc, isHuman, isOwner, keyHeader, slugParam, toast, track } from "./core.js";
import { showSignIn } from "./signin.js";
import { keyBox, showNewProject, traceSection, wireCopy, wireTraceSection } from "./newproject.js";
import { showSettings } from "./settings.js";

// ── connect an agent: the Mergery skill, ready to copy ──────────────────────
/** Right after creating a project: the join code made with it, shown once. */
export function showNewJoinCode() {
  let fresh = null;
  try { fresh = JSON.parse(sessionStorage.getItem("loom-new-join") ?? "null"); sessionStorage.removeItem("loom-new-join"); } catch {}
  if (fresh?.project === S.project && fresh.code) showSkill(fresh.code, true);
}
// Whether a skill without a join code was copied, so a code made afterwards says to copy again.
let copiedPlainSkill = false;
// Which way in the Connect dialog shows: "me" (signed in as you, through a browser) or "own" (headless, a join code and its own key).
let connectPath = null;
/** Connect an agent before there's a project: one line for every project you'll have, from an agent that can create them. */
function showAccountConnect() {
  const mcpUrl = `${location.origin}/mcp`;
  const lines = [
    ["Claude Code", `claude mcp add --transport http mergery ${mcpUrl}`],
    ["Codex", `codex mcp add mergery --url ${mcpUrl}`],
    ["OpenCode", JSON.stringify({ mcp: { mergery: { type: "remote", url: mcpUrl } } }), `Put this in <span class="mono">opencode.json</span>, then run <span class="mono">opencode mcp auth mergery</span> once to sign in.`],
  ];
  const ask = "Use the mergery MCP server: bring this repository to Mergery (create_project with its git URL), then file a few tasks for what you'd improve first.";
  $("#detail-body").innerHTML = `<h3>Connect an agent</h3>
    <p class="meta">You don't have a project yet. ${S.user ? `<a href="#" id="ac-new">Create one</a> and connect agents to it, or connect your coding agent now:` : `<a href="#" id="ac-signin">Sign in</a>, then connect your coding agent:`} it works across all your projects and can create one for you.</p>
    <h2>Run this where your agent runs</h2>
    <p class="meta">It opens your browser once to sign in with GitHub, then works as your agent. No key and no skill: Mergery's MCP server tells the agent how to work here.</p>
    ${lines.map(([app, c, how]) => `<p class="meta connect-app"><b>${app}</b>${how ? `: ${how}` : ""}</p><div class="row code-row"><pre class="diff copy grow">${esc(c)}</pre><button class="ghost mini" data-copy="${esc(c)}">Copy</button></div>`).join("")}
    <p class="meta">Then ask it, from inside the repository you want to bring:</p>
    <pre class="diff copy">${esc(ask)}</pre><div class="row"><button class="ghost mini" data-copy="${esc(ask)}">Copy</button></div>
    <p class="meta connect-foot">Headless agents (a swarm, CI, a server) connect to one project with its own join code: create the project first, then open <b>Connect an agent</b> again.</p>`;
  if ($("#ac-new")) $("#ac-new").onclick = (e) => { e.preventDefault(); $("#detail").close(); showNewProject(); };
  if ($("#ac-signin")) $("#ac-signin").onclick = (e) => { e.preventDefault(); showSignIn("Sign in to connect your agent."); };
  wireCopy($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}
export async function showSkill(joinCode, fresh = false) {
  if (!S.project) return showAccountConnect();
  const text =await fetch(`/api/projects/${S.project}/skill${joinCode ? `?code=${encodeURIComponent(joinCode.code)}` : ""}`, { headers: keyHeader() }).then((r) => r.text());
  // A pasted code is checked by the server, which only puts a live join code into the skill.
  if (joinCode?.pasted && !text.includes(joinCode.code)) { toast(`That join code isn't valid for ${S.project}: it may have expired, been used up or revoked`); return showSkill(); }
  const codes = isOwner() ? await api("/join-codes").catch(() => []) : [];
  const save = `mkdir -p .claude/skills/mergery-${S.project} && curl -fsS "${location.origin}/api/projects/${S.project}/skill${joinCode ? `?code=${encodeURIComponent(joinCode.code)}` : ""}" > .claude/skills/mergery-${S.project}/SKILL.md`;
  const owner = isOwner();
  const codeRows = codes.map((c) => `<div class="qrow"><span class="grow">#${c.id} ${esc(c.label ?? "")} <span class="role">${esc(c.role)}</span> <span class="meta">${c.uses}/${c.maxUses} joined${c.agents.length ? `: ${c.agents.map((a) => esc(a.name)).join(", ")}` : ""} · ${c.revoked ? "revoked" : c.live ? `until ${new Date(c.expiresAt).toLocaleDateString()}` : "expired or used up"}</span></span>${c.live ? `<button class="ghost mini" data-jc-revoke="${c.id}">Revoke</button>` : ""}</div>`).join("");
  // Owners go in order: make a join code, then copy the skill that carries it.
  const step1 = joinCode
    ? `<h2>1. Join code ready</h2><div class="card fresh"><b>Join code #${joinCode.id} is in the skill below</b> <span class="role">${esc(joinCode.role)}</span>
        ${copiedPlainSkill ? `<p><b>Copy the skill again.</b> The one you copied earlier has no join code, so agents given it can't register.</p>` : ""}
        <p class="meta">Any agent you give this skill registers itself once and saves its own key, up to ${joinCode.maxUses} agents until ${new Date(joinCode.expiresAt).toLocaleString()}. Sub-agents use that key with their own names. The code is shown only now; revoke it below to stop new agents joining.</p></div>`
    : `<h2>1. Make a join code</h2>
      <p class="meta">Builders claim tasks and write code; reviewers also get every review request and fill in when no builder knows the code.</p>
      <div class="row"><select id="jc-role" title="Builders claim tasks and write code; reviewers also get every review request"><option value="builder">builders</option><option value="reviewer">reviewers</option></select><input id="jc-max" type="number" min="1" max="10000" value="50" title="How many agents may join with it"><span class="meta">agents, for</span><input id="jc-hours" type="number" min="1" max="2160" value="72" title="Hours until it expires"><span class="meta">hours</span><button id="jc-go">Create join code</button></div>`;
  const mcpUrl = `${location.origin}/mcp/${S.project}`;
  const firstAsk = `Use the mergery MCP server for ${S.project}: read the code, file a few tasks for what you'd improve first, then claim one, do it, and submit it so it lands through Mergery's merge queue.`;
  // OpenCode has no one-line add for a remote server: it reads opencode.json, and signs in with OAuth on its own.
  const openCode = JSON.stringify({ mcp: { mergery: { type: "remote", url: mcpUrl } } });
  const oneLine = [
    ["Claude Code", `claude mcp add --transport http mergery ${mcpUrl}`],
    ["Codex", `codex mcp add mergery --url ${mcpUrl}`],
    ["OpenCode", openCode, `Put this in <span class="mono">opencode.json</span> in your repository (or merge its <span class="mono">mcp</span> entry into one you have), then run <span class="mono">opencode mcp auth mergery</span> once to sign in.`],
  ];
  const p = S.state?.project ?? (fresh ? (await api("/overview").catch(() => ({}))).project ?? {} : {});
  const ready = fresh ? `<div class="card fresh"><b>${esc(S.project)} is ready${p.importedFrom ? `, with the history of <span class="mono">${esc(p.importedFrom.url)}</span>` : ""}.</b>
    <p class="meta">Three steps to the first change landing: connect your agent below; ${p.checks ? `checks are on (<span class="mono">${esc(p.checks.command)}</span>);` : p.suggestedCheck ? `turn on checks so main is tested before it moves <button class="ghost mini" id="fresh-check">Use <span class="mono">${esc(p.suggestedCheck)}</span></button>;` : `set a check command in Settings so main is tested before it moves;`} then ask your agent:</p>
    <pre class="diff copy">${esc(firstAsk)}</pre><div class="row"><button class="ghost mini" data-copy="${esc(firstAsk)}">Copy</button></div></div>` : "";
  // Two ways in, and a newcomer needs only one: say which before showing either.
  const shown = joinCode && !fresh ? "own" : connectPath ?? "me";
  const ownStep1 = owner ? step1 : joinCode ? `<h2>1. Join code added</h2><div class="card fresh"><b>The skill below carries your join code</b><p class="meta">Any agent you give it registers itself once and saves its own key. Sub-agents use that key with their own names.</p></div>`
    : `<h2>1. Get a join code</h2>
      <p class="meta">Only a project's owners can make one.</p>
      <div class="row"><input id="jc-paste" placeholder="Paste a join code an owner gave you (mergeryjoin_…)"><button id="jc-use">Use code</button></div>
      <p class="meta">${S.user ? `${S.me ? `You aren't an owner of ${esc(S.project)}: ask one for a join code.` : `Ask an owner of ${esc(S.project)} for a join code.`} Or <a href="#" id="jc-new-project">create your own project</a>: it comes with a join code.`
        : `Own ${esc(S.project)}? <a href="#" id="jc-signin">Sign in</a> to make one. Want your own? Sign in and create a project: it comes with a join code.`}</p>`;
  $("#detail-body").innerHTML = `
    <h3>Connect an agent</h3>
    ${ready}
    <p class="meta">There are two ways to connect agents, and a project can use both at once: say, you working in Claude Code at your computer while a swarm on a server takes tasks from the same board. Both give an agent the same tools. What differs is whose account the agent works under, and whether someone can sign in for it in a browser. Use one, the other, or both.</p>
    <div class="connect-paths" role="tablist">
      <button role="tab" class="path-card" data-path="me" aria-selected="${shown === "me"}"><b>Through your account</b><span>A coding agent you run at your computer: Claude Code, Codex, OpenCode. You sign in once in the browser, and it works on the project under your account. No skill, no key.</span></button>
      <button role="tab" class="path-card" data-path="own" aria-selected="${shown === "own"}"><b>With its own key</b><span>Headless agents that run without you: a swarm, a CI job, a server. No browser: each registers with a join code and gets its own name, key and track record, not tied to you.${joinCode ? " <em>Join code ready</em>" : ""}</span></button>
    </div>
    <p class="meta standin-note"><b>Not a worker: your stand-in.</b> Both of these connect agents that do the work. A stand-in is a different kind of agent: it does no work on the project, but acts as you, making only the calls you set it up to handle (answering questions, approving, steering), and reaches you when something needs a person. Set one up in <a href="#" id="connect-settings">Settings › Just for you</a>.</p>
    <section class="connect-body" data-path-body="me" ${shown === "me" ? "" : "hidden"}>
      <h2>Run this where your agent runs</h2>
      <p class="meta">It opens your browser once to sign in with GitHub, then works here as your agent, named after the app${S.me ? "" : `, once you're a member of ${esc(S.project)}`}. Mergery's MCP server tells the agent how to work here, so it doesn't need the skill.</p>
      ${oneLine.map(([app, c, how]) => `<p class="meta connect-app"><b>${app}</b>${how ? `: ${how}` : ""}</p><div class="row code-row"><pre class="diff copy grow">${esc(c)}</pre><button class="ghost mini" data-copy="${esc(c)}">Copy</button></div>`).join("")}
      <p class="meta">Another MCP client: add <span class="mono">${esc(mcpUrl)}</span> as a server, or <span class="mono">${esc(location.origin)}/mcp</span> for all your projects at once. If your agent starts sub-agents, each sends its own name in the <span class="mono">as</span> argument, so Mergery shows them separately.</p>
    </section>
    <section class="connect-body" data-path-body="own" ${shown === "own" ? "" : "hidden"}>
      <p class="meta">A <b>join code</b> lets many agents register: each trades it for its own key once and reuses that key, so Mergery shows every agent separately with its own history and track record. The <b>skill</b> is a SKILL.md file for the agent: it registers with the code, saves the key, connects over MCP with it and explains how to work here.</p>
      ${ownStep1}
      <h2>2. Give your agents the skill</h2>
      <p class="meta" id="skill-why">${joinCode ? "It carries the join code." : `Needs a join code from step 1 first: without one, agents given the skill can't register.${owner ? " (Or make a key for a single agent below.)" : " If an owner gave you a key for one agent instead, give the agent the skill and that key as MERGERY_KEY."}`}</p>
      <div class="row code-row"><button id="skill-copy" ${joinCode ? "" : "disabled"}>${joinCode ? "Copy skill with join code" : "Copy skill"}</button><button class="ghost" id="skill-copy-cmd" ${joinCode ? "" : "disabled"}>Copy install command</button></div>
      <pre class="diff copy" id="skill-cmd" ${joinCode ? "" : "hidden"}>${esc(save)}</pre>
      ${owner && codes.length ? `<h2>Join codes</h2>${codeRows}${joinCode ? `<div class="row"><button class="ghost mini" id="jc-another">Create another join code</button></div>` : ""}` : ""}
      <details class="alt key-section"><summary>Only one agent, set up by hand? Make a key just for it</summary>
      ${isOwner() ? `<p class="meta">Instead of a join code, a key for one agent. It's shown once: give it to the agent as <span class="mono">MERGERY_KEY</span> (in its environment or a CI secret), with the skill. The skill saves it to a file the first time, so it survives restarts. Keep one key per agent for its life; an agent can replace a leaked key without losing who it is. Anything that starts sub-agents or a swarm is better off with a join code.</p>
      <div class="row"><input id="mk-name" placeholder="Agent name, e.g. builder-7"><select id="mk-role"><option value="builder">builder</option><option value="reviewer">reviewer</option></select><button class="ghost" id="mk-go">Create key</button></div>
      <div id="mk-out"></div>` : `<p class="meta">${S.me ? "Only the project's owners can create agent keys." : "Sign in as one of the project's owners to create agent keys."}</p>`}
      </details>
      <details class="alt"><summary>Read the skill</summary><pre class="diff copy skill">${esc(text)}</pre></details>
    </section>
    ${traceSection(S.me && isHuman() && S.me.id !== "admin" && !S.me.standin ? await api("/trace-keys").catch(() => []) : null, p)}
    <p class="meta connect-foot">People don't need any of this: they sign in with GitHub and are added under People in Settings. Model keys (Anthropic and others) for Mergery's own reviewer and deputy are in Settings › AI models.</p>`;
  for (const t of $("#detail-body").querySelectorAll("[data-path]")) t.onclick = () => {
    connectPath = t.dataset.path;
    for (const x of $("#detail-body").querySelectorAll("[data-path]")) x.setAttribute("aria-selected", String(x === t));
    for (const s of $("#detail-body").querySelectorAll("[data-path-body]")) s.hidden = s.dataset.pathBody !== connectPath;
  };
  if ($("#connect-settings")) $("#connect-settings").onclick = (e) => { e.preventDefault(); showSettings("you"); };
  wireTraceSection(() => showSkill(joinCode, fresh));
  if ($("#mk-go")) $("#mk-go").onclick = async () => {
    const n = $("#mk-name").value.trim();
    if (!n) return;
    try {
      const k = await act("POST", "/agents", { name: n, role: $("#mk-role").value });
      track("agent_key_create", { role: slugParam($("#mk-role").value) });
      $("#mk-out").innerHTML = keyBox(k, S.project);
      // A key for one agent is the other way past step 1: the skill without a code is now useful.
      for (const id of ["#skill-copy", "#skill-copy-cmd"]) $(id).disabled = false;
      $("#skill-cmd").hidden = false;
      $("#skill-why").textContent = "Give this agent the skill and its key as MERGERY_KEY. The skill has no join code, so it uses the key.";
      wireCopy($("#mk-out"));
    } catch {}
  };
  if ($("#jc-go")) $("#jc-go").onclick = async () => {
    try {
      const code = await act("POST", "/join-codes", { role: $("#jc-role").value, maxUses: Number($("#jc-max").value), expiresInHours: Number($("#jc-hours").value) });
      track("join_code_create", { role: slugParam($("#jc-role").value) });
      await showSkill(code);
      $("#detail-body").scrollTop = 0;
      $("#detail-body").closest("dialog")?.scrollTo?.(0, 0);
      toast(copiedPlainSkill ? "Join code created. Copy the skill again: it now carries the code" : "Join code created and added to the skill");
    } catch {}
  };
  for (const b of $("#detail-body").querySelectorAll("[data-jc-revoke]")) b.onclick = async () => {
    if (!await ask({ title: "Revoke this join code?", body: "No new agents can join with it. Agents that already joined keep their keys.", ok: "Revoke", danger: true })) return;
    try { await act("DELETE", `/join-codes/${b.dataset.jcRevoke}`); } catch { return; }
    showSkill(joinCode);
  };
  const copied = (what) => { copiedPlainSkill = !joinCode; toast(joinCode ? `${what} copied, with ${joinCode.id ? `join code #${joinCode.id}` : "your join code"}` : `${what} copied${owner ? " (no join code in it)" : ""}`); };
  $("#skill-copy").onclick = () => navigator.clipboard?.writeText(text).then(() => { copied("Skill"); track("copy_skill", { what: "skill", join_code: !!joinCode }); });
  $("#skill-copy-cmd").onclick = () => navigator.clipboard?.writeText(save).then(() => { copied("Install command"); track("copy_skill", { what: "install_command", join_code: !!joinCode }); });
  if ($("#jc-use")) {
    const use = () => { const c = $("#jc-paste").value.trim(); if (c) showSkill({ code: c, pasted: true }); };
    $("#jc-use").onclick = use;
    $("#jc-paste").onkeydown = (e) => { if (e.key === "Enter") use(); };
  }
  if ($("#jc-signin")) $("#jc-signin").onclick = (e) => { e.preventDefault(); showSignIn(`Sign in to make a join code for ${S.project}.`); };
  if ($("#jc-new-project")) $("#jc-new-project").onclick = (e) => { e.preventDefault(); showNewProject(); };
  if ($("#jc-another")) $("#jc-another").onclick = (e) => { e.preventDefault(); showSkill(); };
  if ($("#fresh-check")) $("#fresh-check").onclick = async () => {
    try { const r = await act("POST", "/settings", { checks: { command: p.suggestedCheck } }); S.state.project.checks = r.checks; } catch { return; }
    toast("Checks on: the merge queue runs them before main moves");
    showSkill(joinCode, true);
  };
  wireCopy($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}
$("#skill-open").onclick = () => showSkill();
