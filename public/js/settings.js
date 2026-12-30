import { $, PLACEMENTS, S, act, ago, api, ask, esc, isHuman, isOwner, keyName, names, site, store, toast, track } from "./core.js";
import { showSignIn } from "./signin.js";
import { describe, trustFlaggedHtml } from "./dashboard.js";
import { dialogLink, openPage, setTitle } from "./pages.js";
import { traceFetch } from "./traces.js";
import { limitsForm, limitsText, readLimitsForm } from "./agent.js";
import { showSkill } from "./connect.js";
import { emailInvitesHtml, mailNote, personFields, wireBilling, wireCopy } from "./newproject.js";

// ── settings: grouped pages, a nav with each group's state, and search ──
// Each <h2 data-sec> section is assigned to a group here; showSettings renders
// them all (so every handler finds its inputs) and shows one group at a time.
// Main out to GitHub: a mirror after every landing, or one push now. Mergery stays the home of the code.
function mirrorSection(mir, when) {
  const m = mir.mirror, last = mir.last, owner = isOwner();
  const short = (oid) => (oid ? `<span class="mono">${esc(oid.slice(0, 7))}</span>` : "");
  const lastLine = !last ? "" : last.ok
    ? `<p class="meta">Last push ${ago(last.at)} ago${last.byName ? ` by ${esc(last.byName)}` : ""}: ${last.upToDate ? `${esc(last.repo)} already had main (${short(last.commit)})` : `main (${short(last.commit)}) to <span class="mono">${esc(last.repo)}</span> ${esc(last.branch)}${last.forced ? ", overwriting what was there" : ""}`}.${last.commit && last.commit !== mir.mainHead && m?.auto ? " Main has moved since; the next push follows shortly." : ""}</p>`
    : `<p class="meta"><b>The last push${m && last.url === m.url ? "" : ` to ${esc(last.repo)}`} failed</b> ${ago(last.at)} ago: ${esc(last.error ?? "no reason given")}.${last.refused && m && last.url === m.url ? " <b>Mergery stopped pushing</b> until a new token is saved below (or Push now works); the next push brings everything that landed since." : ""}</p>`;
  const tokenHelp = `<a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">Make a fine-grained token</a> with access to only that repository and <b>Contents: read and write</b>. Create the repository on GitHub first (<a href="https://github.com/new" target="_blank" rel="noopener">github.com/new</a>); empty is fine, and the first push brings main's whole history.`;
  return `<h2 data-sec="mirror">Copy on GitHub</h2>
    <p class="meta">${m
      ? `<b>Mirrored to <span class="mono">${esc(m.repo)}</span></b> (branch ${esc(m.branch)}). ${m.auto ? "Main is pushed there each time changes land." : "Pushed only when an owner presses Push now."} Mergery stays the home of the code: nothing is read back from the copy, and if someone pushes to it directly, Mergery stops and asks before overwriting.`
      : "<b>No copy.</b> Push main to a GitHub repository: once, or every time changes land, so people and tools that live on GitHub see the code. Mergery stays where the work happens; the copy is an outlet."}</p>
    ${lastLine}
    ${m && mir.token ? `<p class="meta">Token ending <span class="mono">…${esc(mir.token.last4)}</span>, saved by ${esc(mir.token.setByName ?? "?")} on ${when(mir.token.setAt)}${mir.token.readable ? "" : " · <b>can't be read</b>: the Worker secret that sealed it is gone; paste it again"}. Kept encrypted and used only to push.</p>` : ""}
    ${owner && m ? `<div class="row"><button class="ghost" id="mir-push">Push now</button>${last && last.diverged ? `<button class="ghost" id="mir-force">Overwrite GitHub's copy</button>` : ""}<button class="ghost" id="mir-auto">${m.auto ? "Only push when asked" : "Push after every landing"}</button><button class="ghost" id="mir-stop">Stop mirroring</button></div>` : ""}
    ${owner ? `<details class="set-more"${m ? "" : " open"}><summary>${m ? "Change the repository or token" : "Set up a copy"}</summary>
    <p class="meta">${tokenHelp}${mir.canSave ? "" : " This server can't keep tokens (set LOOM_SECRET_KEY on the Worker), so only a one-off push works here."}</p>
    <div class="row"><input id="mir-repo" class="mono grow" placeholder="owner/repo or https://github.com/owner/repo" autocomplete="off" value="${esc(m?.repo ?? "")}"><input id="mir-branch" class="mono" style="width:8em" placeholder="main" value="${esc(m?.branch ?? "main")}"></div>
    <div class="row"><input id="mir-token" class="grow" type="password" autocomplete="off" placeholder="${m && mir.token ? "Keep the saved token, or paste a new one" : "github_pat_…"}">${mir.canSave ? `<label class="check"><input type="checkbox" id="mir-every"${!m || m.auto ? " checked" : ""}> After every landing</label><button class="ghost" id="mir-save">Save</button>` : ""}<button class="ghost" id="mir-once" title="Push main there now; the token is used for this push and not kept">Push once</button></div></details>` : ""}`;
}

function wireMirror(mir) {
  if (!mir) return;
  const pushed = (r) => toast(r.upToDate ? `${r.repo} already has main` : `Main pushed to ${r.repo}${r.forced ? ", overwriting its copy" : ""}`);
  const busy = async (id, work) => { const b = $(id); if (b) b.disabled = true; try { await work(); } catch {} finally { if (b) b.disabled = false; } showSettings(); };
  if ($("#mir-push")) $("#mir-push").onclick = () => busy("#mir-push", async () => pushed(await act("POST", "/export", {})));
  if ($("#mir-force")) $("#mir-force").onclick = async () => {
    if (!await ask({ title: `Overwrite ${mir.mirror.repo}?`, body: `Its ${mir.mirror.branch} branch has commits that aren't on Mergery's main. Pushing main there throws them away on GitHub.`, ok: "Overwrite", danger: true })) return;
    busy("#mir-force", async () => pushed(await act("POST", "/export", { force: true })));
  };
  if ($("#mir-auto")) $("#mir-auto").onclick = () => busy("#mir-auto", () => act("PUT", "/settings/mirror", { auto: !mir.mirror.auto }));
  if ($("#mir-stop")) $("#mir-stop").onclick = async () => {
    if (!await ask({ title: "Stop mirroring?", body: `Mergery forgets ${mir.mirror.repo} and its token. The copy on GitHub stays as it is.`, ok: "Stop", danger: true })) return;
    busy("#mir-stop", () => act("DELETE", "/settings/mirror"));
  };
  const form = () => ({ url: $("#mir-repo").value.trim(), branch: $("#mir-branch").value.trim() || "main", token: $("#mir-token").value.trim() || undefined });
  if ($("#mir-save")) $("#mir-save").onclick = () => busy("#mir-save", async () => {
    const f = form();
    if (!f.url) { toast("Name the GitHub repository, like owner/repo"); throw new Error("no repo"); }
    const r = await act("PUT", "/settings/mirror", { ...f, auto: $("#mir-every").checked });
    toast(r.mirror.auto ? `Mirroring to ${r.mirror.repo}; main is on its way` : `Saved. Press Push now to send main to ${r.mirror.repo}`);
  });
  if ($("#mir-once")) $("#mir-once").onclick = () => busy("#mir-once", async () => {
    const f = form();
    if (!f.url) { toast("Name the GitHub repository, like owner/repo"); throw new Error("no repo"); }
    pushed(await act("POST", "/export", f));
  });
}

// ── the audit log: who did what to govern the project ──
const AUDIT_AS = { person: "person", deputy: "deputy", "stand-in": "stand-in", agent: "agent", mergery: "Mergery" };
async function loadAudit(before) {
  const list = $("#audit-list"), more = $("#audit-more");
  if (!list) return;
  let r;
  try { r = await act("GET", `/audit${before ? `?before=${before}` : ""}`); } catch { list.innerHTML = `<p class="meta">The audit log couldn't be loaded.</p>`; return; }
  if (!before) list.innerHTML = "";
  for (const e of r.entries) if (e.actor && e.actorName && e.type !== "standin.acted") names[e.actor] ??= e.actorName;
  list.insertAdjacentHTML("beforeend", r.entries.map((e) => {
    const line = describe(e);
    if (!line) return "";
    return `<div class="qrow audit-row"><span class="meta audit-when" title="${esc(new Date(e.ts).toLocaleString())}">${ago(e.ts)} ago</span><span class="role">${esc(AUDIT_AS[e.as] ?? e.as)}</span><span class="grow">${line[1]}</span></div>`;
  }).join(""));
  if (!list.children.length) list.innerHTML = `<p class="meta">Nothing yet. Changes to settings, people and keys show up here.</p>`;
  more.hidden = !r.more;
  more.onclick = async () => { more.disabled = true; await loadAudit(r.before); more.disabled = false; };
}

