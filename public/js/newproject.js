import { $, PLACEMENTS, S, act, ago, api, ask, esc, isOwner, site, slugParam, toast, track } from "./core.js";
import { loadUser, showSignIn } from "./signin.js";

// ── new projects ────────────────────────────────────────────────────────
// ── optional session traces: a person's hook uploads their agent's sessions ──
// Agents with a hook the installer sets up, and the name their uploads go under.
const TRACE_AGENTS = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode" };
function traceInstall(key, kind) {
  return `mkdir -p ~/.loom && curl -fsS ${location.origin}/trace-hook.mjs -o ~/.loom/trace-hook.mjs && node ~/.loom/trace-hook.mjs --install ${location.origin} ${S.project} ${key.key} --for ${kind}`;
}
/** Session traces, for every agent that makes decisions however it connects. keys: this person's trace keys, or null when the
 *  viewer can't make one; p: the project, for whether it collects traces. One switch: on, agents stream their sessions over
 *  OpenTelemetry with the settings below, and any agent that doesn't is asked to attach its session when it submits. */
export function traceSection(keys, p = S.state?.project ?? {}) {
  const on = !!p.traces?.askAll;
  const intro = `<h2>Session traces <small>from every agent that makes decisions</small></h2>
    <p class="meta">A trace is an agent's session: what it was asked, what it did and why. Reviewers switch a change to <b>Intent</b> and see it pinned to the code. Secrets are removed before anything is stored, and only the project's people can read traces.</p>`;
  const status = `<p class="meta">${on ? "<b>On.</b> Agents send their sessions while they work, with the settings below. An agent that doesn't is asked to attach its session when it submits a change." : "<b>Off.</b> Nothing is collected."}</p>
    ${isOwner() ? `<div class="row"><button class="${on ? "ghost" : ""}" id="tr-ask-all">${on ? "Stop collecting session traces" : "Collect session traces"}</button></div>` : on ? "" : `<p class="meta">The project's owners turn this on.</p>`}`;
  if (!on && !keys?.length) return `${intro}${status}`;
  const setup = `<p class="meta connect-app"><b>Send an agent's sessions</b></p>
    <p class="meta">Claude Code and Codex report their sessions over OpenTelemetry as they work. Point them here once and every session, in every repository, arrives on its own, before review: nothing to install, and it works anywhere you can set a variable (your shell, CI, a hosted environment).</p>
    <div class="row"><select id="tr-otel-agent" title="The agent to send sessions from"><option value="claude-code">Claude Code</option><option value="codex">Codex</option></select>
    ${keys ? `<button class="ghost" id="tr-otel-mine">Settings for my agent</button>` : ""}<button class="ghost" id="tr-otel-key">Settings for an agent with its own key</button></div>
    <div id="tr-otel-out"></div>`;
  const rows = (keys ?? []).map((k) => `<div class="qrow"><span class="grow">${k.kind === "other" ? "<b>Your agents are asked to attach their traces</b>" : `Key for <b>${esc(k.agent)}</b>`} <span class="meta">${k.person !== S.me.id ? `${esc(k.personName)} · ` : ""}since ${new Date(k.createdAt).toLocaleDateString()} · ${k.kind === "other" ? "they call attach_trace when they submit" : k.lastUsed ? `last upload ${ago(k.lastUsed)}` : "nothing uploaded yet"}</span></span><button class="ghost mini" data-tk-revoke="${esc(k.id)}">Turn off</button></div>`).join("");
  const hook = keys ? `<details class="alt"><summary>Other ways: a hook per repository (OpenCode, or uploading when a session ends)</summary>
    <p class="meta">A hook uploads your own agent's sessions in one repository: Claude Code when a session ends, Codex and OpenCode once a session has been idle for 5 minutes.</p>
    <div class="row"><select id="tk-kind" title="The agent you run in this repository">${Object.entries(TRACE_AGENTS).map(([k, n]) => `<option value="${k}">${n}</option>`).join("")}${keys.some((k) => k.kind === "other") ? "" : `<option value="other">Another agent</option>`}</select><button class="ghost" id="tk-go">Turn on in a repository</button></div>
    <p class="meta">For another agent, Mergery asks your agents to upload their own session with <span class="mono">attach_trace</span> when they submit a change.</p>
    <div id="tk-out"></div></details>` : `<p class="meta">${S.me ? "Sign in as a person to get settings for your own agent." : `<a href="#" id="tr-signin">Sign in</a> to get settings for your own agent.`}</p>`;
  return `${intro}${status}${setup}${rows}${hook}`;
}
/** What to set, with key in place of $MERGERY_KEY when there is one, as a card with copy buttons. */
async function otelCard(agent, key) {
  const r = await api(`/traces/otel-env?for=${agent}`);
  const fill = (t) => (key ? t.split("$MERGERY_KEY").join(key) : t);
  const block = (label, text) => `<p class="meta">${label}</p><div class="row code-row"><pre class="diff copy grow">${esc(text)}</pre><button class="ghost mini" data-copy="${esc(text)}">Copy</button></div>`;
  if (agent === "codex") return `<div class="card fresh"><b>Add this to <span class="mono">~/.codex/config.toml</span></b>${key ? "" : `<p class="meta">Put the agent's own <span class="mono">MERGERY_KEY</span> in place of <span class="mono">$MERGERY_KEY</span>: Codex doesn't read variables here.</p>`}${block("Every Codex session on that machine then sends its prompts, replies and tool calls here.", fill(r.toml))}${key ? `<p class="meta">The key is shown only now and can only send traces. Keep the file private.</p>` : ""}</div>`;
  const json = JSON.stringify({ env: Object.fromEntries(Object.entries(r.env).map(([k, v]) => [k, fill(v)])) }, null, 2);
  return `<div class="card fresh"><b>Set these where Claude Code starts</b>
    ${block(key ? "In your shell profile (or a hosted environment's variables):" : "Where the agent starts, with its own key in <span class=\"mono\">MERGERY_KEY</span> (a CI secret, a hosted environment's variables, a shell profile):", fill(r.shell))}
    ${block("Or in <span class=\"mono\">~/.claude/settings.json</span>, for every session on this machine:", json)}
    <p class="meta">${key ? "The key is shown only now and can only send traces. " : ""}Sessions arrive as the agent works and become its trace when it submits a change. Add <span class="mono">X-Loom-Agent=&lt;name&gt;</span> to the headers to file them under one agent's name.</p></div>`;
}
export function wireTraceSection(redraw) {
  if ($("#tr-ask-all")) $("#tr-ask-all").onclick = async () => {
    const on = !S.state?.project?.traces?.askAll;
    let r;
    try { r = await act("POST", "/settings", { traces: { askAll: on } }); } catch { return; }
    track("traces_ask_all", { on });
    if (S.state?.project) S.state.project.traces = { ...S.state.project.traces, askAll: r.traces.askAll };
    toast(on ? "Collecting session traces: set up your agents below" : "No longer collecting session traces");
    redraw();
  };
  if ($("#tr-signin")) $("#tr-signin").onclick = (e) => { e.preventDefault(); showSignIn(`Sign in to turn on session traces for ${S.project}.`); };
  const otel = async (mine) => {
    const agent = $("#tr-otel-agent").value;
    let key = null;
    if (mine) {
      try { key = (await act("POST", "/trace-keys", { agent: TRACE_AGENTS[agent], kind: agent })).key; } catch { return; }
      track("traces_on", { agent: slugParam(agent), via: "otel" });
    }
    try { $("#tr-otel-out").innerHTML = await otelCard(agent, key); } catch (e) { toast(e.message); return; }
    wireCopy($("#tr-otel-out"));
    if (mine) $("#tr-otel-mine").disabled = true;
  };
  if ($("#tr-otel-mine")) $("#tr-otel-mine").onclick = () => otel(true);
  if ($("#tr-otel-key")) $("#tr-otel-key").onclick = () => otel(false);
  if ($("#tk-go")) $("#tk-go").onclick = async () => {
    let k;
    const kind = $("#tk-kind").value;
    if (kind === "other") {
      try { await act("POST", "/trace-keys", { kind }); } catch { return; }
      track("traces_on", { agent: "other" });
      toast("Session traces on: your agents are asked to attach their traces when they submit");
      return redraw();
    }
    try { k = await act("POST", "/trace-keys", { agent: TRACE_AGENTS[kind], kind }); } catch { return; }
    track("traces_on", { agent: slugParam(kind) });
    const cmd = traceInstall(k, kind);
    const hook = { "claude-code": `adds a <span class="mono">SessionEnd</span> hook to <span class="mono">.claude/settings.local.json</span>`, codex: `sets <span class="mono">notify</span> in <span class="mono">~/.codex/config.toml</span>, for sessions in this repository`, opencode: `adds a plugin in <span class="mono">~/.config/opencode/plugins</span>, for sessions in this repository` }[kind];
    $("#tk-out").innerHTML = `<div class="card fresh"><b>Run this in the root of your repository</b>
      <p class="meta">It saves a key that can only upload traces in <span class="mono">~/.loom</span>, readable only by you, and ${hook}. The key is shown only now. To turn it off, run <span class="mono">node ~/.loom/trace-hook.mjs --uninstall ${esc(S.project)} --for ${kind}</span> in the repository, or press Turn off here.</p>
      <div class="row code-row"><pre class="diff copy grow">${esc(cmd)}</pre><button class="ghost mini" data-copy="${esc(cmd)}">Copy</button></div></div>`;
    wireCopy($("#tk-out"));
    $("#tk-go").disabled = true;
  };
  for (const b of document.querySelectorAll("[data-tk-revoke]")) b.onclick = async () => {
    if (!await ask({ title: "Turn off session traces?", body: "Mergery stops taking uploads with this key. Traces already uploaded stay. Remove the hook or the telemetry settings on your machine too.", ok: "Turn off", danger: true })) return;
    try { await act("DELETE", `/trace-keys/${b.dataset.tkRevoke}`); } catch { return; }
    toast("Session traces off for that key");
    redraw();
  };
}

