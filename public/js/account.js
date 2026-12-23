import { $, S, ago, ask, esc, githubUrl, loadingHtml, openDetail, plural, projectLink, site, toast, track } from "./core.js";
import { showSignIn, signIn } from "./signin.js";
import { setTitle } from "./pages.js";
import { emailInvitesHtml, mailNote, personFields, planHtml, showNewProject, wireBilling, wireCopy } from "./newproject.js";

// ── the inbox: what needs you across every project you belong to, and a line about each project ──
let inbox = null;
/** The header's Inbox count. Signed in only; checked on load and every two minutes. */
export async function refreshInbox() {
  if (!S.user) return;
  try { inbox = await fetch("/api/inbox", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)); } catch { return; }
  if (!inbox) return;
  $("#inbox-open").hidden = false;
  $("#inbox-count").hidden = !inbox.needsYou;
  $("#inbox-count").textContent = inbox.needsYou;
  $("#inbox-open").title = inbox.needsYou ? `${plural(inbox.needsYou, ["thing needs", "things need"])} you across your projects` : "Nothing needs you right now";
  if ($("#detail").open && location.hash === "#inbox") drawInbox();
  if ($("#projects-home")) drawProjectsHome();
}
$("#inbox-open").onclick = () => { if (location.hash === "#inbox") showInbox(); else location.hash = "inbox"; };
window.addEventListener("hashchange", () => { if (location.hash === "#inbox") showInbox(); });
$("#detail").addEventListener("close", () => { if (location.hash === "#inbox") history.replaceState(null, "", `${location.pathname}${location.search}`); });

export async function showInbox() {
  if (!S.user) return showSignIn("Sign in with GitHub to see what needs you across your projects.");
  openDetail(`<h3>Inbox</h3>${loadingHtml("Asking each of your projects…")}`);
  await refreshInbox();
  drawInbox();
}

/** One line for an item: its text, the project's page for it, and, for a question with options, the answers in place. */
function inboxItemHtml(p, i) {
  const d = i.detail ?? {};
  const opts = i.kind === "question" && d.options && typeof d.options === "object"
    ? `<div class="opts">${Object.entries(d.options).map(([k, v]) => `<button class="ghost mini" data-ib-answer="${esc(p.name)}" data-threads="${d.threads.join(",")}" data-opt="${esc(k)}" title="${esc(typeof v === "string" ? v : "")}">${esc(k)}</button>`).join("")}</div>` : "";
  const reply = i.kind === "question" ? `<div class="row"><input data-ib-text="${esc(p.name)}:${d.threads.join(",")}" placeholder="Answer in your own words…"><button class="mini" data-ib-send="${esc(p.name)}:${d.threads.join(",")}">Send</button></div>` : "";
  return `<div class="ib-item ${esc(i.kind)}"><div class="row"><span class="pill">${esc(INBOX_KIND[i.kind] ?? i.kind)}</span><span class="grow">${esc(i.text)}</span><span class="meta">${i.since ? `${ago(i.since)} ago` : ""}</span><a class="button mini" href="${esc(i.url)}">Open</a></div>${opts}${reply}</div>`;
}
const INBOX_KIND = { question: "question", dispute: "dispute", approval: "approve", brief: "look at", contest: "pick one", review: "review", task: "task for you", stuck: "stuck" };