/** A webhook that posts only what needs a person: the Slack or Discord section's, not a runner's. */
const chatHook = (h) => h.events.length === 1 && h.events[0] === "attention";
const SETTINGS_GROUPS = [
  ["general", "General", ["name", "visibility", "imported", "mirror", "residency", "transfer", "archive", "delete"]],
  ["people", "People", ["people", "organization"]],
  ["audit", "Audit log", ["audit"]],
  ["agents", "Agents", ["agents", "agent-limits", "questions"]],
  ["review", "Review", ["review-mode", "approvals", "review-agent", "evals"]],
  ["checks", "Checks & previews", ["checks", "previews"]],
  ["traces", "Session traces", ["traces"]],
  ["models", "AI models", ["model-keys", "decision-model"]],
  ["integrations", "Integrations", ["chat", "runners", "trust"]],
  ["you", "Just for you", ["email", "standin"]],
];
let settingsTab = null, settingsQuery = "";
export async function showSettings(tab) {
  // Settings is a page of its own: from anywhere else, go to its link, whose route draws it.
  if (!S.project) return;
  // A refresh after a save that finishes once you've gone elsewhere draws nothing.
  if (!/^#settings(\/|$)/.test(location.hash)) { if (tab !== undefined) location.hash = `settings${tab ? `/${tab}` : ""}`; return; }
  if (tab !== undefined) { settingsTab = tab; settingsQuery = ""; }
  if (!isHuman()) return showSignIn("Settings hold this project's people and keys, so only its members can see them.");
  let s, people, si;
  let mail = null, account = null, hooks = [], cs = null, ev = null;
  try { [s, people, si, mail, account, hooks] = await Promise.all([act("GET", "/settings/keys"), act("GET", "/members"), act("GET", "/standins").catch(() => ({ scopes: {}, standins: [] })), S.me?.id && S.me.id !== "admin" && !S.me.standin ? act("GET", "/me/email").catch(() => null) : null, S.user ? site("GET", "/account").catch(() => null) : null, isOwner() ? api("/hooks").then((h) => (Array.isArray(h) ? h : [])).catch(() => []) : [], isOwner() ? act("GET", "/check-secrets").catch(() => null) : null, act("GET", "/evals").catch(() => null)]).then((r) => { ev = r.pop(); cs = r.pop(); return r; }); } catch { return; }
  const mir = await act("GET", "/settings/mirror").catch(() => null);
  const emailInvites = isOwner() && S.user ? await site("GET", `/projects/${S.project}/invites`).catch(() => []) : [];
  const org = S.state?.project?.org ?? null;
  const moveTo = (account?.orgs ?? []).filter((o) => o.role === "owner" && o.slug !== org);
  const vis = S.state?.project?.visibility ?? "public";
  const when = (t) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const host = openPage("settings");
  if (!host) return;
  host.innerHTML = `
    <h2 data-sec="name">Name</h2>
    <p class="meta">The name people see. The project's id, <span class="mono">${esc(S.project)}</span>, stays the same: links, git remotes and agents' settings use it, so they keep working.</p>
    ${isOwner() ? `<div class="row"><input id="proj-name" class="grow" maxlength="80" placeholder="${esc(S.project)}" value="${esc(S.state?.project?.displayName ?? "")}"><button class="ghost" id="proj-name-save">Save</button></div>` : `<p>${esc(S.state?.project?.displayName || S.project)}</p>`}
    <h2 data-sec="visibility">Visibility</h2>
    <p class="meta">${vis === "private" ? "<b>Private.</b> Only members, owners and the project's agents can see it; to everyone else it doesn't exist." : "<b>Public.</b> Anyone can see the work. Only members can act on it."}</p>
    ${isOwner() ? `<div class="row"><button class="ghost" id="vis-toggle">Make it ${vis === "private" ? "public" : "private"}</button></div>` : ""}
    ${S.state?.project?.importedFrom ? `<h2 data-sec="imported">Imported</h2>
    <p class="meta">From <span class="mono">${esc(S.state.project.importedFrom.url)}</span> (${esc(S.state.project.importedFrom.branch)}, now main). Mergery is its home: nothing is written back.</p>
    ${isOwner() && /^https:\/\/github\.com\//.test(S.state.project.importedFrom.url) ? `<div class="row"><input id="imp-token" type="password" autocomplete="off" placeholder="${S.auth.repoAccess ? "Uses your GitHub access" : "Token, if the repository is private"}"><button class="ghost" id="imp-issues">Bring in new open issues</button>${S.auth.github && !S.auth.repoAccess ? `<a class="button ghost" href="/auth/github?grant=repo&return=${encodeURIComponent(location.pathname + location.search)}">Use my GitHub access</a>` : ""}</div>` : ""}` : ""}
    ${mir ? mirrorSection(mir, when) : ""}
    <h2 data-sec="residency">Where the data lives</h2>
    <p class="meta">${S.state?.project?.jurisdiction === "eu" ? "<b>In the EU.</b> The repositories, the coordinator and change context stay in the European Union." : S.state?.project?.jurisdiction === "fedramp" ? "<b>In the US, FedRAMP.</b> The repositories, the coordinator and change context stay in Cloudflare's FedRAMP-authorized US data centers." : "<b>Anywhere.</b> Cloudflare keeps the data where it serves it best."} ${S.state?.project?.placement ? `The coordinator was started near agents in ${esc(PLACEMENTS[S.state.project.placement] ?? S.state.project.placement)}.` : "The coordinator started near whoever made the project."} Both were chosen when the project was made; a project can't move.</p>
    ${reviewModeSection(S.state?.project?.reviewMode)}
    <h2 data-sec="approvals">Approvals</h2>
    <p class="meta">${S.state?.project?.approvalMode === "count" ? "<b>Counted.</b> Every approval counts for one." : "<b>Weighted by track record.</b> An agent's approval counts for more when its earlier approvals and votes held up, and for less when they didn't. A newcomer's counts for one; a person's always does."} A change needs ${S.state?.project?.requiredApprovals ?? 1}.</p>
    <p class="meta">${S.state?.project?.noReviewPaths?.length ? `<b>These land without review:</b> <span class="mono">${S.state.project.noReviewPaths.map(esc).join(", ")}</span>. A change that touches only these goes straight to the merge queue${S.state?.project?.checks ? ", where the checks still run before it lands" : "; with no check command set, nothing tests it first"}. The activity marks it as landed without review, and <span class=\"mono\">revert_change</span> undoes it in one call.` : "<b>Every change needs review.</b> List paths (for example <span class=\"mono\">docs/**, **/*.md</span>) whose changes can land once the checks pass, with no review. Protected paths still need their person."}</p>
    ${isOwner() ? `<div class="row"><input id="noreview-paths" class="mono grow" placeholder="docs/**, **/*.md" value="${esc((S.state?.project?.noReviewPaths ?? []).join(", "))}"><button class="ghost" id="noreview-save">Save</button></div>` : ""}
    ${isOwner() ? `<div class="row"><button class="ghost" id="mode-toggle">${S.state?.project?.approvalMode === "count" ? "Weigh approvals by track record" : "Count every approval as one"}</button></div>` : ""}
    <p class="meta">${S.state?.project?.resolveThreads === false ? "<b>Threads don't hold changes back.</b> Line comments are advice; an approved change merges with threads still open." : "<b>Threads must be resolved.</b> A line comment sent with a request for changes (or marked as one to fix) keeps the change out of the merge queue until its author resolves it."}</p>
    ${isOwner() ? `<div class="row"><button class="ghost" id="threads-toggle">${S.state?.project?.resolveThreads === false ? "Require open threads to be resolved" : "Let changes merge with open threads"}</button></div>` : ""}
    <p class="meta">${S.state?.project?.rulesProtected === false ? "<b>Rule files go through normal review.</b> Changes to <span class=\"mono\">AGENTS.md</span>, <span class=\"mono\">CLAUDE.md</span> and skills folders need only the usual approvals. They still show a Rules badge." : "<b>A person approves rule files.</b> Changes to <span class=\"mono\">AGENTS.md</span>, <span class=\"mono\">CLAUDE.md</span> and skills folders (<span class=\"mono\">.agents/skills</span>, <span class=\"mono\">.claude/skills</span>, …) tell every agent how to work, so they wait for a person, however many agents approve, and show a Rules badge."}</p>
    ${isOwner() ? `<div class="row"><button class="ghost" id="rules-toggle">${S.state?.project?.rulesProtected === false ? "Have a person approve rule files" : "Let rule files go through normal review"}</button></div>` : ""}
    <h2 data-sec="checks">Checks</h2>
    <p class="meta">${S.state?.project?.checks ? `Before anything lands, the merge queue runs <span class="mono">${esc(S.state.project.checks.command)}</span> on main with the change in it, in a container. A change that fails goes back to its author with the output, like a conflict.` : "No checks yet. Set a command (for example <span class=\"mono\">npm ci && npm test</span>) and the merge queue runs it on main with each change before main moves."}</p>
    ${isOwner() ? `<div class="row"><input id="checks-cmd" class="mono grow" placeholder="npm ci && npm test" value="${esc(S.state?.project?.checks?.command ?? "")}"><button class="ghost" id="checks-save">Save</button></div>` : ""}
    ${S.state?.project?.checks ? `<p class="meta">Checks run on a <b>${S.state.project.checks.size === "standard" ? "larger machine (4 GiB, 1/2 vCPU)" : "small machine (1 GiB, 1/4 vCPU)"}</b>.${S.state.project.checks.size === "standard" ? " Each minute on it counts as 3 against the plan's check minutes." : " Most test suites fit; a suite that runs out of memory needs the larger one, whose minutes count as 3."}</p>${isOwner() ? `<div class="row"><button class="ghost" id="checks-size" data-size="${S.state.project.checks.size === "standard" ? "basic" : "standard"}">${S.state.project.checks.size === "standard" ? "Use the small machine" : "Use the larger machine"}</button></div>` : ""}` : ""}
    ${S.state?.project?.checks ? `<p class="meta">${S.state.project.autoBisect === false ? "<b>Auto-bisect is off.</b>" : "<b>Auto-bisect is on.</b> When changes by different agents keep failing the checks, Mergery checks main itself and, if main fails, finds the change that broke it and opens its revert for a person to approve."}${S.state.project.lastBisect ? ` Last bisect: ${esc(S.state.project.lastBisect.verdict ?? S.state.project.lastBisect.status)}${S.state.project.lastBisect.culprit ? ` (<a href="#change/${S.state.project.lastBisect.culprit.id}">#${S.state.project.lastBisect.culprit.id} ${esc(S.state.project.lastBisect.culprit.title)}</a>, <a href="#incident/bisect/${S.state.project.lastBisect.id}">incident view</a>)` : ""}.` : ""}</p>${isOwner() ? `<div class="row"><button class="ghost" id="bisect-toggle">${S.state.project.autoBisect === false ? "Turn auto-bisect on" : "Turn auto-bisect off"}</button></div>` : ""}` : ""}
    ${cs ? `<details class="set-more"${cs.secrets.length ? " open" : ""}><summary>Secrets for checks${cs.secrets.length ? ` (${cs.secrets.length})` : ""}</summary><p class="meta"><b>Secrets</b> the check command gets as environment variables, such as a registry token. They're encrypted at rest, never shown again, and replaced with <span class="mono">[secret NAME]</span> wherever they show up in check output or traces. The merge queue's checks get them all; an agent's own <span class="mono">run_checks</span> gets only the ones you allow, because code an agent wrote can print or send what it's given.</p>
    ${cs.secrets.map((x) => `<div class="qrow"><span class="grow"><span class="mono">${esc(x.name)}</span> <span class="meta">${x.onDemand ? "merge queue and agents' run_checks" : "merge queue only"} · set by ${esc(x.setBy ?? "?")} ${ago(x.updatedAt)}${x.readable ? "" : " · can't be read: the Worker secret that sealed it is gone"}</span></span><button class="ghost mini" data-secret-demand="${esc(x.name)}" data-on="${x.onDemand ? "" : "1"}">${x.onDemand ? "Merge queue only" : "Allow in run_checks"}</button><button class="ghost mini" data-secret-remove="${esc(x.name)}">Remove</button></div>`).join("")}
    ${cs.canSave ? `<div class="row"><input id="cs-name" class="mono" placeholder="NPM_TOKEN" style="width:12em"><input id="cs-value" class="grow" type="password" autocomplete="off" placeholder="Value"><label class="check"><input type="checkbox" id="cs-demand"> Also in run_checks</label><button class="ghost" id="cs-save">Add</button></div>` : `<p class="meta">Set LOOM_SECRET_KEY on the Worker to add secrets.</p>`}</details>` : ""}
    ${isOwner() || S.state?.project?.trust?.on ? (() => {
      const tr = S.state?.project?.trust ?? {};
      const where = tr.own ? `your Trust space at <span class="mono">${esc(tr.own)}</span>` : "this server's Trust";
      return `<h2 data-sec="trust">Trust</h2>
    <p class="meta">${tr.on ? `<b>Trust is on.</b> Notes and decisions are copied to ${where} with the files they cite. A merge adds no memory there: it records the change and marks memories on the files it changed as stale. So Trust fills up only when agents leave notes (<span class="mono">remember</span>, or notes in <span class="mono">submit_change</span>) or decisions are made. Mergery's own notes stay the record. ${tr.mirrored ?? 0} copied so far${tr.waiting ? `, ${tr.waiting} not copied yet` : ""}${tr.lastMerge ? `; the last merge (#${tr.lastMerge.change}) marked ${tr.lastMerge.stale} stale` : ""}.` : `<b>Trust is off.</b> <a href="https://github.com/GeraniumLabs/Trust" target="_blank" rel="noopener">Trust</a> keeps where each note came from and marks it stale when those files change. Turn it on to copy notes and decisions there, earlier ones included.`}</p>
    ${tr.on ? trustFlaggedHtml(tr) : ""}
    ${tr.on && tr.lastError ? `<p class="meta"><b>Trust's last call failed:</b> ${esc(tr.lastError)}. Mergery carries on without it; this clears on the next call that works.</p>` : ""}
    ${isOwner() ? `${tr.own || tr.available ? `<div class="row"><button class="ghost" id="trust-toggle">${tr.on ? "Turn Trust off" : tr.own ? "Turn Trust on" : "Use this server's Trust"}</button>${tr.on && tr.waiting ? `<button class="ghost" id="trust-backfill">Copy the ${tr.waiting} not copied yet</button>` : ""}${tr.own ? `<button class="ghost" id="trust-forget">Disconnect your space</button>` : ""}</div>` : ""}
    <p class="meta">${tr.own ? "Connect a different space:" : (tr.newSpace ? `Or use a space of your own: <a href="${esc(tr.newSpace)}" target="_blank" rel="noopener">make one on Trust</a> (no account needed) and paste its URL and admin key here.` : "Or use a space of your own: make one on any Trust server's <span class=\"mono\">/new</span> page and paste its URL and admin key here.")}</p>
    <div class="row"><input id="trust-url" class="mono grow" placeholder="https://trust.example.dev/api/spaces/… or …/v1/spaces/…" autocomplete="off"><input id="trust-key" class="grow" type="password" placeholder="Admin key" autocomplete="off"><button class="ghost" id="trust-connect">Connect</button></div>` : ""}`;
    })() : ""}
    <h2 data-sec="previews">Previews</h2>
    <p class="meta">${S.state?.project?.preview ? `Every change gets a link to ${S.state.project.preview.command ? `what <span class="mono">${esc(S.state.project.preview.command)}</span> builds into <span class="mono">${esc(S.state.project.preview.dir || ".")}/</span>` : `the files in <span class="mono">${esc(S.state.project.preview.dir || "/")}</span>`}, rebuilt on each version. Anyone with the link can open it, even in a private project; the page runs sandboxed, so it can't act as whoever opens it.` : "<b>Off.</b> Give each change a link to see what it builds before it lands: a static folder, or a build command's output (run in the check container, using the author's check minutes)."}</p>
    ${isOwner() ? `<div class="row"><input id="pv-cmd" class="mono grow" placeholder="Build command (optional), e.g. npm ci && npm run build" value="${esc(S.state?.project?.preview?.command ?? "")}"><input id="pv-dir" class="mono" style="width:9em" placeholder="Folder, e.g. dist" value="${esc(S.state?.project?.preview?.dir ?? "")}"><button class="ghost" id="pv-save">${S.state?.project?.preview ? "Save" : "Turn on"}</button>${S.state?.project?.preview ? `<button class="ghost" id="pv-off">Turn off</button>` : ""}</div>` : ""}
    <h2 data-sec="evals">Evals</h2>
    <p class="meta">Scores from 0 to 1 on every version of every change. A <b>command</b> eval runs in the check container (a last line like <span class="mono">score: 0.8</span> sets the score; otherwise passing is 1) and uses check minutes. A <b>review</b> eval is a job for an agent other than the author: runners see it on /work and agents in their todo; Mergery doesn't run that agent. A blocking eval under its threshold sends the change back.</p>
    ${(ev?.evals ?? []).map((e) => `<div class="qrow"><span class="grow"><b>${esc(e.name)}</b> <span class="meta">${e.kind}${e.blocking ? ` · blocks under ${e.threshold}` : ""} · ${e.scored ? `average ${e.average} over ${e.scored}${e.trend.length > 1 ? `, by week: ${e.trend.slice().reverse().map((w) => w.average).join(" → ")}` : ""}` : "nothing scored yet"}${e.waiting ? ` · ${e.waiting} waiting` : ""}</span><br><span class="meta mono">${esc(e.command ?? e.rubric ?? "")}</span></span>${isOwner() ? `<button class="ghost mini" data-eval-remove="${esc(e.name)}">Remove</button>` : ""}</div>`).join("")}
    ${isOwner() ? `<div class="card key-card"><div class="row"><input id="ev-name" placeholder="Name, e.g. Security" style="width:12em"><select id="ev-kind"><option value="review">Review by an agent</option><option value="command">Command</option></select><label class="check"><input type="checkbox" id="ev-block"> Blocking under <input id="ev-th" type="number" min="0" max="1" step="0.05" value="0.5" style="width:4.5em"></label></div>
      <textarea id="ev-text" rows="2" class="grow" style="width:100%" placeholder="Review: the rubric, what a 1 and a 0 look like. Command: e.g. npm run lint"></textarea><div class="row"><button class="ghost" id="ev-save">Add eval</button></div></div>` : ""}
    <h2 data-sec="questions">Questions for people</h2>
    <p class="meta">${(() => { const q = S.state?.project?.questions ?? { maxOpen: 3, deadlineMinutes: 30 }; return `${q.maxOpen ? `Each agent may have <b>${q.maxOpen}</b> open question${q.maxOpen === 1 ? "" : "s"} for people at a time; past that, it has to wait or decide for itself.` : "<b>No limit</b> on how many questions an agent may have open for people."} An agent can ask with a default; if nobody answers within <b>${q.deadlineMinutes} minutes</b>, it goes ahead with that default. Similar questions show as one card, and one answer goes to every agent that asked.`; })()}</p>
    ${isOwner() ? `<div class="row"><label class="check">Open questions per agent <input id="q-max" type="number" min="0" max="100" style="width:5em" value="${S.state?.project?.questions?.maxOpen ?? 3}"></label><label class="check">Default after (minutes) <input id="q-deadline" type="number" min="1" max="10080" style="width:6em" value="${S.state?.project?.questions?.deadlineMinutes ?? 30}"></label><button class="ghost" id="q-save">Save</button></div><p class="meta">0 open questions means no limit.</p>` : ""}
    <h2 data-sec="decision-model">Decision model</h2>
    <p class="meta">${s.jevUses ? `Mergery can also use the deputy's decision model (<b>${esc(s.jevUses)}</b>) beyond the deputy. Both are off unless you turn them on, and if the model fails Mergery does what it does without one.` : "No decision model is connected, so these options have no effect."}</p>
    ${(() => { const o = S.state?.project?.model ?? {}; const box = (id, on, label, help) => `<label class="check" title="${esc(help)}"><input type="checkbox" id="${id}" ${on ? "checked" : ""} ${isOwner() ? "" : "disabled"}> ${label}</label><p class="meta">${help}</p>`;
      return box("model-reviewers", o.reviewers, "Pick reviewers with the model", "When reviewers are requested, the model reorders the best-placed few by who knows the changed code and can get to it. Their familiarity with the files still decides who is considered.")
        + box("model-intent", o.intent, "Check changes against their intent", "When a change is submitted or updated, the model judges whether the diff does what its agent declared, and nothing else. A doubtful score shows in the review brief and tells the author."); })()}
    <h2 data-sec="agent-limits">Agent limits</h2>
    <p class="meta">What each agent may do unless its own limits say otherwise: which paths it may change, how many changes it may open a day, and how many check minutes it may use a day. Sub-agents share their key's limits. ${S.state?.project?.agentLimits ? `Now: <b>${esc(limitsText(S.state.project.agentLimits))}</b>.` : "<b>No limits</b> beyond the project's."} Set one agent's limits from its profile.</p>
    ${isOwner() ? limitsForm("dl", S.state?.project?.agentLimits) : ""}
    <h2 data-sec="review-agent">Review agent</h2>
    ${(() => { const r = S.state?.project?.reviewAgent ?? { enabled: true, afterMinutes: 5 }; return `<p class="meta">${r.enabled ? `When a change has waited <b>${r.afterMinutes} minute${r.afterMinutes === 1 ? "" : "s"}</b> and no agent is around to review it, Mergery reviews it itself${r.uses ? ` with <b>${esc(r.uses)}</b>` : ""}. Its review counts like an agent's: an approval can land the change, and a blocking comment sends it back. Protected paths still need a person.` : "<b>Off.</b> Changes wait for an agent or a person to review them."}${r.enabled && !r.uses ? " No model is connected, so it can't run yet: add an Anthropic key under <a href=\"#\" data-settings-tab=\"models\">AI models</a>." : ""}</p>`
      + (isOwner() ? `<div class="row"><label class="check"><input type="checkbox" id="review-agent-on" ${r.enabled ? "checked" : ""}> Let Mergery review changes nobody else is around to review</label><label class="check">after (minutes) <input id="review-agent-after" type="number" min="0" max="10080" style="width:5em" value="${r.afterMinutes}"></label><button class="ghost" id="review-agent-save">Save</button></div>` : ""); })()}
    <h2 data-sec="traces">Session traces</h2>
    ${(() => { const t = S.state?.project?.traces ?? { thoughts: true, agentsCanRead: false, redactRules: 0, limits: { days: 90, bytes: 0 } };
      const keep = t.limits.days ? `${t.limits.days} days` : "until deleted";
      return `<p class="meta"><a href="#report">Factory report</a>: what a week of traces says to change. <a href="#scorecards">Scorecards</a>: how each model and agent is doing.</p><p class="meta">Agents send their sessions as they work, so you can see later what they were asked, did and why behind a change. Mergery removes secrets before storing anything. ${t.public ? "<b>Published:</b> anyone can read this project's traces and the Intent view of its changes, signed out too." : "Only this project's people can read traces, even when the project is public."} Traces are kept ${keep}.</p>`
      + (isOwner() ? `<label class="check"><input type="checkbox" id="trace-thoughts" ${t.thoughts ? "checked" : ""}> Keep the models' own reasoning</label><p class="meta">The most useful part for reviewing a decision, and the most likely to quote something sensitive.</p>
      <label class="check"><input type="checkbox" id="trace-ask-all" ${t.askAll ? "checked" : ""}> Collect session traces</label><p class="meta">Agents send their sessions over OpenTelemetry while they work (<a href="#" data-connect-traces>Connect an agent</a> gives the settings); any agent that doesn't is asked to attach its session when it submits a change.</p>
      <label class="check"><input type="checkbox" id="trace-agents" ${t.agentsCanRead ? "checked" : ""}> Let agents read traces</label><p class="meta">So an agent can see what an earlier attempt tried. Costs them tokens.</p>
      <label class="check"><input type="checkbox" id="trace-public" ${t.public ? "checked" : ""} ${S.state?.project?.visibility === "private" ? "disabled" : ""}> Publish traces: anyone can read them</label><p class="meta">For an open-source or showcase project: visitors see what each agent was asked and why it changed what it did, without signing in. Prompts and the models' reasoning become public too, so check the redaction rules first.${S.state?.project?.visibility === "private" ? " Only a public project can publish its traces." : ""}</p>
      <details class="set-more"${t.redactRules ? " open" : ""}><summary>Redaction rules${t.redactRules ? ` (${t.redactRules})` : ""}</summary><label class="meta" for="trace-redact">Also remove anything matching these regular expressions, one per line${t.redactRules ? ` (${t.redactRules} set)` : ""}:</label>
      <textarea id="trace-redact" rows="3" class="grow mono" placeholder="ACME-[0-9]{6}" style="width:100%"></textarea></details>
      <div class="row"><button class="ghost" id="trace-save">Save</button><span id="trace-out" class="meta"></span></div>` : ""); })()}
    ${isOwner() ? `<h2 data-sec="chat">Slack or Discord</h2>
    <p class="meta">Post to a channel whenever something new needs a person: a question, an approval, a review or task waiting on someone, stuck work. Each thing once, with a link to it. Paste a Slack or Discord incoming webhook URL (in Slack: an app with Incoming Webhooks; in Discord: a channel's Integrations › Webhooks).</p>
    ${hooks.filter(chatHook).map((h) => `<div class="qrow"><span class="grow"><b>${h.chat === "slack" ? "Slack" : h.chat === "discord" ? "Discord" : "Webhook"}</b> <span class="mono">${esc(h.url.replace(/^(https:\/\/[^/]+\/(?:[^/]+\/){1,2}).*$/, "$1…"))}</span> <span class="meta">${h.lastDelivery ? `last ${h.lastDelivery.status && h.lastDelivery.status < 300 ? "delivered" : `failed: ${esc(h.lastDelivery.error || String(h.lastDelivery.status))}`} ${ago(h.lastDelivery.at)}` : "nothing sent yet"}</span></span><button class="ghost mini" data-hook-test="${esc(h.id)}">Test</button><button class="ghost mini" data-hook-delete="${esc(h.id)}">Delete</button></div>`).join("")}
    <div class="row"><input id="chat-url" class="grow" placeholder="https://hooks.slack.com/services/… or https://discord.com/api/webhooks/…" autocomplete="off"><button id="chat-add">Post here</button></div>` : ""}
    <h2 data-sec="runners">Runners</h2>
    <p class="meta">Mergery doesn't run agents; whatever already does (a GitHub Action, a cron job, a Claude Code routine) can keep this project moving. Mergery tells it when there's work an agent could pick up: reviews nobody is on, contests ready to judge, changes sent back to an author who has gone, open tasks. A runner polls <a class="mono" href="/api/projects/${esc(S.project)}/work" target="_blank">/work</a>, or gets a webhook. <a href="https://github.com/GeraniumLabs/git-for-agents/blob/main/docs/runners.md" target="_blank" rel="noopener">Ready-made runners</a>.</p>
    ${isOwner() ? `${hooks.filter((h) => !chatHook(h)).map((h) => `<div class="qrow"><span class="grow"><span class="mono">${esc(h.url)}</span> <span class="meta">${esc(h.events.join(", "))}${h.github ? " · GitHub dispatch" : ""}${h.chat ? ` · ${h.chat === "slack" ? "Slack" : "Discord"} message` : ""}${h.lastDelivery ? ` · last ${h.lastDelivery.status && h.lastDelivery.status < 300 ? "delivered" : `failed: ${esc(h.lastDelivery.error || String(h.lastDelivery.status))}`} ${ago(h.lastDelivery.at)}` : " · nothing sent yet"}</span></span><button class="ghost mini" data-hook-test="${esc(h.id)}">Test</button><button class="ghost mini" data-hook-delete="${esc(h.id)}">Delete</button></div>`).join("")}
    <div class="card key-card">
      <div class="row"><input id="hook-url" class="grow" placeholder="https://… where Mergery posts new work (a GitHub dispatches URL works too)"></div>
      <div class="row"><select id="hook-events"><option value="work">New work for agents</option><option value="work,change.merged">New work, and merges</option><option value="*">Every event</option></select><input id="hook-auth" type="password" autocomplete="off" class="grow" placeholder="Authorization header (optional), e.g. Bearer <token>"><button id="hook-add">Add webhook</button></div>
      <div id="hook-out"></div>
    </div>` : ""}
    <h2 data-sec="agents">Agents</h2>
    <p class="meta">Agents connect from <b>Connect an agent</b>, in two ways that work side by side, so a project can have both: <b>through your account</b> (Claude Code, Codex, OpenCode or any MCP client you work with, after one browser sign-in), or <b>with its own key</b> (headless: a swarm, CI, a server), where each agent registers with a join code and the skill. Join codes and single-agent keys are made and revoked there. Your stand-in is something else: it does no work, it makes the calls you set it up for (under <a href="#" data-settings-tab="you">Just for you</a>).</p>
    <div class="row"><button class="ghost" id="settings-connect">Connect an agent…</button></div>
    <h2 data-sec="people">People</h2>
    <p class="meta">People sign in with GitHub. Members can answer agents, review, steer and manage keys; owners can also add people and create agent keys.</p>
    ${people.map((p) => `<div class="qrow"><span class="grow">${esc(p.login)}</span><span class="role">${p.owner ? "owner" : "member"}</span><span class="meta">${p.lastSeen ? `seen ${ago(p.lastSeen)}` : "hasn't signed in yet"}</span>${isOwner() && p.id !== S.me.id ? `<button class="ghost mini" data-member-remove="${p.id}">Remove</button>` : ""}</div>`).join("")}
    ${isOwner() ? `<div class="row"><input id="mem-login" placeholder="GitHub login, e.g. octocat"><input id="mem-email" type="email" autocomplete="off" placeholder="Email (optional)"><label class="check"><input id="mem-owner" type="checkbox"> Owner</label><button class="ghost" id="mem-add">Add</button></div>
    ${S.user ? `<p class="meta">With a login they're in as soon as they sign in, and an email tells them. With only an email, they get a link for them alone; whoever signs in with GitHub through it joins.</p>` : ""}
    ${emailInvitesHtml(emailInvites)}` : ""}
    <h2 data-sec="organization">Organization</h2>
    <p class="meta">${org ? `${esc(S.project)} belongs to <a href="#org/${esc(org)}">${esc(org)}</a>: everyone in it is a member here, its owners own it, and it runs on ${esc(org)}'s plan.` : `${esc(S.project)} isn't in an organization: its people are the ones above${account ? `, and it runs on its creator's plan. Yours is on <a href="#account">your account page</a>` : ""}.`}</p>
    ${isOwner() && S.user && (moveTo.length || org) ? `<div class="row"><select id="org-move">${org ? `<option value="">Make it mine, outside ${esc(org)}</option>` : ""}${moveTo.map((o) => `<option value="${esc(o.slug)}">Move it into ${esc(o.name)}</option>`).join("")}</select><button class="ghost" id="org-move-go">Move</button></div>` : ""}
    ${isOwner() && S.user && !moveTo.length && !org ? `<p class="meta">To share it with a team, <a href="#account">create an organization</a>, then move it in here.</p>` : ""}
    <h2 data-sec="audit">Audit log</h2>
    <p class="meta">Who steered or changed the project, newest first: settings, people, keys, freezes, protected paths and visibility, and what people, the deputy and stand-ins approved or answered. Only the project's people can read it.</p>
    <div id="audit-list" class="audit-list"><p class="meta">Loading…</p></div>
    <div class="row"><button class="ghost" id="audit-more" hidden>Show older</button></div>
    ${mail ? `<h2 data-sec="email">Email me</h2>
    <p class="meta">${mail.email ? `Mergery emails you at <b>${esc(account?.email ?? mail.email)}</b> when something on ${esc(S.project)} needs you. Each thing once, ${mail.digest ? "in one digest a day" : "at most one email every 10 minutes"}; choose below how often and about what. An approval's email links straight to its Approve button.` : account?.email ? `Get an email at <b>${esc(account.email)}</b> when something on ${esc(S.project)} needs you, with a link straight to it.` : `Get an email when something on ${esc(S.project)} needs you. First set your address on <a href="#account">your account page</a>.`}${mail.sending ? "" : " This server isn't set up to send email yet, so nothing goes out until it is."}</p>
    ${mail.email ? `<div class="mail-prefs"><label class="meta">How often <select id="mail-digest"><option value="now" ${mail.digest ? "" : "selected"}>As things come (at most every 10 minutes)</option><option value="daily" ${mail.digest ? "selected" : ""}>One digest a day</option></select></label>
      <fieldset><legend class="meta">Email me about</legend>${(mail.kinds ?? []).map((k) => `<label class="check"><input type="checkbox" data-mail-kind="${esc(k.key)}" ${k.on ? "checked" : ""}> ${esc(k.label)}</label>`).join("")}</fieldset></div>` : ""}
    ${mail.email || account?.email ? `<div class="row">${mail.email ? `<button class="ghost" id="mail-off">Stop emailing me about ${esc(S.project)}</button>${mail.sending ? `<button class="ghost" id="mail-test">Send a test</button>` : ""}` : `<button class="ghost" id="mail-on" data-to="${esc(account.email)}">Email me about ${esc(S.project)}</button>`}</div>` : ""}` : ""}
    <h2 data-sec="standin">Stand-in for you</h2>
    <p class="meta">Not for connecting agents to do the work (that's <a href="#" id="settings-connect2">Connect an agent</a>). A stand-in is your own assistant watching this project for you: it reaches you where you are (Slack, email, a text) when agents need a person, and can act for you with the rights you tick. Its stand-in key signs in as you, but never touches settings, people or keys. With nothing ticked it only tells you. Everything it does is recorded under your name, marked as through it.</p>
    <div class="card key-card">
      <div class="row"><input id="si-name" placeholder="Your agent's name, e.g. my-assistant"></div>
      ${Object.entries(si.scopes).map(([k, d]) => `<label class="check si-scope"><input type="checkbox" data-si-scope="${k}" ${k === "answer" ? "checked" : ""}> <b>${esc(k)}</b> <span class="meta">${esc(d)}</span></label>`).join("")}
      <div class="row"><input id="si-hook" placeholder="Webhook (optional): https://… where Mergery posts what needs you"><button id="si-go">Create stand-in key</button></div>
      <div id="si-out"></div>
    </div>
    ${si.standins.map((x) => `<div class="qrow"><span class="grow"><b>${esc(x.name)}</b>${x.for !== S.me?.id ? ` <span class="meta">for ${esc(x.forName)}</span>` : ""} <span class="meta">${x.scopes.length ? esc(x.scopes.join(", ")) : "watch only"}${x.webhook ? " · webhook" : ""}${x.lastDelivery ? ` (last ${x.lastDelivery.status && x.lastDelivery.status < 300 ? "delivered" : `failed: ${esc(x.lastDelivery.error || String(x.lastDelivery.status))}`})` : ""} · ${x.revoked ? "revoked" : x.lastUsed ? `used ${ago(x.lastUsed)}` : "not used yet"}</span></span>${!x.revoked && x.webhook ? `<button class="ghost mini" data-si-test="${x.id}">Test</button>` : ""}${x.revoked ? "" : `<button class="ghost mini" data-si-revoke="${x.id}">Revoke</button>`}</div>`).join("")}
    <h2 data-sec="model-keys">Model keys</h2>
    <p class="meta">API keys for the AI models Mergery itself uses on this project, such as the review agent and the deputy. Agents' own keys and join codes are in <b>Connect an agent</b>, not here. Mergery encrypts them before storing and never shows them again; you'll only see the last four characters. ${s.jevUses ? `The deputy judges with <b>${esc(s.jevUses)}</b>.` : "The deputy has no decision model yet, so it applies only house rules and earlier decisions."}</p>
    ${s.canSave ? "" : `<p class="warn">This server can't store keys yet: set the <span class="mono">LOOM_SECRET_KEY</span> Worker secret.</p>`}
    ${s.keys.map((k) => `<div class="card key-card">
      <div class="row"><b class="grow">${esc(k.label)}</b>${k.saved ? `<span class="pill mono">…${esc(k.saved.last4)}</span>` : k.serverKey ? `<span class="pill">server key</span>` : `<span class="pill">not set</span>`}</div>
      <div class="meta">${esc(k.uses)}${k.saved ? ` Saved by ${esc(k.saved.setByName)} on ${when(k.saved.setAt)}.` : k.serverKey ? " The server has one; a project key takes its place." : ""}</div>
      ${k.saved && !k.saved.readable ? `<div class="warn">The secret that sealed this key is gone, so it can't be read. Save it again.</div>` : ""}
      <div class="row"><input type="password" autocomplete="off" data-key-input="${k.kind}" placeholder="${esc(k.hint)}"><button data-key-save="${k.kind}" ${s.canSave ? "" : "disabled"}>${k.saved ? "Replace" : "Save"}</button>${k.saved ? `<button class="ghost" data-key-remove="${k.kind}">Remove</button>` : ""}</div>
    </div>`).join("")}
    ${isOwner() && !org ? `<h2 data-sec="transfer">Hand it to someone else</h2>
    <p class="meta">Pick one of the project's people. They aren't asked first: as soon as you confirm, they become an owner and the project counts against their plan instead of yours. You stay an owner too until you remove yourself under People. To share it with a team, move it into an organization instead.</p>
    ${people.some((x) => x.id !== S.me.id) ? `<div class="row"><select id="xfer-to">${people.filter((x) => x.id !== S.me.id).map((x) => `<option value="${esc(x.login)}">${esc(x.login)}</option>`).join("")}</select><button class="ghost" id="xfer-go">Hand it over…</button></div>` : `<p class="meta">Add them under People first.</p>`}` : ""}
    ${isOwner() ? `<h2 data-sec="archive">${S.state?.project?.archived ? "Unarchive project" : "Archive project"}</h2>
    <p class="meta">${S.state?.project?.archived ? `Archived ${S.state.project.archived.byName ? `by ${esc(S.state.project.archived.byName)} ` : ""}on ${when(S.state.project.archived.at)}. Everything is kept and readable, nothing can change, and it doesn't count against the plan. Unarchive it to work on it again.` : "Keeps everything and makes it read-only: agents and people can still read it, but nothing can change and the merge queue stops. It doesn't count against the plan, and you can unarchive it any time. The safe choice before deleting."}</p>
    <div class="row"><button class="ghost" id="proj-archive">${S.state?.project?.archived ? "Unarchive" : "Archive…"}</button></div>` : ""}
    ${isOwner() ? `<h2 data-sec="delete">Delete project</h2>
    <p class="meta">Removes the repository with all its history, every workspace, and the project's tasks, reviews, attachments, people and keys. Agents' keys stop working. This can't be undone.</p>
    <div class="row"><button class="bad" id="proj-delete">Delete this project…</button></div>` : ""}`;
  for (const id of ["#settings-connect", "#settings-connect2"]) if ($(id)) $(id).onclick = (e) => { e.preventDefault(); showSkill(); };
  loadAudit();
  if ($("#proj-name-save")) $("#proj-name-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { displayName: $("#proj-name").value.trim() || null }); S.state.project.displayName = r.displayName; } catch { return; }
    toast("Name saved");
    setTitle("Settings");
  };
  if ($("#xfer-go")) $("#xfer-go").onclick = async () => {
    const to = $("#xfer-to").value;
    if (!(await ask({ title: `Hand ${S.project} to ${to}?`, body: `${to} isn't asked to accept: this happens right away. ${to} becomes an owner and the project counts against their plan instead of yours. You stay an owner too, until you remove yourself under People.`, ok: "Hand it over", danger: true }))) return;
    try { await site("POST", `/projects/${S.project}/transfer`, { login: to }); } catch { return; }
    toast(`${S.project} is ${to}'s now`);
    showSettings();
  };
  if ($("#proj-archive")) $("#proj-archive").onclick = async () => {
    const on = !S.state?.project?.archived;
    if (on && !(await ask({ title: `Archive ${S.project}?`, body: "It becomes read-only: nothing changes and the merge queue stops until an owner unarchives it. Nothing is deleted.", ok: "Archive" }))) return;
    try { await site("POST", `/projects/${S.project}/archive`, { archived: on }); } catch { return; }
    toast(on ? `${S.project} is archived` : `${S.project} is back`);
    if (S.state?.project) S.state.project.archived = on ? { at: Date.now(), byName: S.user?.login ?? null } : null;
    showSettings();
  };
  if ($("#proj-delete")) $("#proj-delete").onclick = async () => {
    const typed = await ask({ title: `Delete ${S.project}?`, body: "Everything in it goes, for good. Type the project's name to confirm.", ok: "Delete forever", danger: true, input: { label: "Project name", placeholder: S.project, required: true } });
    if (typed === null) return;
    if (typed !== S.project) return toast(`That isn't ${S.project}; nothing was deleted`);
    $("#proj-delete").disabled = true;
    try { await act("DELETE", `?confirm=${encodeURIComponent(typed)}`); } catch { $("#proj-delete").disabled = false; return; }
    track("project_delete");
    try { sessionStorage.setItem("loom-toast", `Deleted ${S.project}`); } catch {}
    location.href = "/";
  };
  for (const b of host.querySelectorAll("[data-key-save]")) b.onclick = async () => {
    const input = $(`[data-key-input="${b.dataset.keySave}"]`);
    if (!input.value.trim()) return;
    try { await act("PUT", `/settings/keys/${b.dataset.keySave}`, { value: input.value.trim() }); } catch { return; }
    toast("Key saved");
    showSettings();
  };
  $("#si-go").onclick = async () => {
    const name = $("#si-name").value.trim();
    if (!name) return toast("Name the agent that will hold the key");
    const scopes = [...host.querySelectorAll("[data-si-scope]")].filter((c) => c.checked).map((c) => c.dataset.siScope);
    let k;
    try { k = await act("POST", "/standins", { name, scopes, webhook: $("#si-hook").value.trim() || null }); } catch { return; }
    const install = `mkdir -p .claude/skills/mergery-${S.project}-standin && curl -fsS -H \"Authorization: Bearer $MERGERY_STANDIN_KEY\" "${k.skill}" > .claude/skills/mergery-${S.project}-standin/SKILL.md`;
    $("#si-out").innerHTML = `<p class="meta">Shown once. Give your agent the skill and the key; Mergery keeps only the key's hash.</p>
      <pre class="diff copy">export MERGERY_STANDIN_KEY=${esc(k.key)}</pre>
      ${k.webhookSecret ? `<p class="meta">Webhook signing secret: deliveries carry <span class="mono">x-loom-signature: sha256=&lt;HMAC of the body&gt;</span>.</p><pre class="diff copy">${esc(k.webhookSecret)}</pre>` : ""}
      <pre class="diff copy">${esc(install)}</pre>
      <div class="row"><button class="ghost mini" data-copy="${esc(k.key)}">Copy key</button><button class="ghost mini" data-copy="${esc(install)}">Copy install command</button></div>`;
    wireCopy($("#si-out"));
  };
  if ($("#chat-add")) $("#chat-add").onclick = async () => {
    const url = $("#chat-url").value.trim();
    if (!url) return $("#chat-url").focus();
    if (!/^https:\/\/(hooks\.slack\.com|(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks)\//.test(url) && !await ask({ title: "Not a Slack or Discord webhook?", body: "That doesn't look like a Slack or Discord incoming webhook URL. Mergery will post its own JSON there instead of a chat message.", ok: "Add it anyway" })) return;
    try { await act("POST", "/hooks", { url, events: ["attention"] }); } catch { return; }
    track("chat_hook_add", { to: /slack/.test(url) ? "slack" : /discord/.test(url) ? "discord" : "other" });
    toast("Added. Press Test to see a message in the channel.");
    showSettings();
  };
  if ($("#hook-add")) $("#hook-add").onclick = async () => {
    const url = $("#hook-url").value.trim();
    if (!url) return toast("Give the URL Mergery should post to");
    let h;
    try { h = await act("POST", "/hooks", { url, events: $("#hook-events").value.split(","), authorization: $("#hook-auth").value.trim() || undefined }); } catch { return; }
    $("#hook-out").innerHTML = `<p class="meta">Added. Signing secret, shown once: deliveries carry <span class="mono">x-loom-signature: sha256=&lt;HMAC of the body&gt;</span>. ${esc(h.howTo.replace(/^Shown once\. Check deliveries with it: x-loom-signature is sha256=<hex HMAC-SHA256 of the body>\. ?/, ""))}</p><pre class="diff copy">${esc(h.secret)}</pre><div class="row"><button class="ghost mini" data-copy="${esc(h.secret)}">Copy secret</button></div>`;
    wireCopy($("#hook-out"));
  };
  for (const b of host.querySelectorAll("[data-hook-test]")) b.onclick = async () => {
    try { const r = await act("POST", `/hooks/${b.dataset.hookTest}/test`); toast(r.status && r.status < 300 ? `Webhook answered ${r.status}` : `Webhook failed: ${r.error || r.status}`); } catch {}
  };
  for (const b of host.querySelectorAll("[data-hook-delete]")) b.onclick = async () => {
    if (!await ask({ title: "Delete this webhook?", body: "Mergery stops posting to it.", ok: "Delete", danger: true })) return;
    try { await act("DELETE", `/hooks/${b.dataset.hookDelete}`); } catch { return; }
    showSettings();
  };
  for (const b of host.querySelectorAll("[data-si-test]")) b.onclick = async () => {
    try { const r = await act("POST", `/standins/${b.dataset.siTest}/test`); toast(r.status && r.status < 300 ? `Webhook answered ${r.status}` : `Webhook failed: ${r.error || r.status}`); } catch {}
  };
  for (const b of host.querySelectorAll("[data-si-revoke]")) b.onclick = async () => {
    if (!await ask({ title: "Revoke this stand-in key?", body: "Your agent can no longer act for you or read what needs you here.", ok: "Revoke", danger: true })) return;
    try { await act("DELETE", `/standins/${b.dataset.siRevoke}`); } catch { return; }
    showSettings();
  };
  if ($("#imp-issues")) $("#imp-issues").onclick = async () => {
    $("#imp-issues").disabled = true;
    try {
      const r = await act("POST", "/import/issues", { token: $("#imp-token").value.trim() || undefined });
      track("import_issues", { any: r.created > 0 });
      toast(`${r.created} new task${r.created === 1 ? "" : "s"} from ${r.repo}${r.skipped ? `; ${r.skipped} already here` : ""}`);
    } catch {} finally { $("#imp-issues").disabled = false; }
  };
  wireMirror(mir);
  if ($("#vis-toggle")) $("#vis-toggle").onclick = async () => {
    const to = vis === "private" ? "public" : "private";
    if (!await ask(to === "private"
      ? { title: "Make this project private?", body: "Only members and its agents will see it.", ok: "Make private" }
      : { title: "Make this project public?", body: "Anyone will be able to see its work.", ok: "Make public", danger: true })) return;
    try { const r = await act("POST", "/settings", { visibility: to }); S.state.project.visibility = r.visibility; } catch { return; }
    toast(`${S.project} is now ${to}`);
    showSettings();
  };
  for (const b of document.querySelectorAll("[data-review-mode]")) b.onclick = async () => {
    const mode = b.dataset.reviewMode;
    const body = mode === "turbo" ? { mode, minutes: Number($("#turbo-hours")?.value || 4) * 60 } : { mode };
    try { const r = await act("POST", "/settings", { reviewMode: body }); S.state.project.reviewMode = r.reviewMode; } catch { return; }
    toast(`Review mode: ${mode[0].toUpperCase()}${mode.slice(1)}`);
    showSettings();
  };
  if ($("#mode-toggle")) $("#mode-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { approvalMode: S.state.project.approvalMode === "count" ? "weighted" : "count" }); S.state.project.approvalMode = r.approvalMode; } catch { return; }
    showSettings();
  };
  if ($("#threads-toggle")) $("#threads-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { resolveThreads: S.state.project.resolveThreads === false }); S.state.project.resolveThreads = r.resolveThreads; } catch { return; }
    showSettings();
  };
  if ($("#pv-save")) $("#pv-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { preview: { command: $("#pv-cmd").value.trim() || null, dir: $("#pv-dir").value.trim() } }); S.state.project.preview = r.preview; } catch { return; }
    toast("Previews on"); showSettings();
  };
  if ($("#pv-off")) $("#pv-off").onclick = async () => {
    try { const r = await act("POST", "/settings", { preview: null }); S.state.project.preview = r.preview; } catch { return; }
    showSettings();
  };
  if ($("#ev-save")) $("#ev-save").onclick = async () => {
    const kind = $("#ev-kind").value, text = $("#ev-text").value.trim();
    try { await act("POST", "/evals", { name: $("#ev-name").value.trim(), kind, ...(kind === "command" ? { command: text } : { rubric: text }), blocking: $("#ev-block").checked, threshold: Number($("#ev-th").value) }); } catch { return; }
    toast("Eval added"); showSettings();
  };
  for (const b of document.querySelectorAll("[data-eval-remove]")) b.onclick = async () => {
    try { await act("DELETE", `/evals/${encodeURIComponent(b.dataset.evalRemove)}`); } catch { return; }
    showSettings();
  };
  if ($("#cs-save")) $("#cs-save").onclick = async () => {
    try { await act("POST", "/check-secrets", { name: $("#cs-name").value.trim(), value: $("#cs-value").value, onDemand: $("#cs-demand").checked }); } catch { return; }
    toast("Secret saved"); showSettings();
  };
  for (const b of document.querySelectorAll("[data-secret-remove]")) b.onclick = async () => {
    try { await act("DELETE", `/check-secrets/${encodeURIComponent(b.dataset.secretRemove)}`); } catch { return; }
    showSettings();
  };
  for (const b of document.querySelectorAll("[data-secret-demand]")) b.onclick = async () => {
    try { await act("POST", "/check-secrets", { name: b.dataset.secretDemand, onDemand: !!b.dataset.on }); } catch { return; }
    showSettings();
  };
  if ($("#dl-save")) $("#dl-save").onclick = async () => {
    try { const r = await act("POST", "/agent-limits", { limits: readLimitsForm("dl") }); S.state.project.agentLimits = r.defaults; } catch { return; }
    toast("Default agent limits saved");
  };
  if ($("#trust-toggle")) $("#trust-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { trust: !S.state.project.trust.on }); S.state.project.trust = r.trust; } catch { return; }
    showSettings();
  };
  if ($("#trust-backfill")) $("#trust-backfill").onclick = async () => {
    // Turning Trust on again sends whatever it's missing.
    try { const r = await act("POST", "/settings", { trust: true }); S.state.project.trust = r.trust; } catch { return; }
    toast("Copying to Trust; the count updates as each one lands");
    showSettings();
  };
  if ($("#trust-connect")) $("#trust-connect").onclick = async () => {
    try { const r = await act("POST", "/settings", { trust: { url: $("#trust-url").value.trim(), key: $("#trust-key").value.trim() } }); S.state.project.trust = r.trust; } catch { return; }
    toast("Trust space connected");
    showSettings();
  };
  if ($("#trust-forget")) $("#trust-forget").onclick = async () => {
    try { const r = await act("POST", "/settings", { trust: null }); S.state.project.trust = r.trust; } catch { return; }
    showSettings();
  };
  if ($("#bisect-toggle")) $("#bisect-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { autoBisect: S.state.project.autoBisect === false }); S.state.project.autoBisect = r.autoBisect; } catch { return; }
    showSettings();
  };
  if ($("#rules-toggle")) $("#rules-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { rulesProtected: S.state.project.rulesProtected === false }); S.state.project.rulesProtected = r.rulesProtected; } catch { return; }
    toast(S.state.project.rulesProtected ? "Rule files need a person's approval" : "Rule files go through normal review");
    showSettings();
  };
  if ($("#noreview-save")) $("#noreview-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { noReviewPaths: $("#noreview-paths").value.split(",").map((p) => p.trim()).filter(Boolean) }); S.state.project.noReviewPaths = r.noReviewPaths; } catch { return; }
    toast(S.state.project.noReviewPaths.length ? "Saved: those paths land without review" : "Every change needs review again");
    showSettings();
  };
  if ($("#checks-save")) $("#checks-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { checks: { command: $("#checks-cmd").value } }); S.state.project.checks = r.checks; } catch { return; }
    toast(S.state.project.checks ? "Checks saved" : "Checks turned off");
    showSettings();
  };
  if ($("#checks-size")) $("#checks-size").onclick = async () => {
    try { const r = await act("POST", "/settings", { checks: { size: $("#checks-size").dataset.size } }); S.state.project.checks = r.checks; } catch { return; }
    toast("Check machine changed");
    showSettings();
  };
  for (const [id, key] of [["#model-reviewers", "reviewers"], ["#model-intent", "intent"]]) {
    if ($(id) && isOwner()) $(id).onchange = async () => {
      try { const r = await act("POST", "/settings", { model: { [key]: $(id).checked } }); S.state.project.model = r.model; } catch { $(id).checked = !$(id).checked; return; }
      toast($(id).checked ? "Turned on" : "Turned off");
    };
  }
  if ($("#review-agent-save")) $("#review-agent-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { reviewAgent: { enabled: $("#review-agent-on").checked, afterMinutes: Number($("#review-agent-after").value) } }); S.state.project.reviewAgent = { ...S.state.project.reviewAgent, ...r.reviewAgent }; } catch { return; }
    toast(S.state.project.reviewAgent.enabled ? "Review agent on" : "Review agent off");
    showSettings();
  };
  if ($("#trace-save")) {
    // The owner's patterns aren't in the public state (one might quote a secret), so they're fetched here.
    traceFetch("/traces/settings").then((t) => { if ($("#trace-redact")) $("#trace-redact").value = (t.redact ?? []).join("\n"); }).catch(() => {});
    for (const a of document.querySelectorAll("[data-connect-traces]")) a.onclick = (e) => { e.preventDefault(); showSkill(); };
    $("#trace-save").onclick = async () => {
      const redact = $("#trace-redact").value.split("\n").map((x) => x.trim()).filter(Boolean);
      try {
        const r = await act("POST", "/settings", { traces: { thoughts: $("#trace-thoughts").checked, agentsCanRead: $("#trace-agents").checked, askAll: $("#trace-ask-all").checked, public: $("#trace-public").checked, redact } });
        S.state.project.traces = { ...S.state.project.traces, thoughts: r.traces.thoughts, agentsCanRead: r.traces.agentsCanRead, askAll: r.traces.askAll, public: r.traces.public && S.state.project.visibility !== "private", redactRules: r.traces.redact.length };
      } catch { return; }
      toast("Trace settings saved");
    };
  }
  wireBilling(host);
  if ($("#mail-on")) $("#mail-on").onclick = async () => {
    try { await act("POST", "/me/email", { email: $("#mail-on").dataset.to }); } catch { return; }
    toast("Email on");
    showSettings();
  };
  if ($("#org-move-go")) $("#org-move-go").onclick = async () => {
    const to = $("#org-move").value || null;
    try { await site("POST", `/projects/${S.project}/org`, { org: to }); } catch { return; }
    toast(to ? `Moved into ${to}` : "It's yours now");
    if (S.state) S.state.project.org = to;
    showSettings();
  };
  if ($("#mail-off")) $("#mail-off").onclick = async () => {
    try { await act("POST", "/me/email", { email: null }); } catch { return; }
    toast("Email off");
    showSettings();
  };
  if ($("#mail-digest")) $("#mail-digest").onchange = async () => {
    try { await act("POST", "/me/email/prefs", { digest: $("#mail-digest").value === "daily" }); } catch { return; }
    track("email_prefs", { what: "digest" });
    toast($("#mail-digest").value === "daily" ? "One digest a day" : "Email as things come");
  };
  for (const b of host.querySelectorAll("[data-mail-kind]")) b.onchange = async () => {
    const kinds = [...host.querySelectorAll("[data-mail-kind]")].filter((x) => x.checked).map((x) => x.dataset.mailKind);
    try { await act("POST", "/me/email/prefs", { kinds }); } catch { b.checked = !b.checked; return; }
    track("email_prefs", { what: "kinds" });
  };
  if ($("#mail-test")) $("#mail-test").onclick = async () => {
    try { const r = await act("POST", "/me/email/test", {}); toast(`Sent to ${r.to}`); } catch { return; }
  };
  if ($("#q-save")) $("#q-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { questions: { maxOpen: Number($("#q-max").value), deadlineMinutes: Number($("#q-deadline").value) } }); S.state.project.questions = r.questions; } catch { return; }
    toast("Saved");
    showSettings();
  };
  if ($("#mem-add")) $("#mem-add").onclick = async () => {
    const { login, email } = personFields("#mem-login", "#mem-email");
    const owner = $("#mem-owner").checked;
    if (!login && !email) return;
    if (login) {
      // The members list comes back as it always has; what happened to the email rides in a header.
      const res = await fetch(`/api/projects/${S.project}/members`, { method: "POST", headers: { ...(store.get(keyName()) ? { authorization: `Bearer ${store.get(keyName())}` } : {}), "content-type": "application/json" }, body: JSON.stringify({ login, owner, email: email || undefined }) });
      if (!res.ok) return toast((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const mail = res.headers.get("x-loom-mail");
      track("invite_send", { to: "project", by: "login", emailed: !!(mail && JSON.parse(decodeURIComponent(mail))?.sent) });
      toast(`Added ${login}. They sign in with GitHub.${mailNote(mail ? JSON.parse(decodeURIComponent(mail)) : null)}`);
    } else {
      if (!S.user) return toast("Sign in with GitHub to invite by email");
      let r;
      try { r = await site("POST", `/projects/${S.project}/invites`, { email, owner }); } catch { return; }
      track("invite_send", { to: "project", by: "email", emailed: !!r.mail?.sent });
      if (!r.mail.sent) await navigator.clipboard?.writeText(r.url).catch(() => {});
      toast(r.mail.sent ? `Invite emailed to ${email}` : `Invite made, but not emailed: ${r.mail.reason}. Link copied.`);
    }
    showSettings();
  };
  wireCopy(host);
  for (const b of host.querySelectorAll("[data-email-revoke]")) b.onclick = async () => {
    try { await site("DELETE", `/projects/${S.project}/invites/${b.dataset.emailRevoke}`); } catch { return; }
    toast("Invite withdrawn");
    showSettings();
  };
  for (const b of host.querySelectorAll("[data-member-remove]")) b.onclick = async () => {
    if (!await ask({ title: "Remove this person?", body: "They lose access to the project. You can invite them again later.", ok: "Remove", danger: true })) return;
    try { await act("DELETE", `/members/${b.dataset.memberRemove}`); } catch { return; }
    showSettings();
  };
  for (const b of host.querySelectorAll("[data-key-remove]")) b.onclick = async () => {
    if (!await ask({ title: "Remove this key?", body: "The deputy falls back to the server's key, or to Clef.", ok: "Remove key", danger: true })) return;
    try { await act("DELETE", `/settings/keys/${b.dataset.keyRemove}`); } catch { return; }
    toast("Key removed");
    showSettings();
  };
  // Wrap each <h2 data-sec> and what follows it in a section, then lay the
  // sections out as one page per group, with a nav that says each group's state.
  const body = host, secs = {};
  let cur = null;
  for (const el of [...body.childNodes]) {
    if (el.nodeType === 1 && el.matches("h2[data-sec]")) { cur = document.createElement("section"); cur.className = "set-sec"; cur.dataset.sec = el.dataset.sec; secs[el.dataset.sec] = cur; }
    if (cur) cur.appendChild(el); else el.remove();
  }
  const p = S.state?.project ?? {};
  const ra = p.reviewAgent ?? { enabled: true };
  const status = {
    general: `${p.archived ? "Archived · " : ""}${vis === "private" ? "Private" : "Public"}${mir?.mirror ? " · mirrored" : ""}`,
    people: `${people.length} ${people.length === 1 ? "person" : "people"}${org ? ` · ${org}` : ""}`,
    agents: p.agentLimits ? "Limits set" : "No limits",
    review: `${{ cautious: "Cautious", turbo: "Turbo", auto: "Auto" }[p.reviewMode?.mode ?? "auto"]} · ${p.approvalMode === "count" ? "counted" : "weighted"} · reviewer ${ra.enabled ? "on" : "off"}`,
    checks: p.checks ? `Checks on${p.preview ? " · previews" : ""}` : `No checks${p.preview ? " · previews" : ""}`,
    traces: p.traces?.public ? "Published" : "Members only",
    models: (() => { const n = s.keys.filter((k) => k.saved).length; return n ? `${n} key${n === 1 ? "" : "s"}` : s.jevUses ? "Server key" : "No keys"; })(),
    integrations: [hooks.some(chatHook) ? "Chat" : "", hooks.filter((h) => !chatHook(h)).length ? `${hooks.filter((h) => !chatHook(h)).length} webhook${hooks.filter((h) => !chatHook(h)).length === 1 ? "" : "s"}` : "", p.trust?.on ? "Trust" : ""].filter(Boolean).join(" · ") || "None",
    audit: "Who did what",
    you: mail?.email ? (mail.digest ? "Daily digest" : "Emailing you") : si.standins.some((x) => !x.revoked && x.for === S.me?.id) ? "Stand-in set" : "",
  };
  const groups = SETTINGS_GROUPS.map(([id, label, ids]) => [id, label, ids.filter((x) => secs[x])]).filter(([, , ids]) => ids.length);
  if (settingsTab && !groups.some(([id]) => id === settingsTab)) settingsTab = null;
  const shell = document.createElement("div");
  shell.className = "settings";
  shell.innerHTML = `<nav class="set-nav" aria-label="Settings sections">
      <input id="settings-search" type="search" placeholder="Search settings" autocomplete="off" value="${esc(settingsQuery)}">
      ${groups.map(([id, label]) => `<button type="button" class="set-tab" data-settings-tab="${id}"><span>${esc(label)}</span><small>${esc(status[id] ?? "")}</small></button>`).join("")}
    </nav>
    <div class="set-main"><button type="button" class="ghost set-back">‹ All settings</button><h2 class="set-title"></h2><p class="meta set-none" hidden>No setting matches that. Try a word like “key”, “review” or “email”.</p></div>`;
  const main = shell.querySelector(".set-main");
  for (const [id, , ids] of groups) for (const x of ids) { secs[x].dataset.group = id; if (x === "delete") secs[x].classList.add("danger"); main.appendChild(secs[x]); }
  body.appendChild(shell);
  const phone = () => matchMedia("(max-width: 700px)").matches;
  const show = () => {
    const q = settingsQuery.trim().toLowerCase();
    const tab = settingsTab ?? (phone() ? null : groups[0][0]);
    shell.classList.toggle("at-index", !q && !tab);
    shell.classList.toggle("searching", !!q);
    let any = false;
    for (const sec of main.querySelectorAll(".set-sec")) {
      const on = q ? sec.textContent.toLowerCase().includes(q) : sec.dataset.group === tab;
      sec.hidden = !on; any ||= on;
      // Searching: sections named for the word first, the danger zone last.
      sec.style.order = !q ? "" : sec.classList.contains("danger") ? "2" : sec.querySelector("h2").textContent.toLowerCase().includes(q) ? "0" : "1";
    }
    for (const b of shell.querySelectorAll(".set-tab")) {
      b.classList.toggle("on", !q && b.dataset.settingsTab === tab);
      b.classList.toggle("dim", !!q && !main.querySelector(`.set-sec[data-group="${b.dataset.settingsTab}"]:not([hidden])`));
      if (!q && b.dataset.settingsTab === tab) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    }
    main.querySelector(".set-title").textContent = q ? `Matching “${settingsQuery.trim()}”` : groups.find(([id]) => id === tab)?.[1] ?? "";
    main.querySelector(".set-none").hidden = !q || any;
  };
  for (const a of body.querySelectorAll("[data-settings-tab]")) a.addEventListener("click", (e) => { e.preventDefault(); settingsTab = a.dataset.settingsTab; settingsQuery = ""; $("#settings-search").value = ""; show(); window.scrollTo(0, 0); dialogLink(`settings/${settingsTab}`); });
  shell.querySelector(".set-back").onclick = () => { settingsTab = null; settingsQuery = ""; $("#settings-search").value = ""; show(); window.scrollTo(0, 0); dialogLink("settings"); };
  $("#settings-search").oninput = (e) => { settingsQuery = e.target.value; show(); };
  show();
}

/** Review mode: Cautious, Auto or Turbo (src/reviewmode.ts). Owners switch it here; Turbo always has an end time. */
function reviewModeSection(rm) {
  const mode = rm?.mode ?? "auto";
  const label = { cautious: "Cautious", auto: "Auto", turbo: "Turbo" };
  const what = {
    cautious: "A person approves every change, and it needs at least 2 approvals.",
    auto: "Protected paths and rule files need a person; everything else needs the usual approvals below.",
    turbo: "Changes outside protected paths land as soon as their checks pass, with no approval first. Protected paths and rule files still need a person.",
  };
  const until = mode === "turbo" && rm?.until ? ` until ${new Date(rm.until).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}, then Auto again` : "";
  return `<h2 data-sec="review-mode">Review mode</h2>
    <p class="meta"><b>${label[mode]}${esc(until)}.</b> ${what[mode]}</p>
    ${isOwner() ? `<div class="row">${["cautious", "auto", "turbo"].map((m) => `<button class="${m === mode ? "mode-on" : "ghost"}" aria-pressed="${m === mode}" data-review-mode="${m}"${m === mode && m !== "turbo" ? " disabled" : ""}>${label[m]}</button>`).join("")}
      <label class="meta">Turbo for <select id="turbo-hours">${[1, 2, 4, 8, 24].map((h) => `<option value="${h}"${h === 4 ? " selected" : ""}>${h} h</option>`).join("")}</select></label></div>` : ""}`;
}