export const keyBox = (k, proj) => `<div class="card"><b>Key for ${esc(k.name)}</b> <span class="role">${k.role}</span>
  <pre class="diff copy">export MERGERY_KEY=${esc(k.key)}</pre>
  <p class="meta">Shown once: Mergery keeps only its hash. Give it to the agent as <span class="mono">MERGERY_KEY</span>, with the skill above (copy it again now: the buttons work without a join code). It works only on ${esc(proj)}; tell the agent to use <b>${esc(k.name)}</b> as its name. If the agent starts sub-agents, the skill has each one send its own name with this key, so Mergery shows them as separate agents under ${esc(k.name)}.</p>
  <button class="ghost mini" data-copy="${esc(k.key)}">Copy key</button></div>`;
export function wireCopy(root) { for (const b of root.querySelectorAll("[data-copy]")) b.onclick = () => navigator.clipboard?.writeText(b.dataset.copy).then(() => toast("Copied")); }

/** What happened to an invite email, said after the person who invited. */
export function mailNote(mail) {
  if (!mail) return "";
  return mail.sent ? ` Emailed${mail.to ? ` ${mail.to}` : " them"}.` : ` Not emailed: ${mail.reason}.`;
}
/** Invites by email still waiting, each with its link and a way to take it back. */
export function emailInvitesHtml(list) {
  if (!list?.length) return "";
  return `<p class="meta">Emailed invites waiting to be taken:</p>${list.map((i) => `<div class="qrow"><span class="grow">${esc(i.email)}</span><span class="role">${esc(i.role)}</span><span class="meta">until ${new Date(i.expires_at).toLocaleDateString()}</span><button class="ghost mini" data-copy="${esc(`${location.origin}/?invite=${i.code}`)}">Copy link</button><button class="ghost mini" data-email-revoke="${esc(i.code)}">Withdraw</button></div>`).join("")}`;
}
/** A login, an email address, or both, from one add-a-person row. */
export function personFields(loginSel, emailSel) {
  return { login: $(loginSel).value.trim().replace(/^@/, ""), email: $(emailSel).value.trim() };
}