/** The projects table and each project's waiting items, for the Inbox dialog and the projects home. */
function inboxParts() {
  const ps = inbox.projects.slice().sort((a, b) => b.summary.needsYou - a.summary.needsYou || (b.summary.lastLanding?.at ?? 0) - (a.summary.lastLanding?.at ?? 0));
  const checks = (c) => !c ? `<span class="meta" title="No check command: main isn't tested before it moves">no checks</span>` : c.lastOk === false ? `<span class="pill conflict" title="${esc(c.command)}">failing</span>` : c.lastOk ? `<span class="pill merged" title="${esc(c.command)}">passing</span>` : `<span class="meta" title="${esc(c.command)}">not run yet</span>`;
  const rows = ps.map((p) => `<tr><td>${projectLink(p.name)}${p.private ? ` <span class="meta">private</span>` : ""}</td>
      <td>${p.summary.needsYou ? `<span class="tcount">${p.summary.needsYou}</span>` : `<span class="meta">0</span>`}${p.summary.stuck ? ` <span class="meta">${p.summary.stuck} stuck</span>` : ""}</td>
      <td>${p.summary.agentsActive || `<span class="meta">0</span>`}</td>
      <td>${p.summary.lastLanding ? `<a href="/?project=${encodeURIComponent(p.name)}#change/${p.summary.lastLanding.change}">#${p.summary.lastLanding.change} ${esc(p.summary.lastLanding.title)}</a> <span class="meta">${ago(p.summary.lastLanding.at)} ago</span>` : `<span class="meta">nothing yet</span>`}</td>
      <td>${checks(p.summary.checks)}</td></tr>`).join("");
  const table = ps.length ? `<table class="ib-projects"><thead><tr><th>Project</th><th>Needs you</th><th>Agents at work</th><th>Last landing</th><th>Checks</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="meta">You aren't in any project yet.</p>`;
  const waiting = ps.filter((p) => p.items.length).map((p) => `<h2>${projectLink(p.name)} <small class="meta">${plural(p.items.length, ["item", "items"])}</small></h2>${p.items.map((i) => inboxItemHtml(p, i)).join("")}`).join("");
  const lead = `What needs you in every project you belong to${inbox.needsYou ? `: ${plural(inbox.needsYou, ["thing", "things"])}` : ". Nothing does right now"}.`;
  return { table, waiting, lead };
}

function drawInbox() {
  if (!inbox) { openDetail(`<h3>Inbox</h3><p class="empty">Couldn't reach your projects. Try again in a moment.</p>`); return; }
  const { table, waiting, lead } = inboxParts();
  openDetail(`<h3>Inbox</h3>
    <p class="meta">${lead}</p>
    ${waiting}
    <h2>Your projects</h2>
    ${table}`);
  wireInboxAnswers($("#detail-body"));
}

/**
 * With no project on screen (the projects home, or no project yet), the project's sub-nav and My work have nothing
 * to open: hide them, and drop a project page's link (#settings after a sign-in, say) so it can't draw an empty frame or ask
 * to sign in to nothing. The Inbox, account and org links still open.
 */
export function noProjectChrome() {
  $("#subnav").hidden = true;
  $("#work-open").hidden = true;
  if (location.hash && !/^#(inbox|account|org\/[a-z0-9-]+)$/.test(location.hash)) history.replaceState(null, "", `${location.pathname}${location.search}`);
}

/**
 * Signed in with several projects and none picked: the page to land on. Each project's needs-you count, agents at
 * work, last landing and checks, then what's waiting in each, answerable in place.
 */
export async function renderProjectsHome() {
  $("#more").hidden = true;
  noProjectChrome();
  setTitle("Your projects");
  $("main").innerHTML = `<section id="projects-home" class="projects-home"><h1>Your projects</h1>${loadingHtml("Asking each of your projects…")}</section>`;
  if (!inbox) await refreshInbox();
  drawProjectsHome();
}

function drawProjectsHome() {
  const root = $("#projects-home");
  if (!root) return;
  if (!inbox) { root.innerHTML = `<h1>Your projects</h1><p class="empty">Couldn't reach your projects. Try again in a moment.</p>`; return; }
  // A redraw shouldn't throw away an answer being typed.
  if (root.contains(document.activeElement) && document.activeElement.matches("input") && document.activeElement.value) return;
  const { table, waiting, lead } = inboxParts();
  root.innerHTML = `<h1>Your projects</h1>
    <p class="meta">${lead}</p>
    ${table}
    ${waiting ? `<h2 class="ph-needs">Needs you</h2>${waiting}` : ""}
    <p class="meta ph-new"><a href="#" id="ph-new">New project</a></p>`;
  $("#ph-new").onclick = (e) => { e.preventDefault(); showNewProject(); };
  wireInboxAnswers(root);
}

/** Answer a question from the inbox or the projects home, by option or in your own words. */
function wireInboxAnswers(root) {
  const answer = async (name, threads, body) => {
    const res = await fetch(`/api/projects/${encodeURIComponent(name)}/questions/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threads: threads.split(",").map(Number), body }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return toast(data.error ?? `HTTP ${res.status}`);
    track("question_answer", { how: root.id === "projects-home" ? "projects_home" : "inbox" });
    toast("Answered");
    if (document.activeElement && root.contains(document.activeElement)) document.activeElement.blur();
    refreshInbox();
  };
  for (const b of root.querySelectorAll("[data-ib-answer]")) b.onclick = () => answer(b.dataset.ibAnswer, b.dataset.threads, `Go with “${b.dataset.opt}”.`);
  for (const b of root.querySelectorAll("[data-ib-send]")) b.onclick = () => {
    const [name, threads] = b.dataset.ibSend.split(":");
    const input = root.querySelector(`[data-ib-text="${b.dataset.ibSend}"]`);
    const v = input.value.trim();
    if (v) { input.value = ""; answer(name, threads, v); }
  };
}

/** What belongs to a person rather than a project: where Mergery emails them, their plan, their orgs. */
export async function showAccount() {
  if (!S.user) return showSignIn("Sign in with GitHub to see your account.");
  let a;
  try { a = await site("GET", "/account"); } catch { return; }
  const plan = await planHtml();
  openDetail(`
    <h3>Your account</h3>
    <p class="meta">Signed in with GitHub as <b>${esc(a.login)}</b>.${a.owner ? ` You run this site: <a href="/admin">see signups and usage</a>.` : ""}</p>
    <h2>Email</h2>
    <p class="meta">Where Mergery emails you when something needs you. Each project emails you only once you turn it on in that project's Settings.</p>
    <div class="row"><input id="acct-email" type="email" class="grow" placeholder="you@example.com" value="${esc(a.email ?? "")}"><button class="ghost" id="acct-email-save">Save</button></div>
    ${plan ? `<h2>Your plan</h2><p class="meta">For projects you own yourself. An organization's projects run on its own plan.</p>${plan}` : ""}
    <h2>Organizations</h2>
    <p class="meta">An organization owns projects. Everyone you invite to it is a member of all of them, and its owners own them, so you add people once instead of project by project.</p>
    ${a.orgs.length ? a.orgs.map((o) => `<div class="qrow"><a class="grow" href="#org/${esc(o.slug)}">${esc(o.name)}</a><span class="role">${esc(o.role)}</span><span class="meta">${o.projects} project${o.projects === 1 ? "" : "s"}</span></div>`).join("") : `<p class="meta">You aren't in one yet.</p>`}
    <div class="row"><input id="org-name" class="grow" placeholder="New organization's name, e.g. Acme"><input id="org-slug" placeholder="its link: acme" pattern="[a-z0-9-]+"><button class="ghost" id="org-create">Create</button></div>
    <h2>Personal tokens</h2>
    <p class="meta">For your own scripts and command-line tools: a token acts as you on the project API (<span class="mono">Authorization: Bearer mergery_pat_…</span>), with the same rights you have. Agents should connect as agents instead, so their work is theirs. Mergery keeps only a hash, so a token is shown once.</p>
    <div id="acct-tokens"></div>
    <div class="row"><input id="tok-name" class="grow" placeholder="What will use it, e.g. release script"><select id="tok-days"><option value="30">30 days</option><option value="90">90 days</option><option value="366">1 year</option><option value="">No expiry</option></select><button class="ghost" id="tok-make">Make token</button></div>
    <div id="tok-out"></div>
    <h2>Signed-in browsers</h2>
    <p class="meta">Where you're signed in to Mergery. Sign out any you don't recognize.</p>
    <div id="acct-sessions"></div>
    <h2>Your projects</h2>
    ${a.projects.length ? `<p>${a.projects.map(projectLink).join(" · ")}</p><p class="meta"><a href="#inbox">See what needs you in each, and how each is doing →</a></p>` : `<p class="meta">None of your own yet.</p>`}
    <div class="row"><button class="ghost" id="acct-new">New project</button></div>`);
  wireBilling($("#detail-body"));
  const slugOf = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 39);
  let typed = false;
  $("#org-slug").oninput = () => { typed = true; };
  $("#org-name").oninput = () => { if (!typed) $("#org-slug").value = slugOf($("#org-name").value); };
  $("#org-create").onclick = async () => {
    const slug = $("#org-slug").value.trim() || slugOf($("#org-name").value);
    if (!slug) return toast("Give it a name");
    try { await site("POST", "/orgs", { slug, name: $("#org-name").value.trim() || slug }); } catch { return; }
    track("org_create");
    location.hash = `org/${slug}`;
  };
  $("#acct-email-save").onclick = async () => {
    try { await site("POST", "/account/email", { email: $("#acct-email").value.trim() || null }); } catch { return; }
    toast($("#acct-email").value.trim() ? "Saved" : "Email address removed");
  };
  $("#acct-new").onclick = () => showNewProject();
  loadCredentials();
  $("#tok-make").onclick = async () => {
    const name = $("#tok-name").value.trim();
    if (!name) return toast("Name it after what will use it");
    const days = $("#tok-days").value;
    let t;
    try { t = await site("POST", "/account/tokens", { name, days: days ? Number(days) : null }); } catch { return; }
    $("#tok-name").value = "";
    $("#tok-out").innerHTML = `<div class="card key-card"><p class="meta">Copy it now: Mergery won't show it again.</p><div class="row"><input class="grow mono" readonly value="${esc(t.token)}" id="tok-new"><button class="ghost" id="tok-copy">Copy</button></div></div>`;
    $("#tok-copy").onclick = () => navigator.clipboard?.writeText(t.token).then(() => toast("Token copied"));
    loadCredentials();
  };
}

/** The account page's personal tokens and signed-in browsers, each with a way to end it. */
async function loadCredentials() {
  const [tokens, sessions] = await Promise.all([site("GET", "/account/tokens").catch(() => null), site("GET", "/account/sessions").catch(() => null)]);
  const when = (t) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  if ($("#acct-tokens") && tokens) {
    $("#acct-tokens").innerHTML = tokens.length ? tokens.map((t) => `<div class="qrow"><span class="grow"><b>${esc(t.name)}</b> <span class="meta mono">…${esc(t.last4)}</span></span><span class="meta">${t.lastUsed ? `used ${ago(t.lastUsed)} ago` : "not used yet"} · ${t.expiresAt ? `expires ${when(t.expiresAt)}` : "no expiry"}</span><button class="ghost mini" data-tok-revoke="${esc(t.id)}">Revoke</button></div>`).join("") : `<p class="meta">No tokens.</p>`;
    for (const b of $("#acct-tokens").querySelectorAll("[data-tok-revoke]")) b.onclick = async () => {
      if (!(await ask({ title: "Revoke this token?", body: "Anything using it stops working right away.", ok: "Revoke", danger: true }))) return;
      try { await site("DELETE", `/account/tokens/${b.dataset.tokRevoke}`); } catch { return; }
      toast("Token revoked");
      loadCredentials();
    };
  }
  if ($("#acct-sessions") && sessions) {
    const others = sessions.filter((x) => !x.current).length;
    $("#acct-sessions").innerHTML = (sessions.length ? sessions.map((x) => `<div class="qrow"><span class="grow"><b>${esc(x.device)}</b>${x.current ? ` <span class="role">this browser</span>` : ""}</span><span class="meta">signed in ${when(x.createdAt)} · seen ${ago(x.lastSeen)} ago</span>${x.current ? "" : `<button class="ghost mini" data-sess-end="${esc(x.id)}">Sign out</button>`}</div>`).join("") : `<p class="meta">Sessions from before this list existed aren't shown; "Sign out everywhere else" ends them too.</p>`)
      + `<div class="row"><button class="ghost" id="sess-others">Sign out everywhere else${others ? ` (${others})` : ""}</button></div>`;
    for (const b of $("#acct-sessions").querySelectorAll("[data-sess-end]")) b.onclick = async () => {
      try { await site("DELETE", `/account/sessions/${b.dataset.sessEnd}`); } catch { return; }
      toast("Signed out there");
      loadCredentials();
    };
    $("#sess-others").onclick = async () => {
      if (!(await ask({ title: "Sign out everywhere else?", body: "Every other browser signed in as you is signed out, including ones from before this list. This one stays signed in.", ok: "Sign out the others", danger: true }))) return;
      try { await site("POST", "/account/sessions/others", {}); } catch { return; }
      toast("Signed out everywhere else");
      loadCredentials();
    };
  }
}

/** An organization: its people, invite links, projects and plan. */
export async function showOrg(slug) {
  if (!S.user) return showSignIn(`Sign in with GitHub to see ${slug}.`);
  let o;
  try { o = await site("GET", `/orgs/${slug}`); } catch { return; }
  if (!o.role) return openDetail(`<h3>${esc(o.name)}</h3><p>You aren't in ${esc(o.name)}. Ask one of its owners for an invite link.</p>`);
  const owner = o.role === "owner";
  const me_ = S.user.login.toLowerCase();
  const plan = await planHtml(slug);
  openDetail(`
    <h3>${esc(o.name)}</h3>
    <p class="meta">Organization <b>${esc(o.slug)}</b>. You're ${owner ? "an owner" : "a member"}. <a href="#account">Your account</a></p>
    <h2>People</h2>
    <p class="meta">Members are members of every project ${esc(o.name)} owns; owners own them all and manage people, invites and the plan.</p>
    ${o.members.map((m) => `<div class="qrow"><span class="grow">${esc(m.login)}${m.login === me_ ? " (you)" : ""}</span><span class="role">${esc(m.role)}</span>${owner && m.login !== me_ ? `<button class="ghost mini" data-org-role="${esc(m.login)}" data-to="${m.role === "owner" ? "member" : "owner"}">Make ${m.role === "owner" ? "member" : "owner"}</button><button class="ghost mini" data-org-remove="${esc(m.login)}">Remove</button>` : ""}</div>`).join("")}
    ${owner ? `<div class="row"><input id="om-login" class="grow" placeholder="GitHub login, e.g. octocat"><input id="om-email" class="grow" type="email" autocomplete="off" placeholder="Email (optional)"><label class="check"><input id="om-owner" type="checkbox"> Owner</label><button class="ghost" id="om-add">Add</button></div>
    <p class="meta">With a login they're in as soon as they sign in, and an email tells them. With only an email, they get a link for them alone; whoever signs in with GitHub through it joins.</p>
    ${emailInvitesHtml(o.emailInvites)}` : ""}
    ${owner ? `<h2>Invite links</h2>
    <p class="meta">Anyone who opens a link and signs in with GitHub joins ${esc(o.name)}. Links last 14 days; withdraw one to stop it.</p>
    ${o.invites.map((i) => `<div class="qrow"><span class="grow mono">…${esc(i.code.slice(-6))}</span><span class="role">${esc(i.role)}</span><span class="meta">${i.uses} joined · until ${new Date(i.expires_at).toLocaleDateString()}</span><button class="ghost mini" data-copy="${esc(`${location.origin}/?invite=${i.code}`)}">Copy link</button><button class="ghost mini" data-invite-revoke="${esc(i.code)}">Withdraw</button></div>`).join("")}
    <div class="row"><button class="ghost" id="oi-member">New member link</button><button class="ghost" id="oi-owner">New owner link</button></div>` : ""}
    <h2>Projects</h2>
    ${o.projects.length ? `<p>${o.projects.map((p) => projectLink(p.name)).join(" · ")}</p>` : `<p class="meta">None yet. Create one here, or move one you own in from its Settings.</p>`}
    ${owner ? `<div class="row"><button class="ghost" id="org-new">New project in ${esc(o.name)}</button></div>` : ""}
    ${plan ? `<h2>Plan</h2>${plan}` : ""}
    <h2>Leave or delete</h2>
    <div class="row"><button class="ghost" id="org-leave">Leave ${esc(o.name)}</button>${owner ? `<button class="ghost" id="org-delete" ${o.projects.length ? "disabled title=\"Move or delete its projects first\"" : ""}>Delete ${esc(o.name)}</button>` : ""}</div>`);
  wireBilling($("#detail-body"));
  wireCopy($("#detail-body"));
  const again = () => showOrg(slug);
  for (const b of document.querySelectorAll("[data-org-role]")) b.onclick = async () => { try { await site("POST", `/orgs/${slug}/members`, { login: b.dataset.orgRole, role: b.dataset.to }); } catch { return; } again(); };
  for (const b of document.querySelectorAll("[data-org-remove]")) b.onclick = async () => { try { await site("DELETE", `/orgs/${slug}/members/${b.dataset.orgRemove}`, {}); } catch { return; } toast(`Removed ${b.dataset.orgRemove}`); again(); };
  for (const b of document.querySelectorAll("[data-invite-revoke]")) b.onclick = async () => { try { await site("DELETE", `/orgs/${slug}/invites/${b.dataset.inviteRevoke}`, {}); } catch { return; } toast("Link withdrawn"); again(); };
  for (const b of document.querySelectorAll("[data-email-revoke]")) b.onclick = async () => { try { await site("DELETE", `/orgs/${slug}/invites/${b.dataset.emailRevoke}`, {}); } catch { return; } toast("Invite withdrawn"); again(); };
  if ($("#om-add")) $("#om-add").onclick = async () => {
    const { login, email } = personFields("#om-login", "#om-email");
    const role = $("#om-owner").checked ? "owner" : "member";
    if (!login && !email) return;
    let r;
    if (login) {
      try { r = await site("POST", `/orgs/${slug}/members`, { login, role, email: email || undefined }); } catch { return; }
      track("invite_send", { to: "org", by: "login", emailed: !!r.mail?.sent });
      toast(`Added ${login}: they're in once they sign in with GitHub.${mailNote(r.mail)}`);
    } else {
      try { r = await site("POST", `/orgs/${slug}/invites`, { email, role }); } catch { return; }
      track("invite_send", { to: "org", by: "email", emailed: !!r.mail?.sent });
      if (!r.mail.sent) await navigator.clipboard?.writeText(r.url).catch(() => {});
      toast(r.mail.sent ? `Invite emailed to ${email}` : `Invite made, but not emailed: ${r.mail.reason}. Link copied.`);
    }
    again();
  };
  const invite = (role) => async () => {
    let i;
    try { i = await site("POST", `/orgs/${slug}/invites`, { role }); } catch { return; }
    track("invite_send", { to: "org", by: "link", emailed: false });
    await navigator.clipboard?.writeText(i.url).catch(() => {});
    toast("Invite link copied");
    again();
  };
  if ($("#oi-member")) { $("#oi-member").onclick = invite("member"); $("#oi-owner").onclick = invite("owner"); }
  if ($("#org-new")) $("#org-new").onclick = () => showNewProject(null, slug);
  $("#org-leave").onclick = async () => {
    try { await site("DELETE", `/orgs/${slug}/members/${me_}`, {}); } catch { return; }
    toast(`You left ${o.name}`);
    location.hash = "account";
  };
  if ($("#org-delete")) $("#org-delete").onclick = async () => {
    if (!(await ask({ title: `Delete ${o.name}?`, body: "It owns no projects, so only the organization and its invite links go.", ok: "Delete", danger: true }))) return;
    try { await site("DELETE", `/orgs/${slug}`, {}); } catch { return; }
    toast(`Deleted ${o.name}`);
    location.hash = "account";
  };
}

/** Someone opened an invite link: say what it's for, and let them join once signed in. */
export async function showInvite(code) {
  const i = await fetch(`/api/invites/${encodeURIComponent(code)}`).then((r) => r.json()).catch(() => ({ error: "couldn't read the invite" }));
  const drop = () => { const q = new URLSearchParams(location.search); q.delete("invite"); history.replaceState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}${location.hash}`); };
  if (i.error) { drop(); return openDetail(`<h3>Invite</h3><p>${esc(i.error)}</p>`); }
  const who = i.by ? `${esc(i.by)} ${i.forLogin ? "added" : "invited"} you` : "You're invited";
  // A "you were added" link, opened by the login it was made for: they're already in, so just open it.
  const me = S.user?.login?.toLowerCase();
  if (i.forLogin && me === i.forLogin) {
    await site("POST", `/invites/${encodeURIComponent(code)}/accept`, {}).catch(() => {});
    drop();
    if (i.project) location.href = `/?project=${encodeURIComponent(i.project)}`;
    else location.hash = `org/${i.org}`;
    return;
  }
  // Made for another login: the owner may have typed it wrong. Say so, and let them join as who they are.
  const typo = i.forLogin && S.user ? `<p class="meta">This was sent for the GitHub account <b>${esc(i.forLogin)}</b>, and you're signed in as <b>${esc(S.user.login)}</b>. Joining adds ${esc(S.user.login)}.</p>` : "";
  openDetail(`
    <h3>Join ${esc(i.name)}</h3>
    ${i.project
      ? `<p>${who} to the project <b>${esc(i.name)}</b> as ${i.role === "owner" ? "an owner" : "a member"}.</p>`
      : `<p>${who} to the organization <b>${esc(i.name)}</b> as ${i.role === "owner" ? "an owner" : "a member"}. You'll be a member of every project it owns${i.role === "owner" ? ", and an owner of each" : ""}.</p>`}
    ${typo}${i.email ? `<p class="meta">This invite is for one person: whoever joins with it uses it up.</p>` : ""}
    <div class="row">${S.user ? `<button id="inv-join">Join as ${esc(S.user.login)}</button>` : S.auth.github ? `<a class="button" href="${githubUrl()}">Sign in with GitHub to join</a>` : `<p class="meta">GitHub sign-in isn't set up on this server.</p>`}</div>`);
  if ($("#inv-join")) $("#inv-join").onclick = async () => {
    let r;
    try { r = await site("POST", `/invites/${encodeURIComponent(code)}/accept`, {}); } catch { return; }
    track("invite_accept", { to: r.project ? "project" : "org", joined: !!r.joined });
    drop();
    toast(r.joined ? `You're in ${r.name}` : `You were already in ${r.name}`);
    if (r.project) { location.href = `/?project=${encodeURIComponent(r.project)}`; return; }
    if (S.project) signIn(); // they may now be a member of the project on screen
    location.hash = `org/${r.org}`;
  };
}