const n0 = (x) => Number(x).toLocaleString("en-US");
/** What a plan gives, in a phrase. 0 is no limit. */
const planLimits = (x) => `${x.projects} project${x.projects === 1 ? "" : "s"} (${x.privateProjects ? `${x.privateProjects} private` : "any of them private"}), ${x.agents ? `${x.agents} agents` : "as many agents as you like"}, and each month ${n0(x.checkMinutesMonth)} check minutes, ${n0(x.reviewsMonth)} reviews by Mergery's review agent and ${n0(x.changesMonth)} landed changes, shared by all its projects`;

/** This month's use of each pool against the plan's caps, as meters. */
function usageHtml(b, p) {
  if (!b.usage || !p) return "";
  const rows = [["checks", "Check minutes", p.checkMinutesMonth], ["reviews", "Reviews by Mergery's review agent", p.reviewsMonth], ["changes", "Landed changes", p.changesMonth]];
  const resets = new Date(b.usage.resets).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  return `<div class="usage">${rows.map(([k, label, cap]) => {
    const used = b.usage.used?.[k] ?? 0, pct = cap ? Math.min(100, (used / cap) * 100) : 0;
    const tone = pct >= 100 ? "var(--bad)" : pct >= 80 ? "var(--warn)" : "var(--ok)";
    return `<div class="meta"><span class="grow">${label}</span> <b>${used > 0 && used < 10 ? used.toFixed(1) : n0(Math.round(used))}</b> of ${n0(cap)}${pct >= 100 ? " · used up" : pct >= 80 ? " · almost used up" : ""}</div><div class="meter" role="meter" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="${cap}" aria-valuenow="${Math.round(used)}"><span style="width:${pct}%;background:${tone}"></span></div>`;
  }).join("")}<p class="meta">This month so far, across all projects on the plan. Refills ${esc(resets)} (UTC). A project's own Anthropic key doesn't count toward reviews; a minute on the larger check machine counts as 3.</p></div>`;
}

/** The button to the next plan up, or a line saying it isn't on sale yet. */
function nextPlanHtml(b, from, o = "") {
  const next = from === "free" ? "pro" : from === "pro" ? "swarm" : null;
  if (!next) return "";
  const q = b.plans[next];
  const launch = q.launch ? " launch price, locked for 12 months" : "";
  if (from === "pro") {
    if (b.canSwitch) return `<button data-billing="switch" data-plan="swarm"${o}>Switch to ${esc(q.name)} (${esc(q.price)}, prorated)</button>`;
    return `<span class="meta">${esc(q.name)} (${esc(q.price)}) for heavy swarms is coming: write to the site's owners to get on it.</span>`;
  }
  if (!b.forSale?.[next]) return "";
  const swarm = b.plans.swarm && b.forSale?.swarm ? `<button class="ghost" data-billing="checkout" data-plan="swarm"${o}>Or ${esc(b.plans.swarm.name)} (${esc(b.plans.swarm.price)}) for heavy swarms</button>` : "";
  return `<button data-billing="checkout" data-plan="${next}"${o}>Upgrade to ${esc(q.name)} (${esc(q.price)}${launch})</button>${swarm}`;
}

/** The signed-in person's plan, and the buttons to change it. Empty when the server takes no payments. */
export async function planHtml(org = null) {
  const b = await fetch(`/api/billing${org ? `?org=${encodeURIComponent(org)}` : ""}`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({ enabled: false }));
  if (!b.enabled || !b.plan) return "";
  const o = org ? ` data-org="${esc(org)}"` : "";
  const pro = b.plans.pro;
  const renews = b.renews && b.paid !== "free" ? ` Renews ${new Date(b.renews).toLocaleDateString()}.` : "";
  const launch = (p) => (p?.launch && b.paid === b.plan ? ` Your ${esc(p.price)} is a launch price, locked for 12 months from when you subscribed.` : "");
  if (org) {
    // An org's plan: its owners change it; its members see it.
    const p = b.plan === "unlimited" ? null : b.plans[b.plan];
    const what = !p ? `${esc(org)} is run by this server's owners, so no limits apply.` : `${esc(org)} is on <b>${esc(p.name)}</b>: ${planLimits(p)}.${renews}${launch(p)}`;
    const owner = b.role === "owner";
    const buy = owner ? (p ? nextPlanHtml(b, b.paid, o) : b.test && b.paid === "free" ? `<button data-billing="checkout" data-plan="pro"${o}>Try ${esc(pro.name)} checkout (test mode)</button>` : "") : "";
    const manage = b.manage ? `<button class="ghost" data-billing="portal"${o}>Manage billing</button>` : "";
    return `<p class="meta">${what}${b.test && owner ? " Stripe is in test mode: pay with card 4242 4242 4242 4242." : ""}${!owner ? ` Its owners manage the plan.` : ""}</p>${usageHtml(b, p)}${buy || manage ? `<div class="row">${buy}${manage}</div>` : ""}`;
  }
  if (b.plan === "unlimited") {
    // An owner of the server: no limits. With a test key they can still walk through Checkout.
    const tryIt = b.test && b.paid === "free" ? `<div class="row"><button class="ghost" data-billing="checkout" data-plan="pro">Try ${esc(pro.name)} checkout (test mode)</button></div>` : "";
    return `<p class="meta">You run this server, so no limits apply to you. Everyone else starts on the free plan and can upgrade to <b>${esc(pro.name)}</b> (${esc(pro.price)}).${b.test ? ` Stripe is in test mode: pay with card 4242 4242 4242 4242.` : ""}${b.paid !== "free" ? ` Your test subscription is active.` : ""}</p>${tryIt}${b.manage ? `<div class="row"><button class="ghost" data-billing="portal">Manage billing</button></div>` : ""}`;
  }
  const p = b.plans[b.plan];
  const next = nextPlanHtml(b, b.plan);
  const manage = b.manage ? `<button class="ghost" data-billing="portal">${b.plan === "free" ? "Billing history" : "Manage billing"}</button>` : "";
  const head = b.plan === "free"
    ? `<p class="meta">You're on the <b>free plan</b>: ${planLimits(p)}. <b>${esc(pro.name)}</b> (${esc(pro.price)}) gives you ${planLimits(pro)}.</p>`
    : `<p class="meta">You're on <b>${esc(p.name)}</b>: ${planLimits(p)}.${b.status && b.status !== "active" ? ` Payment status: <b>${esc(b.status)}</b>.` : ""}${renews}${launch(p)}</p>`;
  return `${head}${usageHtml(b, p)}${next || manage ? `<div class="row">${next}${manage}</div>` : ""}`;
}

export function wireBilling(root) {
  for (const btn of root.querySelectorAll("[data-billing]")) btn.onclick = async () => {
    btn.disabled = true;
    // begin_checkout is GA4's own name, so it shows in the standard funnel reports.
    const kind = btn.dataset.billing;
    track(kind === "checkout" ? "begin_checkout" : kind === "portal" ? "billing_portal_open" : "plan_switch", { plan: slugParam(btn.dataset.plan), for_org: !!btn.dataset.org });
    const res = await fetch(`/api/billing/${btn.dataset.billing}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ back: `${location.pathname}${location.search}${location.hash}`, org: btn.dataset.org || undefined, plan: btn.dataset.plan || undefined }) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.url) { btn.disabled = false; return toast(d.error ?? `HTTP ${res.status}`); }
    location.href = d.url;
  };
}

/** The New project dialog; org preselects who owns it. */
export async function showNewProject(draft = null, org = "", importUrl = "") {
  if (!S.user) return showSignIn("Sign in with GitHub to create a project. You'll own it.");
  const account = await site("GET", "/account").catch(() => ({ orgs: [] }));
  const ownOrgs = (account.orgs ?? []).filter((o) => o.role === "owner");
  org = draft?.fields?.["#np-org"] ?? org;
  const plan = await planHtml(org || null);
  $("#detail-body").innerHTML = `
    <h3>New project</h3>
    <p class="meta">A project is one repository with its own agents, people, tasks and merge queue. You'll be its owner, signed in as <b>${esc(S.user.login)}</b>.</p>
    ${ownOrgs.length ? `<label>Owner <select id="np-org"><option value="">You (${esc(S.user.login)})</option>${ownOrgs.map((o) => `<option value="${esc(o.slug)}" ${o.slug === org ? "selected" : ""}>${esc(o.name)}: everyone in it is a member</option>`).join("")}</select></label>` : ""}
    <div id="np-plan">${plan}</div>
    <label>Name <input id="np-name" placeholder="lowercase-with-dashes" pattern="[a-z0-9-]+"></label>
    <label>Description <input id="np-desc" placeholder="What is being built"></label>
    <h2>Start from</h2>
    <label class="check"><input type="radio" name="np-from" value="new" checked> An empty repository with a README</label>
    <label class="check"><input type="radio" name="np-from" value="import"> A repository you already have: Mergery copies its history and becomes its home</label>
    <div id="np-import" hidden>
      <label>Git URL <input id="np-url" placeholder="https://github.com/owner/repo"></label>
      <label>Branch <input id="np-branch" placeholder="its default branch"></label>
      <label>Token, for a private repository <input id="np-token" type="password" autocomplete="off" placeholder="${S.auth.github ? "not needed on GitHub: Mergery asks GitHub for you" : "used once to read it, never stored"}"></label>
      <label class="check"><input id="np-issues" type="checkbox" checked> Bring its open GitHub issues in as tasks</label>
      <p class="meta">The branch lands as main. Other branches, tags and pull requests stay where they are.</p>
    </div>
    <label>Check command, run on main with each change before main moves <input id="np-checks" class="mono" placeholder="e.g. npm ci && npm test; leave empty and Mergery suggests one if it recognizes the repository"></label>
    <label class="check"><input id="np-review" type="checkbox" checked> Changes need one approval before they merge</label>
    <label class="check"><input type="radio" name="np-vis" value="public" checked> Public: anyone can see the work; only members act</label>
    <label class="check"><input type="radio" name="np-vis" value="private"> Private: only members and the project's agents can see it</label>
    ${(S.auth.regions ?? []).length ? `<label>Where its data lives <select id="np-where"><option value="">Anywhere: Cloudflare keeps it where it serves it best</option>${(S.auth.regions ?? []).map((j) => `<option value="${j}">${j === "eu" ? "In the EU" : j === "fedramp" ? "In the US, FedRAMP data centers" : esc(j)}</option>`).join("")}<option disabled>In India: coming when Cloudflare can keep data there</option><option disabled>In Australia: coming when Cloudflare can keep data there</option></select></label>` : ""}
    <label>Where its agents run <select id="np-place"><option value="">Wherever you are now</option>${Object.entries(PLACEMENTS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></label>
    <p class="meta">The project's coordinator does its git work, so it should sit near the agents. Both choices are made once: a project can't move later.</p>
    <div id="np-access" class="warn" hidden></div>
    <div class="row"><button id="np-create">Create project</button></div>`;
  wireBilling($("#detail-body"));
  if ($("#np-org")) $("#np-org").onchange = async () => { $("#np-plan").innerHTML = await planHtml($("#np-org").value || null); wireBilling($("#np-plan")); };
  const importing = () => $('input[name="np-from"]:checked').value === "import";
  if (importUrl && !draft) {
    $('input[name="np-from"][value="import"]').checked = true;
    $("#np-import").hidden = false;
    $("#np-url").value = importUrl;
  }
  if (draft) {
    // Back from GitHub: put the form back as it was.
    for (const [id, v] of Object.entries(draft.fields)) if ($(id)) $(id).value = v;
    for (const id of draft.checked) if ($(id)) $(id).checked = true;
    $("#np-name").dataset.typed = "1";
    $("#np-import").hidden = !importing();
  }
  const isGitHub = () => /^https:\/\/(www\.)?github\.com\//.test($("#np-url").value.trim());
  // A private GitHub repository: go to GitHub for what Mergery needs (the person's OK, then Mergery's app on the
  // repository), and finish creating the project when GitHub sends them back.
  const toGitHub = (step) => {
    const fields = Object.fromEntries(["#np-name", "#np-desc", "#np-url", "#np-branch", "#np-checks", "#np-org"].filter((id) => $(id)).map((id) => [id, $(id).value]));
    const checked = [...document.querySelectorAll("#detail-body input[type=checkbox]:checked, #detail-body input[type=radio]:checked")].map((e) => e.id ? `#${e.id}` : `input[name="${e.name}"][value="${e.value}"]`);
    try { sessionStorage.setItem("loom-np-draft", JSON.stringify({ fields, checked, resume: step })); } catch {}
    const back = new URLSearchParams(location.search);
    back.set("new", "1");
    const ret = `${location.pathname}?${back}`;
    $("#np-create").disabled = true;
    $("#np-create").textContent = "Going to GitHub…";
    location.href = step === "grant" ? `/auth/github?grant=repo&return=${encodeURIComponent(ret)}` : `${S.auth.githubInstall}?state=${encodeURIComponent(ret)}`;
  };
  const stuck = (html) => {
    $("#np-access").innerHTML = html;
    $("#np-access").hidden = false;
    $("#np-create").disabled = false;
    $("#np-create").textContent = "Create project";
  };
  for (const r of document.querySelectorAll('input[name="np-from"]')) r.onchange = () => { $("#np-import").hidden = !importing(); };
  $("#np-url").oninput = () => {
    // Suggest a name from the repository, and offer issues only for GitHub.
    const m = $("#np-url").value.trim().match(/\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
    if (m && !$("#np-name").dataset.typed) $("#np-name").value = m[1].toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    $("#np-issues").disabled = !/^https:\/\/(www\.)?github\.com\//.test($("#np-url").value.trim());
  };
  $("#np-name").oninput = () => { $("#np-name").dataset.typed = "1"; };
  if (importUrl && !draft) $("#np-url").oninput();
  $("#np-create").onclick = async () => {
    const name = $("#np-name").value.trim();
    if (!/^[a-z0-9-]+$/.test(name)) return stuck(name ? `The name can only have lowercase letters, digits and dashes, like <b>${esc(name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "my-project")}</b>.` : "Give the project a name: lowercase letters, digits and dashes.");
    const imp = importing() ? { url: $("#np-url").value.trim(), branch: $("#np-branch").value.trim() || undefined, token: $("#np-token").value.trim() || undefined, issues: !$("#np-issues").disabled && $("#np-issues").checked } : undefined;
    if (imp && !imp.url) return stuck("Paste the URL you'd git clone.");
    // Only the first Create after coming back from GitHub counts as coming back.
    const resumed = draft?.resume;
    if (draft) draft.resume = null;
    $("#np-create").disabled = true;
    $("#np-access").hidden = true;
    if (imp && isGitHub() && !imp.token && S.auth.github) {
      $("#np-create").textContent = "Checking access…";
      const a = await fetch(`/auth/github/access?url=${encodeURIComponent(imp.url)}`).then((r) => r.json()).catch(() => ({}));
      if (a.access === "grant" || a.access === "install") {
        if (resumed !== a.access) return toGitHub(a.access);
        // Back from GitHub and it still can't be read: say what to do instead of going round again.
        stuck(a.access === "install"
          ? `Mergery still can't see <b>${esc(a.repo)}</b>. On GitHub, add it to the repositories Mergery can read, or check the URL. <button class="ghost mini" id="np-again">Open GitHub</button>`
          : `GitHub didn't give Mergery your access. <button class="ghost mini" id="np-again">Try again</button>`);
        $("#np-again").onclick = () => toGitHub(a.access);
        return;
      }
      if (a.access === "missing") return stuck(`Mergery can't see <b>${esc(a.repo)}</b>. Check the URL, or add a token that can read it.`);
    }
    $("#np-create").textContent = imp ? "Importing…" : "Creating…";
    const res = await fetch("/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, description: $("#np-desc").value.trim(), requiredApprovals: $("#np-review").checked ? 1 : 0, ...($("#np-checks").value.trim() ? { checks: { command: $("#np-checks").value.trim() } } : {}), visibility: $('input[name="np-vis"]:checked').value, ...($("#np-where")?.value ? { jurisdiction: $("#np-where").value } : {}), ...($("#np-place")?.value ? { placement: $("#np-place").value } : {}), ...(imp ? { import: imp } : {}), ...($("#np-org")?.value ? { org: $("#np-org").value } : {}) }) })
      .catch((e) => ({ ok: false, status: 0, json: async () => ({ error: `Couldn't reach Mergery (${e.message || "network error"}). Check your connection and try again.` }) }));
    const data = await res.json().catch(() => ({}));
    // Say why on the form itself, where it stays until the next try.
    if (!res.ok) return stuck(esc(data.error ?? `Mergery couldn't create the project (HTTP ${res.status}). Try again.`));
    if (data.issues) {
      try { sessionStorage.setItem("loom-toast", data.issues.error ? `The code is in, but the issues didn't come: ${data.issues.error}. Try again in Settings.` : `Imported ${data.issues.created} open issue${data.issues.created === 1 ? "" : "s"} as tasks`); } catch {}
    }
    // Start with a join code, so the agents you connect each register as themselves.
    const code = await fetch(`/api/projects/${name}/join-codes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "builder" }) }).then((r) => r.ok ? r.json() : null).catch(() => null);
    try { if (code) sessionStorage.setItem("loom-new-join", JSON.stringify({ project: name, code })); } catch {}
    window.mergeryAnalytics?.event("create_project", { imported: !!imp, visibility: $('input[name="np-vis"]:checked').value === "private" ? "private" : "public" });
    location.search = `?project=${name}`;
  };
  if (!$("#detail").open) $("#detail").showModal();
  if (draft?.resume) $("#np-create").click();
}
$("#np-open").onclick = () => showNewProject();
// Back from granting GitHub access for an import: reopen the form where it was.
if (new URLSearchParams(location.search).get("new") === "1") {
  let draft = null;
  try { draft = JSON.parse(sessionStorage.getItem("loom-np-draft") ?? "null"); sessionStorage.removeItem("loom-np-draft"); } catch {}
  const rest = new URLSearchParams(location.search);
  rest.delete("new");
  history.replaceState(null, "", `${location.pathname}${rest.size ? `?${rest}` : ""}${location.hash}`);
  loadUser().then(() => showNewProject(draft));
}
// Back from Stripe Checkout: the webhook may land a moment after the person does.
if (new URLSearchParams(location.search).get("billing") === "done") {
  const q = new URLSearchParams(location.search); q.delete("billing");
  history.replaceState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}${location.hash}`);
  track("checkout_complete"); // queued until boot() starts analytics
  setTimeout(() => toast("Thanks: you're on Mergery Pro"), 500);
}
try { const t = sessionStorage.getItem("loom-toast"); if (t) { sessionStorage.removeItem("loom-toast"); setTimeout(() => toast(t), 500); } } catch {}
