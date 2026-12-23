// Mergery dashboard. People don't watch agents here: the page is about the work,
// what needs a person, and what is stuck. Agents are found by search.

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
/** Durable Object location hints (src/residency.ts PLACEMENTS). */
const PLACEMENTS = { wnam: "Western North America", enam: "Eastern North America", sam: "South America", weur: "Western Europe", eeur: "Eastern Europe", apac: "Asia-Pacific", oc: "Oceania", afr: "Africa", me: "the Middle East" };
// Agent colours live in style.css (--agent-0 … --agent-7), one set per theme, so names stay readable in both.
const PALETTE = Array.from({ length: 8 }, (_, i) => `var(--agent-${i})`);

let project = new URLSearchParams(location.search).get("project");
let state = null; // the overview
let lastSeq = 0;
const names = {};
const recent = []; // every event since the page opened, for the "Everything" view

// An agent keeps its color wherever it appears, however many agents there are.
const color = (id) => {
  if (!id) return "#888";
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
};
const name = (id) => names[id] ?? (id ? String(id).replace(/-[0-9a-f]{4}$/, "") : "mergery");
const who = (id) => `<a class="who" data-agent="${esc(id)}">${esc(name(id))}</a>`;
const ago = (ts) => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};
/** A feed's time: the clock time today, with the day for anything older. */
const when = (ts) => {
  const d = new Date(ts);
  return Date.now() - ts < 20 * 3600_000 ? d.toLocaleTimeString() : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
};
const dur = (ms) => (ms < 1000 ? "now" : ago(Date.now() - ms));
const keyQuery = () => { const k = store.get(keyName()); return k ? `&key=${encodeURIComponent(k)}` : ""; };
const keyHeader = () => { const k = store.get(keyName()); return k ? { authorization: `Bearer ${k}` } : {}; };
const api = (p) => fetch(`/api/projects/${project}${p}`, { headers: keyHeader() }).then((r) => r.json());

// ── signing in as a human ────────────────────────────────────────────────
let me = null;
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
const keyName = () => `loom-key:${project}`;

// ── light / dark / follow the system ─────────────────────────────────────
const THEMES = { auto: ["◐", "Theme: follows your system"], light: ["☀", "Theme: light"], dark: ["☾", "Theme: dark"] };
function applyTheme(t) {
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  const [icon, label] = THEMES[t] ?? THEMES.auto;
  $("#theme").innerHTML = `${icon}<span class="menu-only"> ${label}</span>`;
  $("#theme").title = `${label} (click to change)`;
  $("#theme").setAttribute("aria-label", label);
}
applyTheme(store.get("loom-theme"));
$("#theme").onclick = () => {
  const order = ["auto", "light", "dark"];
  const next = order[(order.indexOf(store.get("loom-theme") ?? "auto") + 1) % order.length];
  store.set("loom-theme", next === "auto" ? null : next);
  applyTheme(next);
};
/** A call to Mergery's site-wide API (accounts, orgs, invites), toasting what goes wrong. */
async function site(method, path, body) {
  const res = await fetch(`/api${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { toast(data.error ?? `HTTP ${res.status}`); throw new Error(data.error); }
  return data;
}

async function act(method, path, body) {
  const res = await fetch(`/api/projects/${project}${path}`, {
    method,
    headers: { ...(store.get(keyName()) ? { authorization: `Bearer ${store.get(keyName())}` } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { toast(data.error ?? `HTTP ${res.status}`); throw new Error(data.error); }
  return data;
}
// A toast is a manual popover, so it sits in the top layer above any open dialog;
// a plain fixed div lands under the dialog's backdrop and is never seen.
function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.setAttribute("role", "status");
  t.textContent = msg;
  document.body.appendChild(t);
  if (t.showPopover) {
    t.popover = "manual";
    try { t.showPopover(); } catch {}
  }
  // Long messages stay up long enough to read.
  setTimeout(() => t.remove(), Math.min(12000, Math.max(4000, String(msg).length * 60)));
}
// Our own confirm/prompt: a small dialog that names the action on its button.
// Resolves false/null on cancel; true (no input) or the trimmed text on OK.
// Opens above whatever dialog is already up, since every showModal stacks.
function ask({ title, body = "", ok = "OK", cancel = "Cancel", danger = false, input = null }) {
  const d = document.createElement("dialog");
  d.className = "ask";
  d.innerHTML = `<form method="dialog">
    <h3>${esc(title)}</h3>
    ${body ? `<p class="meta">${esc(body)}</p>` : ""}
    ${input ? `<label>${esc(input.label ?? "")}<textarea name="text" rows="${input.rows ?? 2}" placeholder="${esc(input.placeholder ?? "")}" ${input.required ? "required" : ""}></textarea></label>` : ""}
    <div class="ask-actions"><button value="cancel" class="ghost" formnovalidate>${esc(cancel)}</button><button value="ok" class="${danger ? "bad" : ""}">${esc(ok)}</button></div>
  </form>`;
  document.body.appendChild(d);
  const text = d.querySelector("textarea");
  if (text) text.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); d.querySelector("form").requestSubmit(d.querySelector('[value="ok"]')); } };
  return new Promise((resolve) => {
    d.onclose = () => {
      const yes = d.returnValue === "ok";
      d.remove();
      resolve(input ? (yes ? text.value.trim() : null) : yes);
    };
    d.showModal();
    (text ?? d.querySelector('[value="ok"]')).focus();
  });
}
// People sign in with GitHub (a session cookie). Keys are for agents; a key
// already stored in this browser still works, but the page no longer asks for one.
let user = null, auth = { github: false, dev: false }, notMember = false;
async function loadUser() {
  try { auth = await fetch("/auth/me", { cache: "no-store" }).then((r) => r.json()); user = auth.user; } catch { user = null; }
  // The site's owners get a link to /admin (signups and usage); the server refuses it to anyone else.
  $("#admin-open").hidden = !auth.siteOwner;
}
$("#admin-open").onclick = () => { location.href = "/admin"; };
async function signIn(key) {
  if (key) store.set(keyName(), key);
  notMember = false;
  me = null;
  if (store.get(keyName()) || user) {
    const res = await fetch(`/api/projects/${project}/me`, { headers: store.get(keyName()) ? { authorization: `Bearer ${store.get(keyName())}` } : {} });
    if (res.ok) me = (await res.json()).agent;
    else if (store.get(keyName())) store.set(keyName(), null);
    else notMember = res.status === 403;
  }
  renderMe();
  if (state) render();
  if (location.hash) { route(); routeAgent(); }
}
const isHuman = () => me?.role === "human";
/** The sample project: a recorded story, served read-only (src/sample.ts). */
const isSample = () => !!project && project === auth.sample;
/** The sample's featured change, from the landing page's link. */
const sampleChange = () => { const m = /[?&]project=([a-z0-9-]+)#change\/(\d+)/.exec(auth.featured ?? ""); return m && m[1] === auth.sample ? Number(m[2]) : null; };
/** Traces are for the project's people, unless an owner published a public project's traces for anyone. */
const canReadTraces = () => isHuman() || !!state?.project?.traces?.public;
const isOwner = () => !!me?.owner;
// Back to the same page after GitHub, including the change or task that was open.
const githubUrl = () => `/auth/github?return=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
function renderMe() {
  const face = user?.avatar ? `<img class="avatar" src="${esc(user.avatar)}" alt="">` : "";
  $("#me").innerHTML = me
    ? `${user ? `<a class="who-me" href="#account" title="Your account, plan and organizations">` : `<span class="who-me">`}${face}${esc(me.name)} <span class="role">${me.owner ? "owner" : me.role === "human" ? "member" : me.role}</span>${user ? "</a>" : "</span>"}<button id="signout" class="ghost">Sign out</button>`
    : user
      ? `<a class="who-me" href="#account" title="Your account, plan and organizations">${face}${esc(user.login)}${project ? ` <span class="role">${isSample() ? "sample" : "not a member"}</span>` : ""}</a><button id="signout" class="ghost">Sign out</button>`
      : `<button id="signin">Sign in</button>`;
  if ($("#signout")) $("#signout").onclick = async () => {
    // Sign out everywhere on this site: the GitHub session and any key pasted for any project.
    try { for (const k of Object.keys(localStorage)) if (k.startsWith("loom-key:")) localStorage.removeItem(k); } catch {}
    track("sign_out");
    await fetch("/auth/logout", { method: "POST", cache: "no-store" }).catch(() => {});
    location.reload();
  };
  else $("#signin").onclick = () => showSignIn();
  $("#controls").hidden = !isHuman();
  $("#work-open").hidden = !me;
  markSubnav();
}

/**
 * The project's sub-nav: Overview · Tasks · Code · Skills · Sessions · Memory · Insights · Settings, the same on the dashboard
 * and every page of the project, with the part you're in marked. Insights (the factory report and scorecards) reads
 * agents' session traces, so only the project's people see it.
 */
const SUBNAV = [
  ["tasks", /^#tasks?(\/|$)/], ["teams", /^#teams(\/|$)/], ["changes", /^#(changes|change)(\/|$)/], ["code", /^#code(\/|$)/], ["skills", /^#skills$/], ["sessions", /^#sessions$/], ["memory", /^#(memory|files)$/],
  ["insights", /^#(report|scorecards)(\/|$)/], ["settings", /^#settings(\/|$)/],
];
function markSubnav() {
  const nav = $("#subnav");
  if (!nav) return;
  if (!project) { nav.hidden = true; return; }
  nav.hidden = false;
  const h = location.hash;
  const on = !h || h === "#" ? "overview" : SUBNAV.find(([, re]) => re.test(h))?.[0] ?? "";
  for (const a of nav.querySelectorAll("a[data-sub]")) {
    if (a.dataset.sub === on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  nav.querySelector('[data-sub="insights"]').hidden = !isHuman();
  // On a phone the row scrolls sideways: keep the part you're in on screen.
  const cur = nav.querySelector("[aria-current]");
  if (cur && (cur.offsetLeft < nav.scrollLeft || cur.offsetLeft + cur.offsetWidth > nav.scrollLeft + nav.clientWidth)) nav.scrollLeft = cur.offsetLeft - 12;
}
window.addEventListener("hashchange", markSubnav);
// A sub-nav link to where you already are does what it would from elsewhere: back to the top of that part.
$("#subnav").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-sub]");
  if (!a) return;
  track("subnav", { to: a.dataset.sub });
  if (location.hash === a.getAttribute("href") || (a.dataset.sub === "overview" && !location.hash)) { e.preventDefault(); route(); if (!/^#(memory|files)$/.test(location.hash)) window.scrollTo(0, 0); }
});

const GITHUB_MARK = `<svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>`;

/**
 * The sign-in card: logo, one heading, the GitHub button and a line of fine
 * print. Signed in but not a member, it says who can add you instead.
 */
async function showSignIn(why = "") {
  const logo = document.querySelector("header .logo svg")?.outerHTML ?? "";
  const owners = user && notMember && !isSample() ? (await api("/members").catch(() => [])).filter((p) => p.owner).map((p) => p.login) : [];
  // Name the project only when it's one you'd sign in to. The showcase demos
  // are where new people land, so they get a welcome rather than "continue to todo-swarm".
  const demo = !project || (auth.showcase ?? []).includes(project);
  const where = demo
    ? `<p class="si-sub">New here? Signing in creates your free account.</p>`
    : `<p class="si-sub">to continue to <b>${esc(project)}</b></p>`;
  let body;
  if (user && isSample()) {
    body = `<h2 id="si-title">This is a sample project</h2>
      <p class="si-note">It's a replay of agents' work, so nobody can answer, review or change anything here. Bring your own repository and do it for real.</p>
      <form id="si-import" class="row"><input id="si-url" class="grow" placeholder="https://github.com/owner/repo" aria-label="Git URL"><button>Bring it to Mergery</button></form>`;
  } else if (user && notMember) {
    body = `<h2 id="si-title">You're not a member yet</h2>${where}
      <p class="si-note">You're signed in as <b>${esc(user.login)}</b>. ${owners.length ? `Ask ${owners.map(esc).join(" or ")} to add you in Settings.` : "Ask one of the project's owners to add you in Settings."}</p>`;
  } else {
    const gh = auth.github
      ? `<a class="si-github" href="${githubUrl()}">${GITHUB_MARK}<span>Continue with GitHub</span></a>`
      : `<p class="si-note">GitHub sign-in isn't set up on this server yet. <a href="/auth/setup">Set it up</a> (one click, needs the admin token once).</p>`;
    const dev = auth.dev ? `<div class="si-or"><span>or, for local development</span></div><div class="si-dev"><input id="si-dev" placeholder="Any GitHub login" aria-label="GitHub login"><button id="si-dev-go">Sign in locally</button></div>` : "";
    body = `<h2 id="si-title">Sign in to Mergery</h2>${where}
      ${why ? `<p class="si-why">${esc(why)}</p>` : ""}
      ${gh}${dev}
      <p class="si-fine">Your reviews, answers and decisions carry your GitHub name. By continuing you agree to the <a href="/terms" target="_blank">Terms</a> and <a href="/privacy" target="_blank">Privacy Policy</a>.</p>`;
  }
  $("#signin-body").innerHTML = `<div class="si-logo">${logo}</div>${body}`;
  if ($("#si-import")) $("#si-import").onsubmit = (e) => { e.preventDefault(); $("#signin-card").close(); startImport($("#si-url").value.trim()); };
  if ($("#si-dev-go")) $("#si-dev-go").onclick = () => { const l = $("#si-dev").value.trim(); if (l) location.href = `/auth/dev?login=${encodeURIComponent(l)}&return=${encodeURIComponent(location.pathname + location.search)}`; };
  const d = $("#signin-card");
  if (!d.open) d.showModal();
  ($("#signin-body .si-github") ?? $("#si-dev"))?.focus({ focusVisible: false });
}

/**
 * A "Sign in to …" button: straight to GitHub when signed out. Signed in to
 * GitHub but not yet known on this page (the project check hadn't finished),
 * check again rather than asking to sign in. Only a non-member gets the
 * dialog, which says who can add them.
 */
async function signInNow() {
  if (!user) await loadUser();
  if (!user && auth.github) { signingIn(); location.href = githubUrl(); return; }
  if (user && !me) await signIn();
  if (me) return toast(`Signed in as ${me.name}`);
  showSignIn("Answering, reviewing and replying are signed with your name.");
}

/**
 * Bring a repository: the New project form with the import filled in. Signed
 * out, sign in first and come back to it (?import=<url> also works as a link).
 */
function startImport(url) {
  if (!url) return toast("Paste the URL you'd git clone");
  if (!user) {
    const back = new URLSearchParams(location.search);
    back.set("import", url);
    history.replaceState(null, "", `${location.pathname}?${back}${location.hash}`);
    return showSignIn("Sign in with GitHub to bring your repository. You'll own the project.");
  }
  showNewProject(null, "", url);
}

/**
 * One named step for visit counts (public/ga.js). Names are fixed, and params are only
 * booleans or short values from a fixed list: never a project, login, email, URL or anything typed.
 * Dropped when analytics is off; queued until the visitor's choice when it hasn't been made.
 */
function track(name, params = {}) { window.mergeryAnalytics?.event(name, params); }
const slugParam = (v) => String(v ?? "").replace(/[^a-z0-9_-]/gi, "").slice(0, 24);

function signingIn() {
  window.mergeryAnalytics?.event("sign_in_start");
  try { sessionStorage.setItem("mergery-signing-in", "1"); } catch {}
}

async function boot() {
  await loadUser();
  // The Inbox count, across every project you belong to; it opens straight away from an #inbox link.
  if (user) { refreshInbox(); setInterval(refreshInbox, 120_000); if (location.hash === "#inbox") showInbox(); }
  // Visitor counts (public/ga.js): the app reports one fixed path, never a project name or query.
  window.mergeryAnalytics?.start(auth.analytics, "/app");
  window.mergeryAnalytics?.event("app_open", { signed_in: !!user });
  // The sign-in funnel: started here, finished when the page comes back signed in.
  try { if (sessionStorage.getItem("mergery-signing-in")) { sessionStorage.removeItem("mergery-signing-in"); if (user) window.mergeryAnalytics?.event("login", { method: "GitHub" }); } } catch {}
  document.addEventListener("click", (e) => { if (e.target.closest?.('a[href^="/auth/github"]')) signingIn(); });
  const invite = new URLSearchParams(location.search).get("invite");
  if (invite) showInvite(invite);
  const importing = new URLSearchParams(location.search).get("import");
  if (importing) {
    const rest = new URLSearchParams(location.search);
    if (user) { rest.delete("import"); history.replaceState(null, "", `${location.pathname}${rest.size ? `?${rest}` : ""}${location.hash}`); }
    startImport(importing);
  }
  const projects = await fetch(`/api/projects${user ? "?mine=1" : ""}`).then((r) => r.json());
  const showcase = (auth.showcase ?? []).filter((n) => projects.some((p) => p.name === n && !p.private));
  // Signed in with one project of your own, open it; with several, land on the projects home (what needs you in
  // each); with none yet, the empty page says how to start one, rather than dropping you into a stranger's project
  // as "not a member". Signed out, the showcase.
  const mine = user ? projects.filter((p) => p.mine) : [];
  if (!project) project = user ? (mine.length === 1 ? mine[0].name : undefined) : showcase[0] ?? projects.at(-1)?.name;
  if (!location.hash) setTitle();
  // Signed out, the picker offers the showcase projects rather than everyone's.
  const listed = () => !user && showcase.length ? projects.filter((p) => showcase.includes(p.name) || p.name === project) : projects;
  // With several projects of your own, the picker leads back to the projects home.
  const fillPicker = () => {
    const here = listed().some((p) => p.name === project);
    const home = mine.length > 1 ? `<option value="" ${here ? "" : "selected"}>All your projects</option>` : "";
    $("#project").innerHTML = (home || (here ? "" : `<option value="" selected disabled>${listed().length ? "Open a project…" : "No projects"}</option>`)) + listed().map((p) => `<option value="${esc(p.name)}" ${p.name === project ? "selected" : ""}>${esc(p.name)}${p.private ? " (private)" : ""}</option>`).join("");
  };
  fillPicker();
  $("#project").onchange = (e) => { if (e.target.value) location.search = `?project=${e.target.value}`; else location.href = "/"; };
  if (!project && mine.length > 1) {
    renderProjectsHome();
    renderMe();
    if (location.hash) route();
    return;
  }
  if (!project) {
    noProjectChrome();
    $("main").innerHTML = `<div class="empty"><p>You don't have a project yet. Bring a repository you already have, and connect your agents to it in one line.</p>
      <form id="empty-import" class="row"><input id="empty-url" class="grow" placeholder="https://github.com/owner/repo"><button>Bring it to Mergery</button></form>
      <p class="meta">Or <a href="#" id="np-empty">start an empty project</a>.</p></div>`;
    $("#more").hidden = true;
    $("#np-empty").onclick = (e) => { e.preventDefault(); showNewProject(); };
    $("#empty-import").onsubmit = (e) => { e.preventDefault(); startImport($("#empty-url").value.trim()); };
    renderMe();
    if (location.hash) route();
    return;
  }
  // A private project answers 404 to anyone who can't read it.
  const probe = await fetch(`/api/projects/${project}/delegate`, { headers: keyHeader() });
  if (probe.status === 404) {
    renderProjectMissing(user ? mine : projects.filter((p) => showcase.includes(p.name)));
    renderMe();
    if (location.hash) route();
    return;
  }
  // A project you can open that the list didn't have (one your agent key reaches): add it to the picker now that
  // it's known to exist, so a typo never lands there.
  if (!projects.some((p) => p.name === project)) { projects.push({ name: project }); fillPicker(); }
  connect();
  signIn().then(() => { showNewJoinCode(); routeDialogs(); });
  renderTour(projects, showcase);
}

/** ?project=<name> that doesn't exist, or that you can't see: the projects you can open, and a way to make it. */
function renderProjectMissing(others) {
  $("#more").hidden = true;
  const slug = String(project).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  $("main").innerHTML = `<div class="empty missing">
    <p>There's no project called <b>${esc(project)}</b> that you can see. It doesn't exist, or it's private${user ? " and you're not a member: ask one of its owners to add you" : ": sign in if you're a member"}.</p>
    <div class="row">${user ? "" : `<button id="private-signin">Sign in</button>`}${slug ? `<button class="${user ? "" : "ghost"}" id="missing-create">Create ${esc(slug)}</button>` : ""}</div>
    ${others.length ? `<p class="meta">${user ? "Your projects" : "Projects you can look at"}:</p><ul class="missing-list">${others.map((p) => `<li>${projectLink(p.name)}${p.private ? ` <span class="meta">private</span>` : ""}</li>`).join("")}</ul>` : ""}
  </div>`;
  if ($("#private-signin")) $("#private-signin").onclick = () => showSignIn("Private projects are visible only to their members.");
  if ($("#missing-create")) $("#missing-create").onclick = () => showNewProject({ fields: { "#np-name": slug }, checked: [] });
}

/** For a first-time, signed-out visitor: what Mergery is, and the projects worth opening. */
function renderTour(projects, showcase) {
  if (isSample()) return renderSampleNote();
  let dismissed = false;
  try { dismissed = localStorage.getItem("loom-tour") === "off"; } catch {}
  if (dismissed || user || store.get(keyName()) || !showcase.length) return;
  const desc = (n) => projects.find((p) => p.name === n)?.description ?? "";
  $("#tour").innerHTML = `
    <span class="tour-text"><b>Mergery is git for agents:</b> many coding agents share one repository, and you review what they decided, not every line. <a href="/welcome">How it works</a>. These projects were built by agents working at the same time:</span>
    ${showcase.map((n) => `<a href="?project=${encodeURIComponent(n)}" class="${n === project ? "on" : ""}" title="${esc(desc(n))}">${esc(n)}</a>`).join("")}
    <form id="tour-import" class="tour-import"><input id="tour-url" placeholder="Paste a git URL to bring your own repository" aria-label="Git URL"><button class="mini">Bring it to Mergery</button></form><button id="tour-close" class="ghost mini" title="Hide this">Hide</button>`;
  $("#tour").hidden = false;
  $("#tour-import").onsubmit = (e) => { e.preventDefault(); startImport($("#tour-url").value.trim()); };
  $("#tour-close").onclick = () => { try { localStorage.setItem("loom-tour", "off"); } catch {} $("#tour").hidden = true; };
}

/** On the sample, a line on every page (change pages too) saying what it is, with a way to start for real. */
function renderSampleNote() {
  const id = sampleChange();
  $("#tour").classList.add("sample");
  $("#tour").innerHTML = `
    <span class="tour-text"><b>Sample project.</b> Four agents and a person built a small rate limiter here. It's a replay, so nothing changes.${id ? ` <a href="#change/${id}/intent">See change #${id} reviewed by intent</a>: what was asked, what the person decided, and what the agent did and why.` : ""}</span>
    <form id="tour-import" class="tour-import"><input id="tour-url" placeholder="Paste a git URL to bring your own repository" aria-label="Git URL"><button class="mini">Bring it to Mergery</button></form>`;
  $("#tour").hidden = false;
  $("#tour-import").onsubmit = (e) => { e.preventDefault(); startImport($("#tour-url").value.trim()); };
}

function connect() {
  const key = store.get(keyName());
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/projects/${project}/ws${key ? `?key=${encodeURIComponent(key)}` : ""}`);
  ws.onopen = () => {
    $("#live").className = "live on";
    $("#live").textContent = isSample() ? "sample" : "live";
    if (isSample()) $("#live").title = "A recorded story, replayed: nothing here changes";
    ws.send("overview");
  };
  ws.onclose = () => { $("#live").className = "live off"; $("#live").textContent = "reconnecting"; setTimeout(connect, 1500); };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.kind === "overview") {
      const first = !state;
      state = msg.overview;
      Object.assign(names, state.names);
      if (first) { lastSeq = state.lastSeq; for (const e of [...state.notable].reverse()) recent.push(e); }
      render();
    } else if (msg.kind === "event") onEvent(msg.event);
  };
}

// The overview isn't asked for here: having asked once on connect, the page gets it pushed
// by the project, computed once a second for every open page however many events arrive.
function onEvent(e) {
  if (e.seq <= lastSeq) return;
  lastSeq = e.seq;
  if (e.type === "agent.joined" && e.actor) names[e.actor] = e.data?.name ?? names[e.actor];
  recent.push(e);
  if (recent.length > 2000) recent.splice(0, recent.length - 2000);
  if (showAll || isNotable(e)) addEvent(e, true);
  reviewEvent(e);
  deliverableEvent(e);
}

/**
 * Live panels redraw up to once a second while agents work. Redrawing with
 * innerHTML would throw away whatever a person is typing, and their focus,
 * so paint() skips a redraw that changes nothing and otherwise carries over
 * every field's text, the focused field with its cursor, and long questions
 * someone opened.
 */
const fieldKey = (x) => {
  const a = [...x.attributes].find((at) => at.name.startsWith("data-")) ?? (x.id && { name: "id", value: x.id }) ?? (x.name && { name: "name", value: x.name });
  return a ? [a.name, a.value] : null;
};
function paint(el, html) {
  if (el._painted === html) return;
  el._painted = html;
  const fields = [];
  for (const x of el.querySelectorAll("input, textarea, select")) {
    const k = fieldKey(x);
    if (!k || x.type === "checkbox" || x.type === "radio" || x.type === "file") continue;
    const focused = document.activeElement === x;
    if (!focused && x.value === x.defaultValue) continue;
    let sel = null;
    try { sel = [x.selectionStart, x.selectionEnd, x.selectionDirection]; } catch {}
    fields.push({ k, value: x.value, focused, sel, scroll: x.scrollTop });
  }
  const opened = new Set([...el.querySelectorAll(".q.open")].map((q) => q.textContent));
  const top = el.scrollTop;
  el.innerHTML = html;
  if (top) el.scrollTop = top; // panels with their own scrollbar keep their place on live redraws
  if (!fields.length && !opened.size) return;
  // A question that gained an asker gets a longer thread list ("12,13" → "12,13,14"): still the same box.
  const find = ([attr, value]) => {
    const all = [...el.querySelectorAll(`[${attr}]`)];
    return all.find((x) => x.getAttribute(attr) === value)
      ?? (value.includes(",") || /^\d+$/.test(value) ? all.find((x) => x.getAttribute(attr).split(",").some((v) => value.split(",").includes(v))) : null);
  };
  for (const f of fields) {
    const x = find(f.k);
    if (!x) continue;
    x.value = f.value;
    x.scrollTop = f.scroll;
    if (f.focused) {
      x.focus({ preventScroll: true });
      if (f.sel) try { x.setSelectionRange(...f.sel); } catch {}
    }
  }
  for (const q of el.querySelectorAll(".q")) if (opened.has(q.textContent)) q.classList.add("open");
}

// The project's grid changes slowly: redraw it every half minute, not on every event.
let gridAt = 0;
function render() {
  if (Date.now() - gridAt > 30_000) { gridAt = Date.now(); renderGrid($("#contrib")); }
  renderControls();
  renderHealth();
  renderAttention();
  renderStuck();
  renderDiscussions();
  renderFlow();
  renderContests();
  renderQueue();
  renderAreas();
  renderDecisions();
  renderNotes();
  renderAttachments();
  renderFeed();
  renderQuiet();
}

/** Panels with nothing to show aren't drawn; one line says what's quiet. The tabs say what they hold. */
function renderQuiet() {
  const quiet = [];
  for (const p of document.querySelectorAll("main .panel[data-quiet]")) {
    const body = p.querySelector(".panel-body");
    const empty = !!body && body.children.length === 1 && body.firstElementChild.classList.contains("empty");
    p.hidden = empty;
    if (empty) quiet.push(p.dataset.quiet);
  }
  $("#quiet").hidden = !quiet.length;
  $("#quiet").textContent = quiet.length ? `All quiet: ${quiet.join(", ")}.` : "";
  const n = (x) => (x ? String(x) : "");
  $("#tab-work").textContent = n(state.queue?.length);
  $("#tab-memory").textContent = n((state.decisions?.length ?? 0) + (state.notes?.length ?? 0));
  $("#tab-files").textContent = n(state.attachments?.length);
}

// The reference tabs under the dashboard; the one you last opened stays open.
function showTab(tab) {
  for (const b of document.querySelectorAll(".more-tabs [data-tab]")) b.classList.toggle("on", b.dataset.tab === tab);
  for (const d of document.querySelectorAll(".more-body")) d.hidden = d.dataset.tab !== tab;
  try { localStorage.setItem("loom-tab", tab); } catch {}
}
for (const b of document.querySelectorAll(".more-tabs [data-tab]")) b.onclick = () => {
  showTab(b.dataset.tab);
  if (/^#(memory|files)$/.test(location.hash)) { history.replaceState(null, "", `${location.pathname}${location.search}${b.dataset.tab === "work" ? "" : `#${b.dataset.tab}`}`); markSubnav(); }
};
try { const t = localStorage.getItem("loom-tab"); if (t && document.querySelector(`.more-body[data-tab="${t}"]`)) showTab(t); } catch {}
// On a phone, Contributions and Flow stay folded until asked for (the button shows only on narrow screens).
$("#charts-toggle").onclick = (e) => {
  const open = e.currentTarget.closest(".more-body").classList.toggle("charts-open");
  e.currentTarget.setAttribute("aria-expanded", String(open));
  e.currentTarget.textContent = `${open ? "Hide" : "Show"} contributions and flow`;
};

// ── health: is the work moving? ─────────────────────────────────────────
const STATES = [
  ["working", "working", "ok"], ["waiting", "waiting on a person", "warn"], ["conflict", "in conflict", "bad"],
  ["quiet", "quiet holding a task", "bad"], ["paused", "paused", "warn"], ["idle", "idle", ""], ["away", "away", ""], ["gone", "gone", ""],
];
const STATE_HELP = {
  working: "Holding a task and seen recently",
  waiting: "Blocked on a question to a person",
  conflict: "Its change hit a conflict it has to resolve",
  quiet: "Holding a task but not seen for 10 minutes; another agent can take it over now, and after 30 minutes Mergery frees the task for anyone",
  paused: "Paused by a person: it can still talk, but can't change code",
  idle: "Around, with no task",
  away: "Not seen recently, with no task",
  gone: "Not seen for a day: not counted in the total. Its key still works if it comes back",
};
/**
 * A new project's first five steps, ticking themselves off from what the project shows: an agent connected, a task
 * filed, a change landed, checks on, traces coming in. Owners see it until the first landing (or until they hide
 * it). Each step counts once in analytics when it's done, so the funnel can be measured.
 */
function renderFirstRun() {
  const el = $("#first-run");
  const h = state.health, p = state.project;
  const hidden = store.get(`mergery-first-run-hidden:${project}`) === "1";
  const landed = (h.tasks.merged ?? 0) > 0 || (h.changes.merged ?? 0) > 0;
  if (!isOwner() || isSample() || landed || hidden) { el.hidden = true; return; }
  // People and the deputy count as "human"; agents gone for a day don't count either.
  const agents = Object.entries(h.agents.byState).filter(([k]) => k !== "human" && k !== "gone").reduce((n, [, x]) => n + x, 0);
  const tasks = Object.values(h.tasks).reduce((n, x) => n + x, 0);
  const steps = [
    ["agent", "Connect an agent", "One line in Claude Code, Codex or OpenCode, or a join code for agents that run on their own.", agents > 0, `<button class="mini" data-fr="agent">Connect an agent</button>`],
    ["task", "File or import a task", "Say what you want done. Agents take tasks from the board; GitHub issues come in when you import.", tasks > 0, `<button class="mini ghost" data-fr="task">Open tasks</button>`],
    ["land", "See the first change land", "An agent submits a change, it's reviewed, and the merge queue puts it on main.", landed, ""],
    ["checks", "Turn checks on", "The merge queue runs your tests on main with each change, so nothing that breaks the build lands.", !!p.checks,
      p.suggestedCheck ? `<button class="mini ghost" data-fr="checks" title="${esc(p.suggestedCheck)}">Use <span class="mono">${esc(p.suggestedCheck)}</span></button>` : `<button class="mini ghost" data-fr="settings">Set a check</button>`],
    ["traces", "Turn on session traces", "Your agent's session is kept with the change it made, so reviewers can read why, not just what.", (state.firstRun?.traces ?? 0) > 0 || (state.firstRun?.traceKeys ?? 0) > 0 || !!p.traces?.askAll, `<button class="mini ghost" data-fr="traces">Turn on traces</button>`],
  ];
  const done = steps.filter((s) => s[3]).length;
  const seen = new Set((store.get(`mergery-first-run:${project}`) ?? "").split(",").filter(Boolean));
  for (const [k, , , ok] of steps) if (ok && !seen.has(k)) { seen.add(k); track("first_run_step", { step: k }); }
  store.set(`mergery-first-run:${project}`, [...seen].join(","));
  el.hidden = false;
  paint(el, `<div class="fr-head"><b>Get ${esc(project)} going</b><span class="meta">${done} of ${steps.length} done</span><span class="grow"></span><button class="ghost mini" data-fr="hide" title="Hide this list for this project">Hide</button></div>
    <ol class="fr-steps">${steps.map(([k, title, why, ok, action]) => `<li class="${ok ? "done" : ""}"><span class="fr-tick" aria-hidden="true">${ok ? "✓" : ""}</span><div class="grow"><b>${title}</b>${ok ? `<span class="sr-only"> (done)</span>` : ""}<div class="meta">${why}</div></div>${ok ? "" : action}</li>`).join("")}</ol>`);
  for (const b of el.querySelectorAll("[data-fr]")) b.onclick = async () => {
    const k = b.dataset.fr;
    track("first_run_click", { step: k });
    if (k === "hide") { store.set(`mergery-first-run-hidden:${project}`, "1"); el.hidden = true; }
    else if (k === "agent" || k === "traces") showSkill();
    else if (k === "task") goDialog("tasks");
    else if (k === "settings") goDialog("settings");
    else if (k === "checks") {
      try { const r = await act("POST", "/settings", { checks: { command: p.suggestedCheck } }); state.project.checks = r.checks; } catch { return; }
      toast("Checks on: the merge queue runs them before main moves");
      render();
    }
  };
}

function renderHealth() {
  renderFirstRun();
  const h = state.health;
  const t = h.tasks;
  const open = (t.open ?? 0), active = (t.claimed ?? 0) + (t.blocked ?? 0) + (t.conflict ?? 0), review = (t.in_review ?? 0) + (t.queued ?? 0), merged = t.merged ?? 0;
  const total = open + active + review + merged || 1;
  const STAGE_OF = { ok: "landed", info: "review", warn: "active", muted: "open" };
  const seg = (n, cls, label) => n ? `<span class="seg-${cls}" style="flex:${n}" title="${n} ${label}" data-tasks="${STAGE_OF[cls]}"></span>` : "";
  const inReview = (h.reviewTasks?.open ?? 0) + (h.reviewTasks?.assigned ?? 0) + (h.reviewTasks?.in_progress ?? 0);
  // Problems show as warnings beside the numbers, not as tiles of their own.
  const warnings = [
    state.project.archived ? `<span class="warning bad" title="Archived projects are kept and readable, but nothing changes until an owner unarchives it in Settings">archived: read-only</span>` : "",
    state.project.frozen ? `<span class="warning bad" title="Nothing lands on main until someone unfreezes it">main is frozen</span>` : "",
    // Members only, like No checks below: a visitor can't act on it.
    h.conflictRate > 0.2 && me ? `<span class="warning bad" title="Share of merge attempts in the last hour that hit a conflict. Look at Where the work is, under Work">${Math.round(h.conflictRate * 100)}% of merges conflicted this hour</span>` : "",
    // Only members can act on it; to a visitor it reads as a flaw rather than a setting.
    state.project.checks || !me ? "" : `<span class="warning" title="Set a check command and the merge queue runs it on main with each change before main moves, so a change that breaks the build goes back to its author instead of landing">No checks: main isn't tested before it moves${state.project.mainTests === 0 ? ", and has no tests" : ""}${state.project.suggestedCheck && isOwner() ? ` <button class="ghost mini" data-use-check title="${esc(state.project.suggestedCheck)}">Use <span class="mono">${esc(state.project.suggestedCheck)}</span></button>` : isOwner() ? " · set one in Settings" : ""}</span>`,
  ].filter(Boolean).join("");
  paint($("#health"), `
    <div class="tile" title="Agents in this project, one per name, by what they're doing now. Click a state to list those agents">
      <b>${h.agents.total}</b><span>agent${h.agents.total === 1 ? "" : "s"}${h.agents.records > h.agents.total ? ` <small class="meta" title="Some names joined more than once, with a new key or another connection. Each name counts once">· ${h.agents.records} connections</small>` : ""}</span>
      <div class="states">${STATES.filter(([k]) => h.agents.byState[k]).map(([k, label, cls]) => `<button class="state ${cls}" data-state="${k}" title="${STATE_HELP[k] ?? ""}">${h.agents.byState[k]} ${label}</button>`).join("") || `<span class="meta">none yet</span>`}</div>
    </div>
    <div class="tile" title="Tasks whose change has landed on main, out of all tasks. The bar shows the rest by stage. Click to list the tasks">
      <a class="tile-link" data-tasks="" href="#tasks"><b>${merged}<small>/${total === 1 && !merged ? 0 : total}</small></b><span>tasks landed</span></a>
      <div class="bar">${seg(merged, "ok", "landed")}${seg(review, "info", "in review or queued")}${seg(active, "warn", "in progress")}${seg(open, "muted", "open")}</div>
      <div class="meta"><a data-tasks="open" href="#tasks/open">${open} open</a> · <a data-tasks="active" href="#tasks/active">${active} in progress</a></div>
    </div>
    <div class="tile" title="Changes waiting for review (each is a task any agent can take), and approved changes waiting to land on main. ${h.mergedLastHour} landed in the last hour"><b>${inReview} <small>in review</small></b><span>${h.queue.depth ? `${h.queue.depth} approved, waiting to land` : "nothing waiting to land"}${h.reviewTasks?.open ? ` · ${h.reviewTasks.open} nobody has taken` : ""} · ${h.mergedLastHour} landed in the last hour</span></div>
    <div class="tile" title="The commit main points at now. The version goes up by one with each landing"><b class="mono">${(state.project.mainHead ?? "").slice(0, 7)}</b><span>main · v${state.project.mainVersion}</span></div>
    ${warnings ? `<div class="warnings">${warnings}</div>` : ""}`);
  const useCheck = $("#health [data-use-check]");
  if (useCheck) useCheck.onclick = async () => {
    try { const r = await act("POST", "/settings", { checks: { command: state.project.suggestedCheck } }); state.project.checks = r.checks; } catch { return; }
    toast("Checks on: the merge queue runs them before main moves");
    render();
  };
  for (const b of document.querySelectorAll("[data-state]")) b.onclick = () => showDirectory(b.dataset.state);
  for (const b of $("#health").querySelectorAll("[data-tasks]")) b.onclick = (e) => { e.preventDefault(); goDialog(`tasks${b.dataset.tasks ? `/${b.dataset.tasks}` : ""}`); };
}

// ── what needs a person ─────────────────────────────────────────────────
const signInToAct = (verb) => `<div class="row"><button class="ghost mini" data-signin>Sign in to ${verb}</button></div>`;
const escalation = (reason) => reason && state.delegate?.enabled ? `<div class="warn">${esc(state.delegate.name)} passed this to you: ${esc(reason)}</div>` : "";
/** Stuck work only a person can fix shows in Needs a person; the rest waits on agents or Mergery (the server's needsPerson). */
const forMe = (i) => i.kind !== "stuck" || (!!i.forYou && (!i.owners || isOwner()));
function renderAttention() {
  const items = state.attention.filter(forMe);
  $("#attention-count").textContent = items.length ? `${items.length} waiting` : "nothing waiting";
  $("#attention-panel").classList.toggle("hot", items.length > 0);
  const box = (inner, cls = "") => `<div class="card inbox ${cls}">${inner}</div>`;
  paint($("#attention"), items.map((it) => {
    if (it.kind === "question") {
      const many = it.threads.length > 1;
      const askers = it.askers.slice(0, 3).map(who).join(", ") + (it.askers.length > 3 ? ` and ${it.askers.length - 3} more` : "");
      const opts = it.options ? `<div class="opts">${Object.entries(it.options).map(([k, v]) => me ? `<button class="ghost mini" data-answer="${it.threads.join(",")}" data-opt="${esc(k)}" title="${esc(v)}">${esc(k)}</button>` : `<span class="pill" title="${esc(v)}">${esc(k)}</span>`).join("")}</div>` : "";
      return box(`<div class="kicker">Question${it.teamName ? ` · team ${esc(it.teamName)}` : ""} · asked by ${many ? `${it.threads.length} agents` : "1 agent"}${it.blocking ? ` · ${it.blocking} blocked` : ""} · ${ago(it.since)}</div>
        <div class="q">${esc(it.question)}</div><div class="meta">${askers}</div>${opts}${escalation(it.escalated)}
        ${it.default ? `<div class="default">${it.deadline > Date.now() ? `In ${ago(Date.now() - (it.deadline - Date.now()))}` : "Now"}, ${many && it.defaults < it.threads.length ? `${it.defaults} of them go ahead with their defaults` : many ? "they go ahead with their defaults" : "it goes ahead with its default"} unless someone answers: <b>${esc(it.default)}</b>${me ? ` <button class="ghost mini" data-go-ahead="${it.threads.join(",")}">Let ${many ? "them" : "it"} go ahead now</button>` : ""}</div>` : ""}
        ${me ? `<div class="row"><input data-answer-text="${it.threads.join(",")}" placeholder="Answer${many ? ` all ${it.threads.length}` : ""}…"><button data-answer-send="${it.threads.join(",")}">Send</button></div>` : signInToAct("answer")}`, "q");
    }
    if (it.kind === "dispute") {
      const sides = it.parties.map((p) => `<div class="side">${who(p)} ${it.positions[p] ? esc(it.positions[p]) : `<i class="meta">hasn't stated a position yet</i>`}${me && it.positions[p] ? ` <button class="mini" data-rule="${it.thread}" data-for="${esc(p)}">Rule for ${esc(name(p))}</button>` : ""}</div>`).join("");
      return box(`<div class="kicker">Dispute${it.change ? ` · change #${it.change}` : ""} · ${ago(it.since)}</div><div class="q">${esc(it.question)}</div>${sides}${escalation(it.escalated)}${me ? "" : signInToAct("rule on it")}`, "q");
    }
    if (it.kind === "contest") {
      const rows = it.changes.map((x) => `<div><a data-change="${x.change}">#${x.change} ${esc(x.title)}</a> · ${who(x.agent)}${x.reasons.length ? `<div class="meta">${x.reasons.slice(0, 3).map(esc).join(" · ")}</div>` : ""}</div>`).join("");
      return box(`<div class="kicker">Contest · pick the attempt that lands · ${it.in} of ${it.attempts} attempts in · ${ago(it.since)}</div>
        <div class="q"><a data-contest="${it.contest}">Task #${it.contest} ${esc(it.title)}</a></div>
        <div class="meta">Several agents attempted the same task and only one lands. Compare the attempts and pick one; the others close. Agents can also settle it by vote.</div>${rows}
        ${me ? `<div class="row"><button data-contest="${it.contest}">Compare and pick</button></div>` : signInToAct("pick")}`, "q");
    }
    if (it.kind === "brief") {
      return box(`<div class="kicker">Review · the brief says a person should look · ${ago(it.since)}</div><div><a data-change="${it.change}">#${it.change} ${esc(it.title)}</a> · ${who(it.agent)}</div><div class="meta">${it.reasons.slice(0, 3).map(esc).join(" · ")}</div>${escalation(it.escalated)}${me ? `<div class="row"><button data-change="${it.change}">Review</button></div>` : signInToAct("review")}`, "q");
    }
    if (it.kind === "review") {
      return box(`<div class="kicker">Review asked of ${it.reviewer === me?.id ? "you" : esc(name(it.reviewer))} · ${ago(it.since)}</div><div><a data-change="${it.change}">#${it.change} ${esc(it.title)}</a> · ${who(it.agent)}</div>${it.reason ? `<div class="meta">${esc(it.reason)}</div>` : ""}${me ? `<div class="row"><button data-change="${it.change}">Review</button></div>` : signInToAct("review")}`, "q");
    }
    if (it.kind === "deliverable") {
      return box(`<div class="kicker">Deliverable · revision ${it.revision} handed in by ${who(it.agent)} · ${ago(it.since)}</div><div><a data-task="${it.task}">#${it.task} ${esc(it.title)}</a>${it.deliverable && it.deliverable !== it.title ? ` <span class="meta">· ${esc(it.deliverable)}</span>` : ""}</div><div class="meta">Only a person can approve it, which marks the task done, or send it back with feedback.</div>${me ? `<div class="row"><button data-task="${it.task}">Review</button></div>` : signInToAct("review")}`, "q");
    }
    if (it.kind === "task") {
      const yours = it.person === me?.id;
      return box(`<div class="kicker">Task for ${yours ? "you" : esc(name(it.person))}${it.by ? ` · from ${esc(name(it.by))}` : ""} · ${ago(it.since)}</div><div><a data-task="${it.task}">#${it.task} ${esc(it.title)}</a></div>${yours ? `<div class="row"><button data-task="${it.task}">Open</button><button class="ghost" data-take-task="${it.task}">Take it</button></div>` : ""}`, "q");
    }
    if (it.kind === "stuck") {
      return box(`<div class="kicker">Stuck · ${esc(it.reason)} · ${ago(it.since)}</div><div>${it.change ? `<a data-change="${it.change}">${esc(it.detail)}</a>` : esc(it.detail ?? "")}${it.agent ? ` · ${who(it.agent)}` : ""}</div>${it.todo ? `<div class="meta"><b>What to do:</b> ${esc(it.todo)}</div>` : ""}${stuckActions(it)}`, "q");
    }
    return box(`<div class="kicker">Approval · touches protected paths · ${ago(it.since)}</div><div><a data-change="${it.change}">#${it.change} ${esc(it.title)}</a> · ${who(it.agent)}</div><div class="files mono">${it.files.map(esc).join("  ")}</div>${escalation(it.escalated)}${me ? `<div class="row"><button data-change="${it.change}">Review</button></div>` : signInToAct("approve")}`, "q");
  }).join("") || `<p class="empty">Nothing needs a person right now.</p>`);
  wire($("#attention"));
  wireStuckActions($("#attention"));
  // Long questions show two lines; a click shows the rest.
  for (const q of $("#attention").querySelectorAll(".q")) {
    const open = q.classList.contains("open"); q.classList.remove("open");
    if (q.scrollHeight > q.clientHeight + 2) { q.classList.add("more"); q.classList.toggle("open", open); q.title = "Show all of it"; q.onclick = (e) => { if (e.target.closest("a, button")) return; q.classList.toggle("open"); }; }
  }
  for (const b of $("#attention").querySelectorAll("[data-take-task]")) b.onclick = async () => {
    const r = await act("POST", `/tasks/${b.dataset.takeTask}/claim`);
    showWork(`<div class="card"><b>Task #${r.task.id} is yours.</b>${pushInfo(r)}</div>`);
  };
}

/**
 * Why a change sits in Needs a person and what to do about it, from the same
 * list the dashboard shows. The brief below it only scores the diff.
 */
function personAskHtml(c) {
  const asks = c.personAsk ?? [];
  if (!asks.length || ["merged", "closed", "abandoned"].includes(c.status)) return "";
  const handBack = asks.some((a) => a.kind === "review") && isHuman();
  return `<div class="rv-brief person rv-ask"><div class="rv-verdict"><span class="badge">Waiting on a person</span> ${asks.map((a) => esc(a.why)).join(" ")}</div>
    <p><b>What to do:</b> ${asks.map((a) => esc(a.todo)).join(" ")}</p>
    ${me ? `<div class="row">${asks.some((a) => a.kind === "contest") ? `<a class="button mini" href="#contest/${c.contest}">Compare attempts</a>` : `<button class="mini" data-jump-verdict>Go to Approve / Request changes</button>`}${handBack ? `<button class="ghost mini" data-hand-back title="Decline the request; Mergery asks an agent instead">Hand it back to the agents</button>` : ""}</div>` : signInToAct("review")}</div>`;
}

/** The buttons on a stuck item a person can act on: review it, fix Settings, or finish or withdraw a merge. */
function stuckActions(it) {
  if (it.action === "review" && me) return `<div class="row"><button class="ghost mini" data-change="${it.change}">Review it yourself</button></div>`;
  if (it.action === "settings" && isOwner()) return `<div class="row"><button class="ghost mini" data-open-settings="${esc(it.settings ?? "checks")}">Fix it in Settings</button></div>`;
  if (it.action === "merge" && isOwner()) return `<div class="row"><button class="ghost mini" data-reconcile="${it.change}" title="Look at main: if the change is already there, mark it merged; otherwise put it back in the queue">Check main and finish</button><button class="ghost mini" data-withdraw="${it.change}" title="Take it out of the queue; its task goes back to its agent or to open">Withdraw</button></div>`;
  return "";
}
function wireStuckActions(root) {
  for (const b of root.querySelectorAll("[data-open-settings]")) b.onclick = () => showSettings(b.dataset.openSettings || "checks");
  for (const b of root.querySelectorAll("[data-reconcile]")) b.onclick = async () => {
    let r; try { r = await act("POST", `/changes/${b.dataset.reconcile}/reconcile`, {}); } catch { return; }
    const o = r?.outcome;
    toast(o === "merged" ? "It was already on main; marked merged" : o ? `Not on main yet: ${o}` : "Checked");
  };
  for (const b of root.querySelectorAll("[data-withdraw]")) b.onclick = async () => {
    if (!confirm(`Withdraw change #${b.dataset.withdraw}?`)) return;
    try { await act("POST", `/changes/${b.dataset.withdraw}/withdraw`, { reason: "withdrawn by a project owner from Needs a person" }); } catch { return; }
    toast("Withdrawn");
  };
}

/** Stuck work that agents or Mergery will move without a person: each card says what happens next. */
function renderStuck() {
  const items = state.attention.filter((i) => !forMe(i));
  paint($("#stuck"), items.slice(0, 12).map((it) => `<div class="card stuck"><div class="kicker">${esc(it.reason)} · ${ago(it.since)}</div>
    <div>${it.change ? `<a data-change="${it.change}">${esc(it.detail)}</a>` : esc(it.detail ?? "")}${it.agent ? ` · ${who(it.agent)}` : ""}${it.agents ? ` · not acknowledged yet by ${it.agents.slice(0, 6).map(who).join(", ")}${it.agents.length > 6 ? ` and ${it.agents.length - 6} more` : ""}` : ""}</div>
    <div class="meta">${esc(it.next ?? (it.owners ? "A project owner has to fix this one." : "Agents or Mergery move it on their own."))}</div>${it.action === "review" && me ? `<div class="row"><button class="ghost mini" data-change="${it.change}">Review it yourself</button></div>` : ""}</div>`).join("")
    + (items.length > 12 ? `<p class="meta">and ${items.length - 12} more</p>` : "")
    || `<p class="empty">Nothing is waiting on agents.</p>`);
  wire($("#stuck"));
}

/**
 * Markdown for what agents and people write in discussions: fenced and inline
 * code, headings, bold, italics, links, lists, quotes and paragraphs. The text
 * is escaped first and only these tags are added back, so no HTML gets through.
 */
function md(text) {
  const blocks = [];
  let src = String(text ?? "").replace(/\r/g, "");
  // Fenced code first, so nothing inside it is touched.
  src = src.replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (_, code) => { blocks.push(`<pre class="md-code">${esc(code.replace(/\n$/, ""))}</pre>`); return `\u0000${blocks.length - 1}\u0000`; });
  const inline = (t) => {
    const codes = [];
    t = esc(t).replace(/`([^`\n]+)`/g, (_, c) => { codes.push(`<code>${c}</code>`); return `\u0001${codes.length - 1}\u0001`; });
    t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`)
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_, pre, url) => { const tail = /[.,;:!?]+$/.exec(url)?.[0] ?? ""; url = url.slice(0, url.length - tail.length); return `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>${tail}`; })
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/__([^_\n]+)__/g, "<b>$1</b>")
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>").replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, "$1<i>$2</i>")
      .replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
    return t.replace(/\u0001(\d+)\u0001/g, (_, i) => codes[i]);
  };
  const out = [];
  let list = null, para = [];
  const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; };
  const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map((x) => `<li>${inline(x)}</li>`).join("")}</${list.tag}>`); list = null; };
  for (const line of src.split("\n")) {
    const block = /^\u0000(\d+)\u0000$/.exec(line.trim());
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    const li = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);
    if (block) { flushPara(); flushList(); out.push(blocks[block[1]]); }
    else if (!line.trim()) { flushPara(); flushList(); }
    else if (h) { flushPara(); flushList(); out.push(`<p class="md-h"><b>${inline(h[2])}</b></p>`); }
    else if (li) {
      flushPara();
      const tag = li[1] ? "ul" : "ol";
      if (list && list.tag !== tag) flushList();
      (list ??= { tag, items: [] }).items.push(li[3]);
    }
    else if (quote) { flushPara(); flushList(); out.push(`<blockquote>${inline(quote[1])}</blockquote>`); }
    else { flushList(); para.push(line); }
  }
  flushPara(); flushList();
  return out.join("").replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[i]);
}

/**
 * An agent's change description as written, with lost line breaks put back:
 * "\n" sent as two characters becomes a real one, and a one-line description
 * with " - item - item - item" gets its list back. Older changes were stored
 * that way, so this runs on what's already saved, not only on new submits.
 */
function unflatten(text) {
  let s = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!s.includes("\n") && /\\n/.test(s)) s = s.replace(/\\r\\n|\\n/g, "\n");
  if (s.includes("\n") || (s.match(/\s-\s(?=\S)/g) ?? []).length < 3) return s;
  // One flat line with an inline list: put the list back, lift the label that
  // ends each run of text before a list ("What's in it", "Tests (…)") out as a
  // heading, and break long prose into paragraphs of three sentences.
  const sentences = (t) => t.split(/(?<=[.!?])\s+(?=[A-Z`"'(\[*])/);
  const lines = s.replace(/\s+-\s+(?=\S)/g, "\n- ").split("\n");
  const out = [];
  for (const [i, line] of lines.entries()) {
    const item = line.startsWith("- "), body = item ? line.slice(2) : line;
    const parts = sentences(body);
    const last = parts[parts.length - 1];
    const label = i < lines.length - 1 && parts.length > (item ? 1 : 0) && last.length <= 100 && !/[.!?:;,)]$/.test(last) || (i < lines.length - 1 && /^[A-Z][^.!?]{0,98}\)$/.test(last) && parts.length > 1) ? parts.pop() : null;
    if (item) out.push("- " + parts.join(" "));
    else for (let k = 0; k < parts.length; k += 3) out.push((k ? "\n" : "") + parts.slice(k, k + 3).join(" "));
    if (label) out.push("", `### ${label}`);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * The lead a reviewer reads first and the rest. The lead is the first
 * paragraph when it's short, else its first one to three sentences.
 */
function splitLead(s, max = 320) {
  if (s.length <= max + 180) return { lead: s, rest: "" };
  const paras = s.split(/\n\s*\n/);
  let i = 0;
  // A heading alone ("## Summary") belongs with the paragraph after it.
  while (i < paras.length - 1 && /^#{1,6}\s/.test(paras[i].trim()) && !paras[i].trim().includes("\n")) i++;
  const head = paras.slice(0, i).join("\n\n"), first = paras[i];
  // Up to the first list item or heading inside the paragraph: the prose part.
  const prose = first.split(/\n(?=\s*(?:[-*+]|\d+[.)])\s|#{1,6}\s)/)[0];
  const join = (lead, rest) => ({ lead: [head, lead].filter(Boolean).join("\n\n"), rest: rest.trim() });
  if (prose.length <= max + 120) return join(prose, s.slice(s.indexOf(prose) + prose.length));
  const ends = [...prose.matchAll(/[.!?](?=\s+[A-Z`"'(\[*])/g)].map((m) => m.index + 1);
  const fits = ends.slice(0, 3).filter((e) => e <= max);
  const cut = fits.length ? fits[fits.length - 1] : ends[0] && ends[0] <= max * 2 ? ends[0] : 0;
  if (!cut) { // no sentence end in reach: break at a word and carry on in the rest
    const at = prose.lastIndexOf(" ", max);
    return join(prose.slice(0, at > 0 ? at : max) + "…", s.slice(s.indexOf(prose)));
  }
  return join(prose.slice(0, cut), s.slice(s.indexOf(prose) + cut));
}

/** A change's description: its lead, and the rest behind "Show full description". */
function descriptionHtml(text, { open = false, max = 320, cls = "", id = "" } = {}) {
  const s = unflatten(text);
  if (!s) return "";
  const { lead, rest } = splitLead(s, max);
  const full = lead.endsWith("…");
  const words = (full ? s : rest).split(/\s+/).filter(Boolean).length;
  return `<div class="rv-desc${cls ? ` ${cls}` : ""}"><div class="md rv-lead">${md(lead)}</div>${rest ? `<details class="rv-more"${id ? ` data-more="${esc(id)}"` : ""}${open ? " open" : ""}><summary><span class="when-closed">Show full ${cls ? "review" : "description"}</span><span class="when-open">Hide full ${cls ? "review" : "description"}</span> <span class="meta">${words} more words</span></summary><div class="md">${md(full ? s : rest)}</div></details>` : ""}</div>`;
}

/** Where a change's lines are, folder by folder: the shape of it at a glance. */
function changeShapeHtml(files) {
  if (files.length < 2) return "";
  const dirOf = (p) => { const parts = p.split("/"); return parts.length > 2 ? parts.slice(0, 2).join("/") + "/" : parts.length === 2 ? parts[0] + "/" : "(root)"; };
  const groups = new Map();
  for (const f of files) {
    const d = dirOf(f.path), g = groups.get(d) ?? { dir: d, n: 0, added: 0, removed: 0, first: f.path };
    g.n++; g.added += f.added; g.removed += f.removed; groups.set(d, g);
  }
  const all = [...groups.values()].sort((a, b) => (b.added + b.removed) - (a.added + a.removed));
  const shown = all.slice(0, 6), more = all.slice(6);
  const chip = (g) => `<a class="rv-dir" data-gotopath="${esc(g.first)}" title="${esc(`${g.dir}: ${g.n} ${g.n === 1 ? "file" : "files"}`)}"><span class="mono">${esc(g.dir)}</span> <span class="meta">${g.n}</span> <span class="add">+${g.added}</span>${g.removed ? ` <span class="del">−${g.removed}</span>` : ""}</a>`;
  return `<div class="rv-shape">${shown.map(chip).join("")}${more.length ? `<span class="meta">and ${plural(more.length, ["more folder", "more folders"])}</span>` : ""}</div>`;
}

function renderDiscussions() {
  const posts = (t) => t.posts.slice(-3).map((p) => `<div class="post md">${who(p.author)} ${md(p.body)}</div>`).join("");
  paint($("#discussions"), state.discussions.map((t) => `<div class="card inbox"><div class="kicker">${t.kind === "contract" ? "Contract" : t.title?.startsWith("Consult:") ? `Consult · ${esc(name(t.created_by))} asks ${esc(name(t.to_agent))}` : "Discussion"}${t.path ? ` · <span class="mono">${esc(t.path)}${t.line ? ":" + t.line : ""}</span>` : ""}${t.task_id ? ` · <a data-task="${t.task_id}">task #${t.task_id}</a>` : ""}</div>${t.kind === "contract" ? `<div class="mono"><b>${esc(t.title)}</b></div>` : ""}${posts(t)}
    ${me ? `<div class="row"><input data-reply="${t.id}" placeholder="Reply…"><button data-send="${t.id}">Send</button></div>` : signInToAct("reply")}</div>`).join("")
    || `<p class="empty">No open discussions.</p>`);
  wire($("#discussions"));
}

// Links to an agent, change, task or contest are written as <a data-…> in the templates. Each gets a real href, so
// it can be reached with Tab, is announced as a link, and opens in a new tab on middle-click or Ctrl/Cmd-click;
// a plain click still opens it in place (an agent's profile over the page you're on, without leaving it).
const LINKS = { agent: (v) => `#agent/${encodeURIComponent(v)}`, change: (v) => `#change/${v}`, task: (v) => `#task/${v}`, contest: (v) => `#contest/${v}` };
const newTabClick = (e) => e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey;
function linkify(root) {
  for (const [kind, href] of Object.entries(LINKS)) {
    for (const a of root.querySelectorAll(`a[data-${kind}]:not([href])`)) a.setAttribute("href", href(a.dataset[kind]));
  }
}
// Links drawn outside wire() get their href too.
new MutationObserver((records) => { for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) { if (n.matches("a")) linkify(n.parentNode ?? n); else linkify(n); } })
  .observe(document.body, { childList: true, subtree: true });
linkify(document.body);
// An agent's own link (#agent/<id>, from a new tab or a shared link) opens its profile.
function routeAgent() { const m = /^#agent\/(.+)$/.exec(location.hash); if (m) showAgent(decodeURIComponent(m[1])); }
window.addEventListener("hashchange", routeAgent);
$("#detail").addEventListener("close", () => { if (/^#agent\//.test(location.hash)) history.replaceState(null, "", `${location.pathname}${location.search}`); });

// One place to hook up links and buttons inside rendered HTML.
function wire(root) {
  linkify(root);
  for (const b of root.querySelectorAll("[data-signin]")) b.onclick = signInNow;
  for (const a of root.querySelectorAll("[data-agent]")) a.onclick = (e) => { if (newTabClick(e)) return; e.preventDefault(); showAgent(a.dataset.agent); };
  for (const a of root.querySelectorAll("[data-change]")) a.onclick = (e) => { if (newTabClick(e)) return; e.preventDefault(); showChange(Number(a.dataset.change)); };
  for (const a of root.querySelectorAll("[data-contest]")) a.onclick = (e) => { if (newTabClick(e)) return; e.preventDefault(); showContest(Number(a.dataset.contest)); };
  for (const a of root.querySelectorAll("[data-task]")) a.onclick = (e) => { if (newTabClick(e)) return; e.preventDefault(); showTask(Number(a.dataset.task)); };
  for (const b of root.querySelectorAll("[data-send]")) b.onclick = async () => {
    const input = root.querySelector(`[data-reply="${b.dataset.send}"]`);
    if (!input.value.trim()) return;
    await act("POST", `/threads/${b.dataset.send}/posts`, { body: input.value.trim() });
    track("thread_reply", { where: "dashboard" });
    input.value = "";
  };
  const answer = (ids, body, how) => act("POST", "/questions/answer", { threads: ids.split(",").map(Number), body }).then((r) => { track("question_answer", { how }); return r; });
  for (const b of root.querySelectorAll("[data-answer]")) b.onclick = () => answer(b.dataset.answer, `Go with “${b.dataset.opt}”.`, "option");
  for (const b of root.querySelectorAll("[data-go-ahead]")) b.onclick = () => act("POST", "/questions/answer", { threads: b.dataset.goAhead.split(",").map(Number), goAhead: true }).then(() => track("question_answer", { how: "go_ahead" }));
  for (const b of root.querySelectorAll("[data-answer-send]")) b.onclick = async () => {
    const input = root.querySelector(`[data-answer-text="${b.dataset.answerSend}"]`);
    if (input.value.trim()) await answer(b.dataset.answerSend, input.value.trim(), "written");
  };
  // Enter sends an answer or a reply, like the Send button beside it.
  for (const x of root.querySelectorAll("[data-answer-text], [data-reply]")) x.onkeydown = (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    root.querySelector(x.dataset.reply ? `[data-send="${x.dataset.reply}"]` : `[data-answer-send="${x.dataset.answerText}"]`)?.click();
  };
  for (const b of root.querySelectorAll("[data-rule]")) b.onclick = async () => {
    const note = await ask({ title: `Rule for ${name(b.dataset.for)}?`, body: "This settles the dispute. The agents will see your reason.", ok: "Rule", input: { label: "Reason (optional)", placeholder: "Why this side wins" } });
    if (note === null) return;
    await act("POST", `/disputes/${b.dataset.rule}/rule`, { for: b.dataset.for, note: note || undefined });
  };
}

// ── flow: merges and conflicts per minute ───────────────────────────────
function renderFlow() {
  const { merged, conflict } = state.health.series;
  const W = 300, H = 70, n = merged.length, bw = W / n;
  const max = Math.max(4, ...merged, ...conflict);
  const y = (v) => Math.max(v ? 2 : 0, (v / max) * (H - 4));
  const label = (i) => { const m = n - i; return m === 1 ? "this minute" : `${m} minutes ago`; };
  const bars = merged.map((v, i) => {
    const hm = y(v), hc = y(conflict[i]);
    return `<g><title>${label(i)}: ${v} merged, ${conflict[i]} conflicts</title>
      <rect x="${i * bw}" y="0" width="${bw}" height="${H}" fill="transparent"/>
      ${hm ? `<rect x="${i * bw + 1}" y="${H - hm}" width="${Math.max(1, bw / 2 - 1.5)}" height="${hm}" rx="1.5" class="m-ok"/>` : ""}
      ${hc ? `<rect x="${i * bw + bw / 2 + 0.5}" y="${H - hc}" width="${Math.max(1, bw / 2 - 1.5)}" height="${hc}" rx="1.5" class="m-bad"/>` : ""}</g>`;
  }).join("");
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  paint($("#flow"), `<div class="legend"><span><i class="m-ok"></i>merged ${sum(merged)}</span><span><i class="m-bad"></i>conflicts ${sum(conflict)}</span><span class="meta">peak ${Math.max(...merged)}/min</span></div>
    <svg viewBox="0 0 ${W} ${H + 1}" preserveAspectRatio="none" class="chart" role="img" aria-label="Merges and conflicts per minute over the last 30 minutes">${bars}<line x1="0" x2="${W}" y1="${H + 0.5}" y2="${H + 0.5}" class="axis"/></svg>
    <div class="axis-labels"><span>30m ago</span><span>now</span></div>`);
}

function renderQueue() {
  $("#queue-count").textContent = state.health.queue.depth ? `${state.health.queue.depth} waiting` : "empty";
  const row = (c, right) => `<div class="qrow"><a data-change="${c.id}">#${c.id}</a> <span class="grow ellipsis">${esc(c.title)}</span> ${who(c.agent)} <span class="meta">${right}</span></div>`;
  paint($("#queue"), `<div class="card">${state.queue.map((c) => row(c, c.status === "merging" ? "merging…" : `waiting ${dur(c.waitingMs)}`)).join("") || `<p class="empty">Nothing queued.</p>`}
    ${state.recentlyMerged.length ? `<div class="kicker" style="margin-top:8px">Recently landed</div>${state.recentlyMerged.map((c) => row(c, `v${c.version} · ${ago(c.at)}`)).join("")}` : ""}</div>`);
  wire($("#queue"));
}

function renderAreas() {
  const areas = state.areas;
  const max = Math.max(1, ...areas.map((a) => a.agents + a.inFlight));
  paint($("#areas"), areas.length ? `<table class="areas"><thead><tr><th>Folder</th><th title="agents with live intents or changes here">Agents</th><th title="changes in review, queued or in conflict">In flight</th><th title="merged in the last hour">Landed</th><th title="conflicts in the last hour">Conflicts</th></tr></thead><tbody>
    ${areas.map((a) => `<tr><td><a class="mono" href="#" data-find="${esc(a.path)}" title="Who is working here, the changes in flight and what landed">${esc(a.path)}</a><div class="heat"><span style="width:${((a.agents + a.inFlight) / max) * 100}%"></span></div></td><td>${a.agents || ""}</td><td>${a.inFlight || ""}</td><td>${a.mergedLastHour || ""}</td><td class="${a.conflictsLastHour ? "bad" : ""}">${a.conflictsLastHour || ""}</td></tr>`).join("")}
    </tbody></table>` : `<p class="empty">No work in progress.</p>`);
  for (const a of $("#areas").querySelectorAll("[data-find]")) a.onclick = (e) => { e.preventDefault(); showArea(a.dataset.find); };
}

// ── contests: several attempts at one task, weighted votes pick one ─────
function renderContests() {
  const list = state.contests ?? [];
  $("#contests-wrap").hidden = !list.length;
  paint($("#contests"), list.map((c) => `<div class="card contest">
    <div class="qrow"><b class="grow ellipsis">#${c.id} ${esc(c.title)}</b><span class="pill ${c.status === "open" ? "review" : "merged"}">${c.status === "open" ? plural(c.votes, ["vote", "votes"]) : "decided"}</span></div>
    ${c.attempts.map((a) => `<div class="qrow">${a.agent ? who(a.agent) : `<span class="meta">unclaimed</span>`} <span class="grow">${a.change ? `<a data-change="${a.change}">#${a.change}</a> <span class="meta">${esc(a.status)}</span>` : `<span class="meta">${a.agent ? "working…" : ""}</span>`}</span>
      ${a.change ? `<span class="votebar" title="${a.weight} of ${c.quorum} vote weight needed"><span style="width:${Math.min(100, (a.weight / c.quorum) * 100)}%"></span></span><span class="meta">${a.weight}</span>` : ""}${c.winner && a.change === c.winner ? ` <span class="pill merged">won</span>` : ""}</div>`).join("")}
    <div class="row"><button class="ghost mini" data-contest="${c.id}">Compare attempts</button></div></div>`).join(""));
  wire($("#contests"));
}

// Settings › Trust: which notes and decisions Trust no longer counts as current.
function trustFlaggedHtml(tr) {
  const f = tr.flagged ?? { counts: {}, items: [] };
  const counts = Object.entries(f.counts ?? {});
  const checked = tr.checkedAt ? `checked ${ago(tr.checkedAt)} ago` : "not checked yet";
  const head = counts.length
    ? `In Trust now: ${counts.map(([k, n]) => `${n} ${esc(k)}`).join(", ")} (${checked}). Agents still get these, after the current ones and marked.`
    : `Trust counts every copied note and decision as current (${checked}).`;
  return `<p class="meta">${head}${tr.statusError ? ` Couldn't read statuses back: ${esc(tr.statusError)}` : ""}</p>
    ${f.items?.length ? `<ul class="meta">${f.items.map((i) => `<li><span class="mono">${esc(i.local.replace(":", " "))}</span>: ${esc(i.text)}</li>`).join("")}</ul>` : ""}`;
}

// How a note or decision stands in Trust when it isn't current: "stale since #29", "duplicate of note 12".
const trustPill = (r) => r.trust ? ` <span class="pill conflict" title="Trust: ${esc(r.trust.text)}">${esc(r.trust.text)}</span>` : "";

// ── notes: what agents learned, for the agents after them ──────────────
function renderNotes() {
  const list = state.notes ?? [];
  $("#notes-count").textContent = list.length ? `${list.length} recent` : "";
  paint($("#notes"), list.map((n) => `<li class="card decision"><div class="kicker">${esc(n.kind)} #${n.id} · ${who(n.by)}${n.paths.length ? ` · <span class="mono">${n.paths.map(esc).join(", ")}</span>` : " · whole project"}${n.change ? ` · from <a data-change="${n.change}">#${n.change}</a>` : ""}${trustPill(n)}</div>
    <div>${esc(n.text)}</div>
    <div class="meta">${n.confirmed ? `confirmed by ${n.confirmed}` : "not confirmed yet"}${n.disputed ? ` · disputed by ${n.disputed}${n.disputes.length ? `: ${n.disputes.map((d) => `${esc(d.by)}: “${esc(d.comment)}”`).join("; ")}` : ""}` : ""}</div>
    ${isHuman() ? `<button class="ghost mini" data-note-retire="${n.id}">Retire</button>` : ""}</li>`).join("")
    || `<li class="empty">Agents leave notes (remember, or notes in a change's context) about what they learned. The next agent on those files gets them.</li>`);
  wire($("#notes"));
  for (const b of document.querySelectorAll("[data-note-retire]")) b.onclick = () => act("POST", `/notes/${b.dataset.noteRetire}/retire`, {});
}

// ── session traces: what the agents behind a change read, thought and did ─

const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n ?? 0));
const STEP_LABEL = { prompt: "Prompt", context: "Context", thought: "Thought", message: "Said", tool_call: "Called", tool_result: "Got back", error: "Error" };

async function traceFetch(path) {
  const r = await fetch(`/api/projects/${project}${path}`, { headers: keyHeader() });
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
    const r = await fetch(`/api/projects/${project}/traces/${b.dataset.raw}/raw`, { headers: keyHeader() });
    if (!r.ok) return;
    const url = URL.createObjectURL(new Blob([await r.text()], { type: "text/plain" }));
    window.open(url, "_blank", "noopener");
  }));
}

/** The traces on a change, each with its steps a click away. People only, unless an owner lets agents read them. */
async function showTraces(box, changeId) {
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
async function showSessions(more = false) {
  if (!project) return;
  const host = openPage("sessions");
  if (!host) return;
  if (!canReadTraces()) { host.innerHTML = `<p class="empty">Session traces are for this project's people${user ? "" : ": sign in to see them"}.</p>`; return; }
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
async function showSkills() {
  if (!project) return;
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
      const res = await fetch(`/api/projects/${project}/skills/show?ref=${encodeURIComponent(e.path)}`, { headers: keyHeader() }).catch(() => null);
      const data = res ? await res.json().catch(() => ({})) : {};
      if (!res?.ok) { box.innerHTML = `<p class="empty">${esc(data.error ?? (user ? "Couldn't load the text." : "Sign in to read the text."))}</p>`; return; }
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
const actId = (a) => (a.trace ? `act-${a.trace}-${a.seq}` : `act-s-${a.seq}`);
/** The agent's acts that touched a file, from the change's intent. */
const actsForFile = (path) => (review?.intent?.agent ?? []).filter((a) => a.files.some((f) => samePathUi(f, path)));
const askOf = (a) => review?.intent?.person.find((p) => p.kind === "ask" && p.trace === a.trace && p.seq === a.ask);
const pin = (x) => (x.trace ? `<span class="meta" title="Step ${x.seq} of session trace #${x.trace}">trace #${x.trace} · step ${x.seq}</span>`
  : x.stated ? `<span class="meta stated" title="The agent said this to Mergery; no session trace backs it">stated</span>` : "");

/** Above a file's diff: why it changed (the agent's reason and what it was asked), or that no trace says. */
function fileIntentHtml(path) {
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
  const threads = (review?.c?.threads ?? []).filter((t) => t.trace_id === a.trace && t.trace_seq === a.seq);
  const pend = (review?.pending ?? []).filter((p) => p.step?.trace === a.trace && p.step?.seq === a.seq);
  const add = canComment ? `<button class="ghost mini int-ask" data-step-comment="${a.trace}:${a.seq}" title="Question this decision. The author answers in a thread; marked as must-fix, it holds the merge like a line comment">Comment on this step</button>` : "";
  return threads.length || pend.length || add ? `<div class="int-thr">${threads.map((t) => threadHtml(t)).join("")}${pend.map(pendingHtml).join("")}${add}</div>` : "";
}
const stepLabel = (t) => `trace #${t.trace_id} · step ${t.trace_seq}`;

function intentHtml(it, shown = [], canComment = false) {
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
    : `<li class="int-book"><details${r.some((a) => a.trace && ((review?.c?.threads ?? []).some((t) => t.trace_id === a.trace && t.trace_seq === a.seq) || (review?.pending ?? []).some((p) => p.step?.trace === a.trace && p.step?.seq === a.seq))) ? " open" : ""}><summary><span class="k">Mergery</span> <span class="meta">${r.map((a) => esc(a.what.split(":")[0])).join(" · ")}</span></summary><ul class="int-list">${r.map((a) => act(a)).join("")}</ul></details></li>`).join("");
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
function attachmentsHtml(list, { where = true } = {}) {
  if (!list?.length) return "";
  const canRemove = (a) => me && (isHuman() || me.id === a.agent);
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
function wireAttachments(root, after) {
  for (const x of root.querySelectorAll("[data-unattach]")) x.onclick = async () => {
    if (!(await ask({ title: `Remove ${x.dataset.name}?`, body: "It's deleted for everyone. The history keeps a line saying it was posted and removed.", ok: "Remove", danger: true }))) return;
    try { await act("DELETE", `/attachments/${x.dataset.unattach}`); } catch { return; }
    after?.();
  };
}
function renderAttachments() {
  const list = state.attachments ?? [];
  $("#attachments-count").textContent = state.attachmentCount ? `${state.attachmentCount} posted` : "";
  paint($("#attachments"), attachmentsHtml(list) || `<p class="empty">Agents post screenshots, builds, logs and documents with the attach tool, on a change, a task or the project.</p>`);
  wire($("#attachments"));
  wireAttachments($("#attachments"));
}

// ── decisions ───────────────────────────────────────────────────────────
const KIND = { answer: "Answer", directive: "Directive", review: "Review", ruling: "Ruling", note: "Note", contest: "Contest" };
function renderDecisions() {
  const list = state.decisions ?? [];
  $("#decisions-count").textContent = list.length ? `${list.length} on record` : "";
  $("#decision-add").hidden = !isHuman();
  paint($("#decisions"), list.map((d) => `<li class="card decision"><div class="kicker">${KIND[d.kind] ?? d.kind} #${d.id} · ${esc(d.byName ?? d.by)}${d.paths.length ? ` · <span class="mono">${d.paths.map(esc).join(", ")}</span>` : " · whole project"}${trustPill(d)}</div>${d.question ? `<div class="meta">${esc(d.question)}</div>` : ""}<div>${esc(d.decision)}</div>${isHuman() ? `<button class="ghost mini" data-retire="${d.id}">Retire</button>` : ""}</li>`).join("")
    || `<li class="empty">Nothing decided yet. Answers, directives, objections and rulings land here, and agents get them when they work on the same files.</li>`);
  for (const b of document.querySelectorAll("[data-retire]")) b.onclick = () => act("POST", `/decisions/${b.dataset.retire}/retire`, {});
}
$("#decision-save").onclick = async () => {
  const decision = $("#decision-text").value.trim();
  if (!decision) return;
  await act("POST", "/decisions", { decision, paths: $("#decision-paths").value.split(",").map((p) => p.trim()).filter(Boolean) });
  track("decision_record");
  $("#decision-text").value = "";
  $("#decision-paths").value = "";
};

// ── activity: notable by default, everything on request ────────────────
const NOTABLE = new Set(["deliverable.submitted", "deliverable.approved", "deliverable.revision_requested", "change.conflict", "checks.failed", "dispute.opened", "dispute.ruled", "delegate.escalated", "delegate.decided", "directive", "main.frozen", "main.unfrozen",
  "agent.paused", "agent.resumed", "decision.recorded", "settings.key_saved", "settings.key_removed", "member.added", "member.removed", "standin.acted", "standin.created", "standin.revoked", "project.visibility", "question.asked", "question.answered", "consult.requested", "merge.retry", "merge.failed", "merge.stalled", "merge.reconciled", "change.withdrawn", "checks.misconfigured", "review.requeued", "paths.no_review", "task.reassigned", "task.released", "task.assigned", "task.deleted", "task.prioritized",
  "paths.protected", "proposal.made", "proposal.accepted", "proposal.rejected", "collision.forecast", "memory.recalled", "contract.published",
  "contest.ready", "contest.decided", "note.added", "team.created", "team.closed", "team.lead"]);
// Agent-to-agent chatter: notable in a small swarm, noise in a big one.
const CHATTER = new Set(["collision.forecast", "memory.recalled", "consult.requested", "task.assigned"]);
const isNotable = (e) => NOTABLE.has(e.type) && !(CHATTER.has(e.type) && (state.health?.agents.total ?? 0) > 20);
let showAll = false;
let feedFilter = "";
$("#feed-notable").onclick = () => { showAll = false; $("#feed-notable").className = "on"; $("#feed-all").className = ""; renderFeed(); };
$("#feed-all").onclick = () => { showAll = true; $("#feed-all").className = "on"; $("#feed-notable").className = ""; renderFeed(); };
$("#feed-filter").oninput = (e) => { feedFilter = e.target.value.trim().toLowerCase(); renderFeed(); };
let fedSeq = -1;
function renderFeed() {
  // Re-render only when the view changes; new events are added as they arrive.
  const key = `${showAll}|${feedFilter}`;
  if (renderFeed.key === key && fedSeq >= 0) return;
  renderFeed.key = key;
  $("#feed").innerHTML = "";
  const pool = showAll ? recent : recent.filter(isNotable);
  for (const e of pool.slice(-300)) addEvent(e, false);
  fedSeq = lastSeq;
}
function addEvent(e, isNew) {
  const described = describe(e);
  if (!described) return;
  const [cls, html] = described;
  if (feedFilter && !(`${html} #${e.change_id ?? ""} #${e.task_id ?? ""}`.toLowerCase().includes(feedFilter))) return;
  const li = document.createElement("li");
  li.className = `ev ${cls} ${isNew ? "new" : ""}`;
  li.innerHTML = `<time>${when(e.ts)}</time>${html}`;
  wire(li);
  $("#feed").prepend(li);
  if (isNew && isNotable(e)) $("#feed-live").textContent = [...li.childNodes].slice(1).map((n) => n.textContent).join("");
  while ($("#feed").children.length > 300) $("#feed").lastChild.remove();
}

// ── finding agents, tasks, changes and files ────────────────────────────
const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
/** A decision or an agent's note found by search, whole, with where it came from. Search finds ones the Memory tab's short lists leave out. */
function showFound(x, decision) {
  if (!x) return;
  const from = [x.task ? `<a data-task="${x.task}">task #${x.task}</a>` : "", x.change ? `<a data-change="${x.change}">change #${x.change}</a>` : ""].filter(Boolean).join(" · ");
  $("#detail-body").innerHTML = `<h3>${decision ? "Decision" : "Note"} #${x.id} <small>${decision ? KIND[x.kind] ?? esc(x.kind) : esc(x.kind)}</small></h3>
    <p class="meta">${decision ? "Decided" : "Written"} by ${esc(x.byName ?? x.by ?? "someone")}${x.createdAt ? ` · ${ago(x.createdAt)} ago` : ""}${from ? ` · from ${from}` : ""}</p>
    ${x.question ? `<p class="meta">${esc(x.question)}</p>` : ""}
    <div class="card">${esc(decision ? x.decision : x.text)}</div>
    <p class="meta">${x.paths?.length ? `Applies to <span class="mono">${x.paths.map(esc).join(", ")}</span>` : "Applies to the whole project"}. ${decision ? "Agents get it when they declare work on those files." : "The next agent on those files gets it."}</p>`;
  wire($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}
let searchTimer;
$("#search").oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 150); };
$("#search").onkeydown = (e) => { if (e.key === "Escape") { $("#search").value = ""; $("#search-results").hidden = true; } };
document.addEventListener("click", (e) => { if (!e.target.closest(".finder")) $("#search-results").hidden = true; });
async function runSearch() {
  const q = $("#search").value.trim();
  if (!q) { $("#search-results").hidden = true; return; }
  const r = await api(`/search?q=${encodeURIComponent(q)}&limit=8`);
  for (const a of r.agents) names[a.id] = a.name;
  const section = (title, rows) => rows ? `<div class="kicker">${title}</div>${rows}` : "";
  $("#search-results").innerHTML =
    section(`Agents${r.total > r.agents.length ? ` (${r.total}, showing ${r.agents.length})` : ""}`, r.agents.map((a) => `<a class="hit" data-agent="${esc(a.id)}"><span class="dot ${a.state}"></span><b>${esc(a.name)}</b> <span class="meta">${a.under ? `under ${esc(a.under.name)} · ` : ""}${a.state}${a.task ? ` · #${a.task.id} ${esc(a.task.title)}` : ""}</span></a>`).join(""))
    + section("Tasks", r.tasks.map((t) => `<a class="hit" data-task="${t.id}">#${t.id} ${esc(t.title)} <span class="meta">${t.status}${t.assigneeName ? ` · ${esc(t.assigneeName)}` : ""}</span></a>`).join(""))
    + section("Changes", r.changes.map((c) => `<a class="hit" data-change="${c.id}">#${c.id} ${esc(c.title)} <span class="meta">${c.status} · ${esc(c.agentName)}</span></a>`).join(""))
    + section("Decisions", (r.decisions ?? []).map((d) => `<a class="hit" data-found="d${d.id}">${esc(clip(d.decision, 90))} <span class="meta">${KIND[d.kind] ?? esc(d.kind)} #${d.id} · ${esc(d.byName ?? d.by ?? "")}</span></a>`).join(""))
    + section("Notes", (r.notes ?? []).map((n) => `<a class="hit" data-found="n${n.id}">${esc(clip(n.text, 90))} <span class="meta">${esc(n.kind)} #${n.id} · ${esc(n.byName ?? n.by ?? "")}</span></a>`).join(""))
    || `<p class="empty">Nothing matches “${esc(q)}”.</p>`;
  $("#search-results").hidden = false;
  wire($("#search-results"));
  for (const a of $("#search-results").querySelectorAll("[data-found]")) a.onclick = () => showFound(a.dataset.found[0] === "d" ? r.decisions.find((d) => `d${d.id}` === a.dataset.found) : r.notes.find((n) => `n${n.id}` === a.dataset.found), a.dataset.found[0] === "d");
  for (const a of $("#search-results").querySelectorAll("a")) a.addEventListener("click", () => ($("#search-results").hidden = true));
  searchFiles(q);
}

/** Files on main that match, from the same code search agents use; drawn after the rest so a cold code map never holds them up. */
async function searchFiles(q) {
  let r;
  try { r = await api(`/codemap/search?q=${encodeURIComponent(q)}&limit=5`); } catch { return; }
  if ($("#search").value.trim() !== q || !r?.results?.length) return;
  const box = $("#search-results");
  box.querySelector("p.empty")?.remove();
  box.querySelector(".search-files")?.remove();
  box.insertAdjacentHTML("beforeend", `<div class="search-files"><div class="kicker">Files</div>${r.results.map((f) => `<a class="hit" href="${codeHref({}, `file/${encPath(f.path)}`)}"><span class="mono">${esc(f.path)}</span> <span class="meta">${esc(f.why.filter((w) => w !== "path").slice(0, 2).join(", ") || `${f.lines} lines`)}</span></a>`).join("")}</div>`);
  box.hidden = false;
  for (const a of box.querySelectorAll("a[href]")) a.addEventListener("click", () => (box.hidden = true));
}

/** One folder from Where the work is: who is in it, the changes in flight, what landed or conflicted, and a link to its code. */
async function showArea(path) {
  const r = await api(`/area?path=${encodeURIComponent(path)}`);
  const root = path === "(root)";
  const folderHref = root ? "#code" : `#code/tree/${path.replace(/\/$/, "").split("/").map(encodeURIComponent).join("/")}`;
  const files = (fs) => `<div class="meta mono">${fs.slice(0, 4).map(esc).join("  ")}${fs.length > 4 ? ` and ${fs.length - 4} more` : ""}</div>`;
  const section = (title, rows, empty) => `<h2>${title}</h2>${rows.length ? rows.join("") : `<p class="meta">${empty}</p>`}`;
  $("#detail-body").innerHTML = `<h3 class="mono">${esc(path)}</h3>
    <div class="row"><a class="button mini" href="${folderHref}">Browse the code</a></div>
    ${section("Working here now", r.intents.map((i) => `<div class="card">${who(i.agent)} on <a data-task="${i.task}">task #${i.task}</a> ${esc(i.taskTitle ?? "")} · ${ago(i.since)} ago${files(i.paths)}</div>`), "Nobody has declared these files right now.")}
    ${section("Changes in flight", r.changes.map((c) => `<div class="card"><a data-change="${c.id}">#${c.id} ${esc(c.title)}</a> <span class="pill ${c.status}">${esc(c.status.replace(/_/g, " "))}</span> · ${who(c.agent)}${files(c.files)}</div>`), "No changes here are waiting on review or the merge queue.")}
    ${section("Conflicts in the last hour", r.conflicts.map((x) => `<div class="card">${x.change ? `<a data-change="${x.change}">#${x.change}</a>` : ""} ${ago(x.at)} ago${files(x.files)}</div>`), "None.")}
    ${section("Landed in the last hour", r.landed.map((x) => `<div class="card">${x.change ? `<a data-change="${x.change}">#${x.change} ${esc(x.title)}</a>` : ""} · ${ago(x.at)} ago${files(x.files)}</div>`), "Nothing landed here in the last hour.")}`;
  wire($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}

async function showDirectory(st) {
  const r = await api(`/search?state=${encodeURIComponent(st)}&limit=200`);
  for (const a of r.agents) names[a.id] = a.name;
  $("#detail-body").innerHTML = `<h3>${r.total} agent${r.total === 1 ? "" : "s"} ${esc((STATES.find(([k]) => k === st) ?? [, st])[1])}</h3>
    <table class="dir"><thead><tr><th>Agent</th><th>Task</th><th>Last seen</th></tr></thead><tbody>
    ${r.agents.map((a) => `<tr><td>${who(a.id)}${a.under ? ` <span class="meta">under ${esc(a.under.name)}</span>` : ""}${a.person ? ` <span class="meta">for ${esc(a.person)}</span>` : ""}${a.records > 1 ? ` <span class="meta" title="This name joined ${a.records} times, with different keys or connections. It counts once">· ${a.records} connections</span>` : ""}</td><td>${a.task ? `#${a.task.id} ${esc(a.task.title)}` : `<span class="meta">none</span>`}</td><td>${ago(a.lastSeen)} ago</td></tr>`).join("")}</tbody></table>
    ${r.total > r.agents.length ? `<p class="meta">Showing ${r.agents.length} of ${r.total}. Search to narrow it down.</p>` : ""}`;
  wire($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}

// ── per-agent limits: paths, changes a day, check minutes a day ──
function limitsText(l) {
  if (!l) return "no limits";
  const parts = [l.paths?.length ? `only ${l.paths.join(", ")}` : "", l.changesPerDay === 0 ? "any number of changes" : l.changesPerDay !== undefined ? `${l.changesPerDay} change${l.changesPerDay === 1 ? "" : "s"} a day` : "", l.checkMinutesPerDay === 0 ? "any check minutes" : l.checkMinutesPerDay !== undefined ? `${l.checkMinutesPerDay} check minute${l.checkMinutesPerDay === 1 ? "" : "s"} a day` : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : "no limits";
}
function limitsForm(p, l) {
  return `<div class="row"><input id="${p}-paths" class="mono grow" placeholder="Paths it may change, e.g. src/ui/, docs/** (blank: all)" value="${esc((l?.paths ?? []).join(", "))}">
    <label class="check">Changes a day <input id="${p}-changes" type="number" min="0" style="width:5em" value="${l?.changesPerDay ?? ""}" placeholder="any" title="0 is no limit, even where the project has a default"></label>
    <label class="check">Check minutes a day <input id="${p}-minutes" type="number" min="0" step="0.5" style="width:5em" value="${l?.checkMinutesPerDay ?? ""}" placeholder="any" title="0 is no limit, even where the project has a default"></label>
    <button class="ghost" id="${p}-save">Save</button></div>`;
}
function readLimitsForm(p) {
  const num = (id) => { const v = $(`#${p}-${id}`).value.trim(); return v === "" ? undefined : Number(v); };
  const l = { paths: $(`#${p}-paths`).value.split(",").map((x) => x.trim()).filter(Boolean), changesPerDay: num("changes"), checkMinutesPerDay: num("minutes") };
  return l.paths.length || l.changesPerDay !== undefined || l.checkMinutesPerDay !== undefined ? l : null;
}

async function showAgent(id) {
  const p = await api(`/agents/${encodeURIComponent(id)}`);
  if (p.error) return toast(p.error);
  const a = p.agent;
  names[a.id] = a.name;
  if (a.under) names[a.under.id] = a.under.name;
  const sc = isHuman() && a.role !== "human" ? await act("GET", `/scorecards?days=30&agent=${encodeURIComponent(a.id)}`).then((r) => r.agents[0] ?? null).catch(() => null) : null;
  const lim = a.role !== "human" && (isOwner() || me?.id === a.id) ? await api(`/agents/${encodeURIComponent(a.id)}/limits`).then((r) => (r.error ? null : r)).catch(() => null) : null;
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

// ── contribution grid, in the GitHub style ──────────────────────────────
// Seven rows of squares, oldest at the top left, shaded by how much happened.
// A project older than a week gets GitHub's year of days; a younger one gets
// squares a few minutes wide, so the grid has something to show on day one.
const KINDS = { all: "All", commits: "Commits", changes: "Changes", reviews: "Reviews" };
const PER = { commits: ["commit", "commits"], changes: ["change", "changes"], reviews: ["review", "reviews"] };
const plural = (n, [one, many]) => `${n} ${n === 1 ? one : many}`;
const unitName = (ms) => ms >= 86400_000 ? "day" : ms >= 3600_000 ? `${ms / 3600_000} hour${ms > 3600_000 ? "s" : ""}` : ms >= 60_000 ? `${ms / 60_000} minute${ms > 60_000 ? "s" : ""}` : `${ms / 1000} seconds`;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function gridHtml(act, kind) {
  const count = (c) => kind === "all" ? c.commits + c.changes + c.reviews : c[kind];
  const vals = act.cells.map(count);
  const max = Math.max(0, ...vals);
  const level = (v) => (v ? Math.max(1, Math.ceil((v / max) * 4)) : 0);
  const year = act.range === "year";
  const S = 11, G = 3, top = 16, left = year ? 28 : 4;
  const cols = Math.ceil(act.cells.length / 7);
  const w = left + cols * (S + G), h = top + 7 * (S + G);
  const when = (t) => year
    ? new Date(t).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
    : `${new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  let cells = "", labels = "";
  act.cells.forEach((c, i) => {
    const col = Math.floor(i / 7), row = i % 7;
    const t = act.start + i * act.bucketMs;
    if (t > act.now) return;
    const v = vals[i];
    const parts = Object.keys(PER).filter((k) => c[k] && (kind === "all" || kind === k)).map((k) => plural(c[k], PER[k]));
    const tip = `${parts.length ? parts.join(", ") : `No ${kind === "all" ? "contributions" : KINDS[kind].toLowerCase()}`} ${year ? "on" : "at"} ${when(t)}`;
    cells += `<rect x="${left + col * (S + G)}" y="${top + row * (S + G)}" width="${S}" height="${S}" rx="2" class="gc g${level(v)}"><title>${esc(tip)}</title></rect>`;
  });
  // Column labels: months for a year, clock times for a young project.
  let last = "";
  for (let col = 0; col < cols; col++) {
    const t = act.start + col * 7 * act.bucketMs;
    const label = year ? MONTHS[new Date(t).getMonth()] : new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (label !== last && (year || col % 6 === 0)) {
      if (year || col < cols - 3) labels += `<text x="${left + col * (S + G)}" y="10">${label}</text>`;
      last = label;
    }
  }
  if (year) for (const r of [1, 3, 5]) labels += `<text x="0" y="${top + r * (S + G) + 9}">${DAYS[r]}</text>`;
  const total = vals.reduce((a, b) => a + b, 0);
  const sums = Object.fromEntries(Object.keys(PER).map((k) => [k, act.cells.reduce((a, c) => a + c[k], 0)]));
  const all = sums.commits + sums.changes + sums.reviews || 1;
  const span = year ? "in the last year" : `in the last ${dur(act.now - act.start)}`;
  return `
    <div class="grid-head"><b>${total.toLocaleString()}</b> ${kind === "all" ? "contributions" : KINDS[kind].toLowerCase()} ${span}
      <span class="seg" role="tablist">${Object.entries(KINDS).map(([k, l]) => `<button data-kind="${k}" class="${k === kind ? "on" : ""}" role="tab">${l}</button>`).join("")}</span></div>
    <div class="grid-scroll"><svg class="contrib" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${total} contributions ${span}">${labels}${cells}</svg></div>
    <div class="grid-foot">
      <span class="meta">${Object.keys(PER).map((k) => `${KINDS[k]} ${Math.round((sums[k] / all) * 100)}%`).join(" · ")}${year ? "" : ` · each square is ${unitName(act.bucketMs)}`}</span>
      <span class="legend meta">Less ${[0, 1, 2, 3, 4].map((l) => `<i class="gc g${l}"></i>`).join("")} More</span>
    </div>`;
}

/** Render a contribution grid into el, for one agent or (no agent) the whole project. */
async function renderGrid(el, agent, kind = "all") {
  const act = await api(`/activity${agent ? `?agent=${encodeURIComponent(agent)}` : ""}`);
  if (act.error) return;
  el.innerHTML = gridHtml(act, el.dataset.kind ?? kind);
  wireGrid(el, act);
}
function wireGrid(el, data) {
  for (const b of el.querySelectorAll("[data-kind]")) b.onclick = () => { el.dataset.kind = b.dataset.kind; el.innerHTML = gridHtml(data, b.dataset.kind); wireGrid(el, data); };
  const sc = el.querySelector(".grid-scroll");
  sc.scrollLeft = sc.scrollWidth;
}

// ── history: what was committed and pushed, and how it reached main ─────
function historyHtml(h, isMain, landed = false) {
  if (h.error) return `<p class="meta">${esc(h.error)}</p>`;
  if (!h.commits.length) return `<p class="meta">${isMain ? "No commits yet." : "Nothing committed on top of main yet."}</p>`;
  const row = (c) => {
    const [subject, ...rest] = c.message.split("\n");
    const by = c.agent ? `<a class="who" data-agent="${esc(c.agent)}" style="color:${color(c.agent)}">${esc(c.author)}</a>` : esc(c.author);
    const kind = c.merge ? `<span class="pill merged">merge</span>` : c.change ? `<span class="pill merged">landed</span>` : "";
    return `<details class="commit"><summary><span class="mono sha">${c.oid.slice(0, 7)}</span> ${kind} <span class="grow ellipsis">${esc(subject)}</span>
        ${c.change ? `<a data-change="${c.change.id}">#${c.change.id}</a>` : ""} <span class="meta">${by} · ${ago(c.at)} ago · ${c.fileCount} file${c.fileCount === 1 ? "" : "s"}</span></summary>
      ${rest.join("\n").trim() ? `<pre class="msg">${esc(rest.join("\n").trim())}</pre>` : ""}
      <div class="files mono">${c.files.map((f) => `<span class="fs ${f.status}">${f.status === "added" ? "+" : f.status === "deleted" ? "−" : "~"} ${esc(f.path)}</span>`).join("")}${c.fileCount > c.files.length ? ` …` : ""}</div>
      ${c.parents.length > 1 ? `<div class="meta">parents ${c.parents.map((p) => p.slice(0, 7)).join(" + ")}: main as it was, and the change's own commits</div>` : ""}</details>`;
  };
  return `<p class="meta">${isMain
    ? "Main only moves through the merge queue. Each approved change lands as a merge commit (or a fast-forward), so the commits its author pushed stay in history underneath it."
    : landed ? "How this change landed: the merge queue's commit on main, and underneath it the commits its author pushed to their workspace."
    : "What was committed to this workspace on top of main: by API (write_files) or a plain git push. The merge queue lands these on main once the change is approved."}</p>
    <div class="commits">${h.commits.map(row).join("")}</div>`;
}

// ── code: browse, download and check out, for people ──────────────────
// Syntax coloring via highlight.js, vendored as a browser ESM bundle
// (public/vendor/highlight.js). It loads in the background from startup; the
// code, change and contest pages wait for it alongside their own fetches, so
// they draw colored the first time. Content ends up escaped either way.
let hljs = null;
const HL = import("./vendor/highlight.js").then((m) => (hljs = m.default)).catch(() => null);
const EXT_LANG = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript", json: "json", css: "css", scss: "scss",
  less: "less", html: "xml", htm: "xml", svg: "xml", xml: "xml", md: "markdown",
  py: "python", rb: "ruby", rs: "rust", go: "go", java: "java", kt: "kotlin",
  c: "c", h: "c", cpp: "cpp", hpp: "cpp", cc: "cpp", cs: "csharp", php: "php",
  swift: "swift", sh: "bash", bash: "bash", zsh: "bash", sql: "sql",
  yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", lua: "lua", pl: "perl",
  r: "r",
};
const MAX_CODE_LINES = 20000;
const fileLang = (p) => EXT_LANG[p.toLowerCase().split(".").pop()] ?? null;
/** Re-open spans that crossed a newline, so each row keeps its token spans. */
function hlRows(html) {
  const open = [];
  return html.split("\n").map((line) => {
    let out = open.map((c) => `<span class="${c}">`).join(""), rest = line;
    while (rest) {
      const at = rest.indexOf("<");
      if (at < 0) { out += rest; break; }
      out += rest.slice(0, at);
      const tag = rest.slice(at, rest.indexOf(">", at) + 1);
      if (tag.startsWith("</span>")) { open.pop(); out += "</span>"; }
      else {
        const cls = tag.match(/class="([^"]+)"/)?.[1];
        if (cls) { open.push(cls); out += `<span class="${cls}">`; }
      }
      rest = rest.slice(rest.indexOf(">", at) + 1);
    }
    return out + "</span>".repeat(open.length);
  });
}
/** Each line of text as colored HTML for path's language, or null when it can't be colored. */
function hlLines(text, path) {
  const lang = fileLang(path);
  if (!hljs || !lang || text.includes("\u0000") || text.split("\n").length > MAX_CODE_LINES) return null;
  try { return hlRows(hljs.highlight(text, { language: lang, ignoreIllegals: true }).value); } catch { return null; }
}
const codeLines = (text, path) => hlLines(text, path) ?? text.split("\n").map(esc);
/** Color a parsed diff in place: each hunk's old and new sides are colored as runs of code, so tokens that span lines (comments, strings) stay right. */
function colorPatch(files) {
  for (const f of files) for (const h of f.hunks) {
    const olds = h.lines.filter((l) => l.kind !== "add"), news = h.lines.filter((l) => l.kind !== "del");
    const o = hlLines(olds.map((l) => l.text).join("\n"), f.path), n = hlLines(news.map((l) => l.text).join("\n"), f.path);
    if (!o || !n) continue;
    olds.forEach((l, i) => { l.old_html = o[i]; });
    news.forEach((l, i) => { l.html = n[i]; });
    for (const l of h.lines) if (l.kind === "del") l.html = l.old_html;
  }
  return files;
}
const lineHtml = (l, side) => { const h = side === "old" ? l.old_html : l.html; return h === undefined ? esc(l.text) : `<span class="hl">${h}</span>`; };
const mark = (l) => `<span class="mk">${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}</span>`;
async function showClone(box, target) {
  if (!me) { box.innerHTML = `<p class="meta">Sign in, or use an agent key, to get clone and pull commands; they carry a read-only token for an hour.</p>`; return; }
  const r = await act("POST", "/checkout", target);
  if (!r || r.error) return;
  const block = (id, label, text, help = "") => `<div class="clone-cmd"><div class="row"><b class="grow">${label}</b><button class="ghost mini" data-copy-cmd="${id}">Copy</button></div><pre class="diff copy">${esc(text)}</pre>${help ? `<p class="meta">${help}</p>` : ""}</div>`;
  const cmds = { clone: r.clone + (r.compare ? `\n${r.compare}` : ""), pull: r.pull, key: r.pullWithKey, login: r.login, plain: r.plainClone };
  box.innerHTML = block("clone", "Clone", cmds.clone)
    + (r.pull ? block("pull", "Pull into a clone you have", r.pull, "Fetches the latest and merges it, with a fresh token, so it works after the one in your clone expires.") : "")
    + (r.pullWithKey ? block("key", "Pull with an agent key, any time", r.pullWithKey, `For scripts and headless agents with their own key (make one in <b>Connect an agent › With its own key</b>). Asks Mergery for a fresh pull command with the key in <span class="mono">$MERGERY_KEY</span> and runs it. Needs <span class="mono">jq</span>.`) : "")
    + (r.login ? `<details class="clone-login"><summary><b>Git login</b>: use plain git for everything, with an agent key</summary><p class="meta">Git can't use your browser sign-in, so this needs an agent key: an owner makes one in <b>Connect an agent › With its own key</b>. Agents connected through your account don't need it: <span class="mono">claim_task</span> gives them clone and push commands.</p>`
      + block("login", "Set up once, with the key in $MERGERY_KEY", r.login, `Run <span class="mono">export MERGERY_KEY=&lt;agent key&gt;</span> first. This saves the key in your git config and adds a credential helper for this host. Every git command (fetch, pull, push, branch) then gets a fresh token from Mergery with the key, so nothing expires. Main stays read-only; a task's workspace is writable by the agent holding it. For a second project's key, run <span class="mono">git config mergery.key &lt;key&gt;</span> inside that clone, or set <span class="mono">$MERGERY_KEY</span>. Revoking the key in Settings logs it out.`)
      + block("plain", "Then clone with nothing extra", r.plainClone)
      + `</details>` : "")
    + `<p class="meta">${esc(r.note)}</p>`;
  for (const b of box.querySelectorAll("[data-copy-cmd]")) b.onclick = () => navigator.clipboard?.writeText(cmds[b.dataset.copyCmd]).then(() => { toast("Copied"); track("copy_clone", { what: slugParam(b.dataset.copyCmd) }); });
}
// The code page: #code for main, #code/change/<id> or #code/workspace/<name>
// for someone's work, then /tree/<folder>, /file/<path> or /history. /file/<path>/L34 opens the file at line 34.
let code = null; // what the page shows: { key, target, q, files, tree, label }
let codeLoads = 0; // only the newest click on the code page draws
/** A spinner and what it's waiting on. */
const loadingHtml = (text) => `<p class="loading" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span>${text}</p>`;
const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");
const codeHref = (t, view = "") => `${t.change ? `#code/change/${t.change}` : t.workspace ? `#code/workspace/${encodeURIComponent(t.workspace)}` : "#code"}${view ? `/${view}` : ""}`;
function showCode(target = {}, view = "") {
  const h = codeHref(target, view);
  if (location.hash === h) route(); else location.hash = h.slice(1);
}

/** Flat paths as nested folders: { dirs: Map(name → node), files: [name], count }. */
function codeTree(paths) {
  const root = { dirs: new Map(), files: [], count: 0 };
  for (const p of paths) {
    const parts = p.split("/");
    let n = root;
    n.count++;
    for (const d of parts.slice(0, -1)) {
      if (!n.dirs.has(d)) n.dirs.set(d, { dirs: new Map(), files: [], count: 0 });
      n = n.dirs.get(d);
      n.count++;
    }
    n.files.push(parts.at(-1));
  }
  return root;
}
const codeNode = (root, dir) => (dir ? dir.split("/") : []).reduce((n, d) => n?.dirs.get(d), root);
const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });

/** The side tree: folders fold, and the ones on the way to what's open start open. */
function codeTreeHtml(n, prefix, at, openAll) {
  const dirs = [...n.dirs.keys()].sort(byName).map((d) => {
    const p = prefix + d;
    const open = openAll || at === p || at.startsWith(`${p}/`);
    return `<li><details${open ? " open" : ""}><summary title="${esc(p)}">${esc(d)}</summary><ol>${codeTreeHtml(n.dirs.get(d), `${p}/`, at, openAll)}</ol></details></li>`;
  }).join("");
  const files = n.files.sort(byName).map((f) => `<li><a href="${codeHref(code.target, `file/${encPath(prefix + f)}`)}" data-cpath="${esc(prefix + f)}"${prefix + f === at ? ` class="on"` : ""}>${esc(f)}</a></li>`).join("");
  return dirs + files;
}

function crumbs(path, isFile) {
  const parts = path ? path.split("/") : [];
  const links = parts.map((p, i) => i === parts.length - 1 && isFile ? `<b>${esc(p)}</b>` : `<a href="${codeHref(code.target, `tree/${encPath(parts.slice(0, i + 1).join("/"))}`)}">${esc(p)}</a>`);
  return `<nav class="crumbs mono"><a href="${codeHref(code.target)}">${esc(project)}</a>${links.map((l) => ` <span class="meta">/</span> ${l}`).join("")}</nav>`;
}

function srcHtml(text, path, blame = null) {
  if (text.includes("\u0000")) return `<p class="empty">A binary file. Download the zip to get it.</p>`;
  const lines = text.replace(/\n$/, "").split("\n");
  const shown = codeLines(lines.slice(0, MAX_CODE_LINES).join("\n"), path);
  const gutter = blame ? blameGutter(blame, path) : null;
  // Each line number links to the line. Out of the tab order, so a long file isn't thousands of stops.
  const href = codeHref(code.target, `file/${encPath(path)}`);
  return `<pre class="code-src${gutter ? " blamed" : ""}"><code>${shown.map((l, i) => `<span class="cl${gutter ? ` ${gutter.cls[i]}` : ""}" id="L${i + 1}">${gutter ? gutter.html[i] : ""}<a class="ln" data-ln="${i + 1}" href="${href}/L${i + 1}" tabindex="-1" title="Link to line ${i + 1}"></a>${gutter ? `<span class="cc">${l}</span>` : l}</span>`).join("")}</code></pre>${lines.length > MAX_CODE_LINES ? `<p class="meta">Showing the first ${MAX_CODE_LINES.toLocaleString()} of ${lines.length.toLocaleString()} lines. Download the zip for the rest.</p>` : ""}`;
}

/** A folder: its folders and files, then its README if it has one. */
async function codeFolder(dir) {
  const n = codeNode(code.tree, dir);
  if (!n) return `${crumbs(dir, false)}<p class="empty">No folder ${esc(dir)} here.</p>`;
  const pre = dir ? `${dir}/` : "";
  const rows = [...n.dirs.keys()].sort(byName).map((d) => `<tr><td><a class="dir" href="${codeHref(code.target, `tree/${encPath(pre + d)}`)}">${esc(d)}/</a></td><td class="meta">${plural(n.dirs.get(d).count, ["file", "files"])}</td></tr>`).join("")
    + n.files.slice().sort(byName).map((f) => `<tr><td><a href="${codeHref(code.target, `file/${encPath(pre + f)}`)}">${esc(f)}</a></td><td></td></tr>`).join("");
  const readme = n.files.find((f) => /^readme(\.(md|txt|markdown))?$/i.test(f));
  let rd = "";
  if (readme) {
    const f = await api(`/files?${code.q}&path=${encodeURIComponent(pre + readme)}`);
    if (!f.error) rd = `<div class="code-file"><div class="code-fhead"><a class="mono" href="${codeHref(code.target, `file/${encPath(pre + readme)}`)}">${esc(readme)}</a></div><pre class="code-readme">${esc(f.content)}</pre></div>`;
  }
  return `${crumbs(dir, false)}
    ${rows ? `<table class="code-list"><tbody>${rows}</tbody></table>` : `<p class="empty">${code.files.length ? "This folder is empty." : "No files yet. Agents add them with write_files or a git push."}</p>`}
    ${rd}`;
}

/**
 * The blame column: at the first line of each block, the change that last touched it (or the commit, for history from
 * before Mergery). Its link opens the change's Intent view at the step that edited this file.
 */
function blameGutter(b, path) {
  const html = [], cls = [];
  b.blocks.forEach((k, n) => {
    const c = b.commits[k.commit] ?? {};
    const ch = c.change;
    const label = ch ? `<a href="#change/${ch.id}${ch.traces ? "/intent" : ""}" data-why="${ch.id}" data-why-path="${esc(path)}" title="${esc(`#${ch.id} ${ch.title} · ${ch.agentName ?? ""}${ch.traces ? " · open the intent behind it" : " · no trace: open the change"}`)}">#${ch.id} ${esc(ch.title)}</a>`
      : `<span title="${esc(`${c.message ?? ""} · ${c.author ?? ""}`)}">${esc(c.message || k.commit.slice(0, 7))}</span>`;
    const by = ch ? ch.agentName ?? "" : c.author ?? "";
    for (let i = k.start; i <= k.end; i++) {
      cls[i - 1] = n % 2 ? "bk-odd" : "bk-even";
      html[i - 1] = `<span class="bl">${i === k.start ? `${label}<span class="bl-meta">${esc(by)}${c.at ? ` · ${ago(c.at)} ago` : ""}</span>` : ""}</span>`;
    }
  });
  return { html, cls };
}

async function codeFile(path) {
  // Blame reads main's history, so it's offered on main only, and stays on from file to file once turned on.
  const onMain = !code.target.change && !code.target.workspace;
  const blaming = onMain && store.get("loom-blame") === "1";
  const [f, , b] = await Promise.all([api(`/files?${code.q}&path=${encodeURIComponent(path)}`), HL, blaming ? api(`/blame?path=${encodeURIComponent(path)}`) : null]);
  if (f.error) return `${crumbs(path, true)}<p class="empty">${esc(f.error)}</p>`;
  const lines = f.content.replace(/\n$/, "").split("\n").length;
  code.content = f.content;
  const blame = b && !b.error ? b : null;
  return `${crumbs(path, true)}
    <div class="code-file">
      <div class="code-fhead"><span class="meta">${plural(lines, ["line", "lines"])} · ${(new Blob([f.content]).size / 1024).toFixed(1)} KB${b?.error ? ` · ${esc(b.error)}` : blame && !blame.complete ? " · blame reaches back only so far: the oldest lines may be older" : ""}</span><span class="grow"></span>${onMain ? `<button class="ghost mini${blaming ? " on" : ""}" id="code-blame" aria-pressed="${blaming}" title="Why is each line here? Shows the change that last touched it, and opens the intent behind it">${blaming ? "Hide why" : "Why is this here?"}</button>` : ""}<button class="ghost mini" id="code-copy" title="Copy the file's contents">Copy</button></div>
      ${srcHtml(f.content, path, blame)}
    </div>`;
}

/** Mark one line of the open file, as a line link asks; 0 clears it. */
function markLine(n, scroll) {
  for (const el of $("#code-main").querySelectorAll(".cl.hl")) el.classList.toggle("hl", false);
  const row = n ? document.getElementById(`L${n}`) : null;
  if (!row) return;
  row.classList.add("hl");
  if (scroll) row.scrollIntoView({ block: "center" });
}

/** Draw the code page for target ({} = main) and view (tree, file or history), and for a file, the line to mark. */
async function loadCode(target, view, path, line = 0) {
  const q = target.change ? `change=${target.change}` : target.workspace ? `workspace=${encodeURIComponent(target.workspace)}` : "";
  const key = q || "main";
  const page = $("#review");
  const load = ++codeLoads;
  if (code?.key !== key || !$("#code-main")) {
    // Listing the files fetches the repository, which can take a few seconds: say so instead of a blank page.
    page.innerHTML = `
      <div class="rv-top">
        <a class="button ghost mini" href="${target.change ? `#change/${target.change}` : "#"}">← ${target.change ? `Change #${target.change}` : "Dashboard"}</a>
        <h1>Code</h1>
      </div>
      ${loadingHtml(`Fetching ${target.change ? `change #${target.change}'s` : target.workspace ? `workspace ${esc(target.workspace)}'s` : "main's"} files…`)}`;
    window.scrollTo(0, 0);
    const [list, c] = await Promise.all([api(`/files?${q}`), target.change ? api(`/changes/${target.change}`) : null]);
    // A newer click (another target, or leaving the page) wins over this slow one.
    if (load !== codeLoads || !/^#code/.test(location.hash)) return;
    if (list.error) { page.innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Back</a><p class="empty">${esc(list.error)}</p></div>`; code = null; return; }
    const label = target.change
      ? `change #${target.change}${c && !c.error ? ` · ${esc(c.title)} · ${esc(c.agentName)}${c.status === "merged" ? " · landed" : "'s workspace"}` : ""}`
      : target.workspace ? `workspace ${esc(target.workspace)}` : `main${state?.project ? ` · v${state.project.mainVersion}` : ""}`;
    code = { key, target, q, files: list.files, tree: codeTree(list.files), label };
    const other = target.change || target.workspace;
    page.innerHTML = `
      <div class="rv-top">
        <a class="button ghost mini" href="${target.change ? `#change/${target.change}` : "#"}">← ${target.change ? `Change #${target.change}` : "Dashboard"}</a>
        <h1>Code <span class="meta">${label}</span></h1>
        <div class="row code-bar">
          <span class="seg code-tabs" role="tablist"><a role="tab" id="ct-files" href="${codeHref(target)}" title="Browse the files">Files</a><a role="tab" id="ct-history" href="${codeHref(target, "history")}" title="Every commit: merge commits for each landing, with the author's own commits under them">History</a>${other ? "" : `<a role="tab" id="ct-releases" href="#code/releases" title="Versions of main tagged with a name like v1.2.0, and their release notes">Releases</a>`}</span>
          <span class="grow"></span>
          ${other ? `<a class="button ghost mini" href="#code" title="The project's main branch">Main</a>` : ""}
          <a class="button ghost mini" href="/api/projects/${project}/archive?${q}${keyQuery()}" download title="A snapshot of these files, without history">Download zip</a>
          <button class="ghost mini" id="code-clone" title="A read-only git clone command with a token valid for an hour">Clone with git</button>
        </div>
        <div id="code-clone-box"></div>
      </div>
      <div class="code-grid">
        <aside class="panel code-side">
          <div class="panel-head"><h2>Files</h2><small>${list.files.length.toLocaleString()}</small></div>
          <div class="panel-tools"><input id="tree-filter" type="search" placeholder="Go to file…" autocomplete="off"></div>
          <ol id="code-tree" class="code-tree"></ol>
        </aside>
        <section class="panel code-main" id="code-main"></section>
      </div>`;
    $("#code-clone").onclick = () => showClone($("#code-clone-box"), target.change ? { change: target.change } : target.workspace ? { workspace: target.workspace } : {});
    $("#tree-filter").oninput = () => drawCodeTree();
    $("#tree-filter").onkeydown = (e) => {
      if (e.key === "Enter") { const a = $("#code-tree a"); if (a) location.hash = a.getAttribute("href").slice(1); }
      if (e.key === "Escape") { e.target.value = ""; drawCodeTree(); }
    };
    window.scrollTo(0, 0);
  }
  code.at = view === "history" || view === "releases" ? "" : path;
  $("#ct-files").className = view === "history" || view === "releases" ? "" : "on";
  $("#ct-history").className = view === "history" ? "on" : "";
  if ($("#ct-releases")) $("#ct-releases").className = view === "releases" ? "on" : "";
  $(".code-grid").classList.toggle("wide", view === "history" || view === "releases");
  $(".code-grid").classList.toggle("reading", view === "file");
  drawCodeTree();
  const main = $("#code-main");
  main.innerHTML = loadingHtml(view === "history" ? "Reading the history…" : view === "file" ? `Reading ${esc(path.split("/").at(-1))}…` : "Reading…");
  if (view === "releases") { if (load === codeLoads) await drawReleases(main); return; }
  const html = view === "history"
    ? historyHtml(await api(`/commits?${q}`), !target.change && !target.workspace, target.change && /landed/.test(code.label))
    : view === "file" ? await codeFile(path) : await codeFolder(path);
  if (load !== codeLoads || !main.isConnected) return;
  main.innerHTML = html;
  wire(main);
  if ($("#code-copy")) $("#code-copy").onclick = () => navigator.clipboard?.writeText(code.content).then(() => toast("Copied"));
  if ($("#code-blame")) $("#code-blame").onclick = () => { store.set("loom-blame", store.get("loom-blame") === "1" ? null : "1"); loadCode(target, view, path, line); };
  for (const a of main.querySelectorAll("[data-why]")) a.onclick = () => { blameFocus = { change: Number(a.dataset.why), path: a.dataset.whyPath }; };
  // A line number: mark the line, put its link in the address bar and on the clipboard, without reloading the file.
  main.onclick = (e) => {
    const a = e.target.closest?.("a.ln");
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    history.replaceState(null, "", a.getAttribute("href"));
    markLine(Number(a.dataset.ln));
    navigator.clipboard?.writeText(location.href).then(() => toast(`Copied a link to line ${a.dataset.ln}`)).catch(() => {});
  };
  if (view === "file" && line) markLine(line, true);
  else if (main.getBoundingClientRect().top < 0) main.scrollIntoView();
}

/**
 * Releases: the tags on main, newest first, with their notes. An owner tags the current version, with notes that can
 * start from a draft of the changes and decisions that landed since the last tag.
 */
async function drawReleases(main) {
  const r = await api("/tags");
  if (r.error) { main.innerHTML = `<p class="empty">${esc(r.error)}</p>`; return; }
  const latest = r.tags[0];
  const tagged = latest && latest.version === r.mainVersion;
  main.innerHTML = `
    ${isOwner() ? `<details class="tag-new"${r.tags.length ? "" : " open"}><summary>Tag main as it is now (v${r.mainVersion})</summary>
      ${r.mainVersion ? `${tagged ? `<p class="meta">This version is already tagged ${esc(latest.name)}. You can give it another name too.</p>` : ""}
      <div class="row"><input id="tag-name" placeholder="Name, e.g. v1.2.0" value="${esc(nextTagName(latest?.name))}" aria-label="Tag name" maxlength="64"><button class="ghost mini" id="tag-draft" title="Write notes from the changes and decisions that landed since the last tag">Draft notes from what landed</button></div>
      <textarea id="tag-notes" rows="8" placeholder="Release notes (markdown)" aria-label="Release notes"></textarea>
      <div class="row"><button id="tag-save">Tag v${r.mainVersion}</button><span class="meta">The tag goes to git as an annotated tag with these notes${r.mirror ? `, and to ${esc(r.mirror)}` : ""}.</span></div>`
      : `<p class="meta">Nothing has landed on main yet, so there's no version to tag.</p>`}</details>` : ""}
    ${r.tags.length ? r.tags.map((t) => `<article class="release">
      <div class="release-head"><h2 class="mono">${esc(t.name)}</h2><span class="meta">main v${t.version}${t.commit ? ` · <span class="mono" title="${esc(t.commit)}">${esc(t.commit.slice(0, 7))}</span>` : ""} · ${plural(t.changes, ["change", "changes"])} · tagged ${t.createdByName ? `by ${esc(t.createdByName)} ` : ""}${ago(t.createdAt)} ago</span><span class="grow"></span>${isOwner() ? `<button class="ghost mini bad-text" data-tag-delete="${esc(t.name)}">Delete</button>` : ""}</div>
      ${tagPlaces(t)}
      ${t.notes ? `<div class="md release-notes">${md(t.notes)}</div>` : `<p class="meta">No notes.</p>`}</article>`).join("")
    : `<p class="empty">No releases yet.${isOwner() ? "" : " The project's owners tag versions of main here."}</p>`}`;
  wire(main);
  if ($("#tag-draft")) $("#tag-draft").onclick = async () => {
    const d = await api("/tags/draft");
    if (d.error) return toast(d.error);
    if (!d.notes) return toast(d.since ? `Nothing landed since ${d.since.name}` : "Nothing has landed yet");
    const box = $("#tag-notes");
    if (box.value.trim() && !confirm("Replace the notes you've written with the draft?")) return;
    box.value = d.notes;
    track("tag_draft", {});
  };
  if ($("#tag-save")) $("#tag-save").onclick = async () => {
    const name = $("#tag-name").value.trim();
    if (!name) return $("#tag-name").focus();
    try { await act("POST", "/tags", { name, notes: $("#tag-notes").value, version: r.mainVersion }); } catch { return; }
    track("tag_created", {});
    toast(`Tagged v${r.mainVersion} as ${name}`);
    drawReleases(main);
  };
  for (const b of main.querySelectorAll("[data-tag-delete]")) b.onclick = async () => {
    if (!confirm(`Delete the tag ${b.dataset.tagDelete}? Its notes go with it.`)) return;
    try { await act("DELETE", `/tags/${encodeURIComponent(b.dataset.tagDelete)}`); } catch { return; }
    drawReleases(main);
  };
}
/** Where a tag is in git: Mergery's repository and the mirror, or why it isn't there yet (tried again after the next landing). */
function tagPlaces(t) {
  const place = (at, yes, no) => at.ok ? `<span>${yes}</span>` : at.error ? `<span class="bad-text">${no}: ${esc(at.error)}</span>` : `<span>${no} yet</span>`;
  const parts = [t.git ? place(t.git, "In git", "Not in git") : "", t.mirror ? place(t.mirror, `On ${esc(t.mirror.repo)}`, `Not on ${esc(t.mirror.repo)}`) : ""].filter(Boolean);
  return parts.length ? `<p class="meta tag-places">${parts.join(" · ")}</p>` : "";
}
/** A guess at the next tag's name: v1.1.1 after v1.1.0, blank if the last one doesn't end in a number. */
function nextTagName(last) {
  if (!last) return "v0.1.0";
  const m = /^(.*?)(\d+)$/.exec(last);
  return m ? `${m[1]}${Number(m[2]) + 1}` : "";
}

function drawCodeTree() {
  const el = $("#code-tree");
  if (!el) return;
  const f = $("#tree-filter").value.trim().toLowerCase();
  if (f) {
    const hits = code.files.filter((p) => p.toLowerCase().includes(f));
    el.innerHTML = hits.slice(0, 300).map((p) => `<li><a class="flat${p === code.at ? " on" : ""}" href="${codeHref(code.target, `file/${encPath(p)}`)}">${esc(p)}</a></li>`).join("")
      + (hits.length > 300 ? `<li class="meta">${hits.length - 300} more: keep typing</li>` : hits.length ? "" : `<li class="meta">No file matches “${esc(f)}”.</li>`);
    return;
  }
  el.innerHTML = codeTreeHtml(code.tree, "", code.at ?? "", code.files.length <= 40);
  // Scroll the tree, not the page, to the open file.
  const on = el.querySelector("a.on");
  if (on && (on.offsetTop < el.scrollTop || on.offsetTop > el.scrollTop + el.clientHeight)) el.scrollTop = on.offsetTop - el.clientHeight / 2;
}

// ── connect an agent: the Mergery skill, ready to copy ──────────────────────
/** Right after creating a project: the join code made with it, shown once. */
function showNewJoinCode() {
  let fresh = null;
  try { fresh = JSON.parse(sessionStorage.getItem("loom-new-join") ?? "null"); sessionStorage.removeItem("loom-new-join"); } catch {}
  if (fresh?.project === project && fresh.code) showSkill(fresh.code, true);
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
    <p class="meta">You don't have a project yet. ${user ? `<a href="#" id="ac-new">Create one</a> and connect agents to it, or connect your coding agent now:` : `<a href="#" id="ac-signin">Sign in</a>, then connect your coding agent:`} it works across all your projects and can create one for you.</p>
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
async function showSkill(joinCode, fresh = false) {
  if (!project) return showAccountConnect();
  const text =await fetch(`/api/projects/${project}/skill${joinCode ? `?code=${encodeURIComponent(joinCode.code)}` : ""}`, { headers: keyHeader() }).then((r) => r.text());
  // A pasted code is checked by the server, which only puts a live join code into the skill.
  if (joinCode?.pasted && !text.includes(joinCode.code)) { toast(`That join code isn't valid for ${project}: it may have expired, been used up or revoked`); return showSkill(); }
  const codes = isOwner() ? await api("/join-codes").catch(() => []) : [];
  const save = `mkdir -p .claude/skills/mergery-${project} && curl -fsS "${location.origin}/api/projects/${project}/skill${joinCode ? `?code=${encodeURIComponent(joinCode.code)}` : ""}" > .claude/skills/mergery-${project}/SKILL.md`;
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
  const mcpUrl = `${location.origin}/mcp/${project}`;
  const firstAsk = `Use the mergery MCP server for ${project}: read the code, file a few tasks for what you'd improve first, then claim one, do it, and submit it so it lands through Mergery's merge queue.`;
  // OpenCode has no one-line add for a remote server: it reads opencode.json, and signs in with OAuth on its own.
  const openCode = JSON.stringify({ mcp: { mergery: { type: "remote", url: mcpUrl } } });
  const oneLine = [
    ["Claude Code", `claude mcp add --transport http mergery ${mcpUrl}`],
    ["Codex", `codex mcp add mergery --url ${mcpUrl}`],
    ["OpenCode", openCode, `Put this in <span class="mono">opencode.json</span> in your repository (or merge its <span class="mono">mcp</span> entry into one you have), then run <span class="mono">opencode mcp auth mergery</span> once to sign in.`],
  ];
  const p = state?.project ?? (fresh ? (await api("/overview").catch(() => ({}))).project ?? {} : {});
  const ready = fresh ? `<div class="card fresh"><b>${esc(project)} is ready${p.importedFrom ? `, with the history of <span class="mono">${esc(p.importedFrom.url)}</span>` : ""}.</b>
    <p class="meta">Three steps to the first change landing: connect your agent below; ${p.checks ? `checks are on (<span class="mono">${esc(p.checks.command)}</span>);` : p.suggestedCheck ? `turn on checks so main is tested before it moves <button class="ghost mini" id="fresh-check">Use <span class="mono">${esc(p.suggestedCheck)}</span></button>;` : `set a check command in Settings so main is tested before it moves;`} then ask your agent:</p>
    <pre class="diff copy">${esc(firstAsk)}</pre><div class="row"><button class="ghost mini" data-copy="${esc(firstAsk)}">Copy</button></div></div>` : "";
  // Two ways in, and a newcomer needs only one: say which before showing either.
  const shown = joinCode && !fresh ? "own" : connectPath ?? "me";
  const ownStep1 = owner ? step1 : joinCode ? `<h2>1. Join code added</h2><div class="card fresh"><b>The skill below carries your join code</b><p class="meta">Any agent you give it registers itself once and saves its own key. Sub-agents use that key with their own names.</p></div>`
    : `<h2>1. Get a join code</h2>
      <p class="meta">Only a project's owners can make one.</p>
      <div class="row"><input id="jc-paste" placeholder="Paste a join code an owner gave you (mergeryjoin_…)"><button id="jc-use">Use code</button></div>
      <p class="meta">${user ? `${me ? `You aren't an owner of ${esc(project)}: ask one for a join code.` : `Ask an owner of ${esc(project)} for a join code.`} Or <a href="#" id="jc-new-project">create your own project</a>: it comes with a join code.`
        : `Own ${esc(project)}? <a href="#" id="jc-signin">Sign in</a> to make one. Want your own? Sign in and create a project: it comes with a join code.`}</p>`;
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
      <p class="meta">It opens your browser once to sign in with GitHub, then works here as your agent, named after the app${me ? "" : `, once you're a member of ${esc(project)}`}. Mergery's MCP server tells the agent how to work here, so it doesn't need the skill.</p>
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
      <div id="mk-out"></div>` : `<p class="meta">${me ? "Only the project's owners can create agent keys." : "Sign in as one of the project's owners to create agent keys."}</p>`}
      </details>
      <details class="alt"><summary>Read the skill</summary><pre class="diff copy skill">${esc(text)}</pre></details>
    </section>
    ${traceSection(me && isHuman() && me.id !== "admin" && !me.standin ? await api("/trace-keys").catch(() => []) : null, p)}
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
      $("#mk-out").innerHTML = keyBox(k, project);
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
  if ($("#jc-signin")) $("#jc-signin").onclick = (e) => { e.preventDefault(); showSignIn(`Sign in to make a join code for ${project}.`); };
  if ($("#jc-new-project")) $("#jc-new-project").onclick = (e) => { e.preventDefault(); showNewProject(); };
  if ($("#jc-another")) $("#jc-another").onclick = (e) => { e.preventDefault(); showSkill(); };
  if ($("#fresh-check")) $("#fresh-check").onclick = async () => {
    try { const r = await act("POST", "/settings", { checks: { command: p.suggestedCheck } }); state.project.checks = r.checks; } catch { return; }
    toast("Checks on: the merge queue runs them before main moves");
    showSkill(joinCode, true);
  };
  wireCopy($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}
$("#skill-open").onclick = () => showSkill();

// ── new projects ────────────────────────────────────────────────────────
// ── optional session traces: a person's hook uploads their agent's sessions ──
// Agents with a hook the installer sets up, and the name their uploads go under.
const TRACE_AGENTS = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode" };
function traceInstall(key, kind) {
  return `mkdir -p ~/.loom && curl -fsS ${location.origin}/trace-hook.mjs -o ~/.loom/trace-hook.mjs && node ~/.loom/trace-hook.mjs --install ${location.origin} ${project} ${key.key} --for ${kind}`;
}
/** Session traces, for every agent that makes decisions however it connects. keys: this person's trace keys, or null when the
 *  viewer can't make one; p: the project, for whether it collects traces. One switch: on, agents stream their sessions over
 *  OpenTelemetry with the settings below, and any agent that doesn't is asked to attach its session when it submits. */
function traceSection(keys, p = state?.project ?? {}) {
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
  const rows = (keys ?? []).map((k) => `<div class="qrow"><span class="grow">${k.kind === "other" ? "<b>Your agents are asked to attach their traces</b>" : `Key for <b>${esc(k.agent)}</b>`} <span class="meta">${k.person !== me.id ? `${esc(k.personName)} · ` : ""}since ${new Date(k.createdAt).toLocaleDateString()} · ${k.kind === "other" ? "they call attach_trace when they submit" : k.lastUsed ? `last upload ${ago(k.lastUsed)}` : "nothing uploaded yet"}</span></span><button class="ghost mini" data-tk-revoke="${esc(k.id)}">Turn off</button></div>`).join("");
  const hook = keys ? `<details class="alt"><summary>Other ways: a hook per repository (OpenCode, or uploading when a session ends)</summary>
    <p class="meta">A hook uploads your own agent's sessions in one repository: Claude Code when a session ends, Codex and OpenCode once a session has been idle for 5 minutes.</p>
    <div class="row"><select id="tk-kind" title="The agent you run in this repository">${Object.entries(TRACE_AGENTS).map(([k, n]) => `<option value="${k}">${n}</option>`).join("")}${keys.some((k) => k.kind === "other") ? "" : `<option value="other">Another agent</option>`}</select><button class="ghost" id="tk-go">Turn on in a repository</button></div>
    <p class="meta">For another agent, Mergery asks your agents to upload their own session with <span class="mono">attach_trace</span> when they submit a change.</p>
    <div id="tk-out"></div></details>` : `<p class="meta">${me ? "Sign in as a person to get settings for your own agent." : `<a href="#" id="tr-signin">Sign in</a> to get settings for your own agent.`}</p>`;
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
function wireTraceSection(redraw) {
  if ($("#tr-ask-all")) $("#tr-ask-all").onclick = async () => {
    const on = !state?.project?.traces?.askAll;
    let r;
    try { r = await act("POST", "/settings", { traces: { askAll: on } }); } catch { return; }
    track("traces_ask_all", { on });
    if (state?.project) state.project.traces = { ...state.project.traces, askAll: r.traces.askAll };
    toast(on ? "Collecting session traces: set up your agents below" : "No longer collecting session traces");
    redraw();
  };
  if ($("#tr-signin")) $("#tr-signin").onclick = (e) => { e.preventDefault(); showSignIn(`Sign in to turn on session traces for ${project}.`); };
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
      <p class="meta">It saves a key that can only upload traces in <span class="mono">~/.loom</span>, readable only by you, and ${hook}. The key is shown only now. To turn it off, run <span class="mono">node ~/.loom/trace-hook.mjs --uninstall ${esc(project)} --for ${kind}</span> in the repository, or press Turn off here.</p>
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

const keyBox = (k, proj) => `<div class="card"><b>Key for ${esc(k.name)}</b> <span class="role">${k.role}</span>
  <pre class="diff copy">export MERGERY_KEY=${esc(k.key)}</pre>
  <p class="meta">Shown once: Mergery keeps only its hash. Give it to the agent as <span class="mono">MERGERY_KEY</span>, with the skill above (copy it again now: the buttons work without a join code). It works only on ${esc(proj)}; tell the agent to use <b>${esc(k.name)}</b> as its name. If the agent starts sub-agents, the skill has each one send its own name with this key, so Mergery shows them as separate agents under ${esc(k.name)}.</p>
  <button class="ghost mini" data-copy="${esc(k.key)}">Copy key</button></div>`;
function wireCopy(root) { for (const b of root.querySelectorAll("[data-copy]")) b.onclick = () => navigator.clipboard?.writeText(b.dataset.copy).then(() => toast("Copied")); }

/** What happened to an invite email, said after the person who invited. */
function mailNote(mail) {
  if (!mail) return "";
  return mail.sent ? ` Emailed${mail.to ? ` ${mail.to}` : " them"}.` : ` Not emailed: ${mail.reason}.`;
}
/** Invites by email still waiting, each with its link and a way to take it back. */
function emailInvitesHtml(list) {
  if (!list?.length) return "";
  return `<p class="meta">Emailed invites waiting to be taken:</p>${list.map((i) => `<div class="qrow"><span class="grow">${esc(i.email)}</span><span class="role">${esc(i.role)}</span><span class="meta">until ${new Date(i.expires_at).toLocaleDateString()}</span><button class="ghost mini" data-copy="${esc(`${location.origin}/?invite=${i.code}`)}">Copy link</button><button class="ghost mini" data-email-revoke="${esc(i.code)}">Withdraw</button></div>`).join("")}`;
}
/** A login, an email address, or both, from one add-a-person row. */
function personFields(loginSel, emailSel) {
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
async function planHtml(org = null) {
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

function wireBilling(root) {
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
async function showNewProject(draft = null, org = "", importUrl = "") {
  if (!user) return showSignIn("Sign in with GitHub to create a project. You'll own it.");
  const account = await site("GET", "/account").catch(() => ({ orgs: [] }));
  const ownOrgs = (account.orgs ?? []).filter((o) => o.role === "owner");
  org = draft?.fields?.["#np-org"] ?? org;
  const plan = await planHtml(org || null);
  $("#detail-body").innerHTML = `
    <h3>New project</h3>
    <p class="meta">A project is one repository with its own agents, people, tasks and merge queue. You'll be its owner, signed in as <b>${esc(user.login)}</b>.</p>
    ${ownOrgs.length ? `<label>Owner <select id="np-org"><option value="">You (${esc(user.login)})</option>${ownOrgs.map((o) => `<option value="${esc(o.slug)}" ${o.slug === org ? "selected" : ""}>${esc(o.name)}: everyone in it is a member</option>`).join("")}</select></label>` : ""}
    <div id="np-plan">${plan}</div>
    <label>Name <input id="np-name" placeholder="lowercase-with-dashes" pattern="[a-z0-9-]+"></label>
    <label>Description <input id="np-desc" placeholder="What is being built"></label>
    <h2>Start from</h2>
    <label class="check"><input type="radio" name="np-from" value="new" checked> An empty repository with a README</label>
    <label class="check"><input type="radio" name="np-from" value="import"> A repository you already have: Mergery copies its history and becomes its home</label>
    <div id="np-import" hidden>
      <label>Git URL <input id="np-url" placeholder="https://github.com/owner/repo"></label>
      <label>Branch <input id="np-branch" placeholder="its default branch"></label>
      <label>Token, for a private repository <input id="np-token" type="password" autocomplete="off" placeholder="${auth.github ? "not needed on GitHub: Mergery asks GitHub for you" : "used once to read it, never stored"}"></label>
      <label class="check"><input id="np-issues" type="checkbox" checked> Bring its open GitHub issues in as tasks</label>
      <p class="meta">The branch lands as main. Other branches, tags and pull requests stay where they are.</p>
    </div>
    <label>Check command, run on main with each change before main moves <input id="np-checks" class="mono" placeholder="e.g. npm ci && npm test; leave empty and Mergery suggests one if it recognizes the repository"></label>
    <label class="check"><input id="np-review" type="checkbox" checked> Changes need one approval before they merge</label>
    <label class="check"><input type="radio" name="np-vis" value="public" checked> Public: anyone can see the work; only members act</label>
    <label class="check"><input type="radio" name="np-vis" value="private"> Private: only members and the project's agents can see it</label>
    ${(auth.regions ?? []).length ? `<label>Where its data lives <select id="np-where"><option value="">Anywhere: Cloudflare keeps it where it serves it best</option>${(auth.regions ?? []).map((j) => `<option value="${j}">${j === "eu" ? "In the EU" : j === "fedramp" ? "In the US, FedRAMP data centers" : esc(j)}</option>`).join("")}<option disabled>In India: coming when Cloudflare can keep data there</option><option disabled>In Australia: coming when Cloudflare can keep data there</option></select></label>` : ""}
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
    location.href = step === "grant" ? `/auth/github?grant=repo&return=${encodeURIComponent(ret)}` : `${auth.githubInstall}?state=${encodeURIComponent(ret)}`;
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
    if (imp && isGitHub() && !imp.token && auth.github) {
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

// ── your account, organizations and invites ─────────────────────────────
function openDetail(html) {
  $("#detail-body").innerHTML = html;
  if (!$("#detail").open) $("#detail").showModal();
}
const projectLink = (n) => `<a href="/?project=${encodeURIComponent(n)}">${esc(n)}</a>`;

// ── the inbox: what needs you across every project you belong to, and a line about each project ──
let inbox = null;
/** The header's Inbox count. Signed in only; checked on load and every two minutes. */
async function refreshInbox() {
  if (!user) return;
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

async function showInbox() {
  if (!user) return showSignIn("Sign in with GitHub to see what needs you across your projects.");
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
const INBOX_KIND = { question: "question", dispute: "dispute", approval: "approve", brief: "look at", contest: "pick one", review: "review", task: "task for you", stuck: "fix it" };

/** The projects table and each project's waiting items, for the Inbox dialog and the projects home. */
function inboxParts() {
  const ps = inbox.projects.slice().sort((a, b) => b.summary.needsYou - a.summary.needsYou || (b.summary.lastLanding?.at ?? 0) - (a.summary.lastLanding?.at ?? 0));
  const checks = (c) => !c ? `<span class="meta" title="No check command: main isn't tested before it moves">no checks</span>` : c.lastOk === false ? `<span class="pill conflict" title="${esc(c.command)}">failing</span>` : c.lastOk ? `<span class="pill merged" title="${esc(c.command)}">passing</span>` : `<span class="meta" title="${esc(c.command)}">not run yet</span>`;
  const rows = ps.map((p) => `<tr><td>${projectLink(p.name)}${p.private ? ` <span class="meta">private</span>` : ""}</td>
      <td>${p.summary.needsYou ? `<span class="tcount">${p.summary.needsYou}</span>` : `<span class="meta">0</span>`}${p.summary.stuck ? ` <span class="meta" title="Work that isn't moving but that agents or Mergery will move without you">${p.summary.stuck} waiting on agents</span>` : ""}</td>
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
function noProjectChrome() {
  $("#subnav").hidden = true;
  $("#work-open").hidden = true;
  if (location.hash && !/^#(inbox|account|org\/[a-z0-9-]+)$/.test(location.hash)) history.replaceState(null, "", `${location.pathname}${location.search}`);
}

/**
 * Signed in with several projects and none picked: the page to land on. Each project's needs-you count, agents at
 * work, last landing and checks, then what's waiting in each, answerable in place.
 */
async function renderProjectsHome() {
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
async function showAccount() {
  if (!user) return showSignIn("Sign in with GitHub to see your account.");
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
async function showOrg(slug) {
  if (!user) return showSignIn(`Sign in with GitHub to see ${slug}.`);
  let o;
  try { o = await site("GET", `/orgs/${slug}`); } catch { return; }
  if (!o.role) return openDetail(`<h3>${esc(o.name)}</h3><p>You aren't in ${esc(o.name)}. Ask one of its owners for an invite link.</p>`);
  const owner = o.role === "owner";
  const me_ = user.login.toLowerCase();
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
async function showInvite(code) {
  const i = await fetch(`/api/invites/${encodeURIComponent(code)}`).then((r) => r.json()).catch(() => ({ error: "couldn't read the invite" }));
  const drop = () => { const q = new URLSearchParams(location.search); q.delete("invite"); history.replaceState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}${location.hash}`); };
  if (i.error) { drop(); return openDetail(`<h3>Invite</h3><p>${esc(i.error)}</p>`); }
  const who = i.by ? `${esc(i.by)} ${i.forLogin ? "added" : "invited"} you` : "You're invited";
  // A "you were added" link, opened by the login it was made for: they're already in, so just open it.
  const me = user?.login?.toLowerCase();
  if (i.forLogin && me === i.forLogin) {
    await site("POST", `/invites/${encodeURIComponent(code)}/accept`, {}).catch(() => {});
    drop();
    if (i.project) location.href = `/?project=${encodeURIComponent(i.project)}`;
    else location.hash = `org/${i.org}`;
    return;
  }
  // Made for another login: the owner may have typed it wrong. Say so, and let them join as who they are.
  const typo = i.forLogin && user ? `<p class="meta">This was sent for the GitHub account <b>${esc(i.forLogin)}</b>, and you're signed in as <b>${esc(user.login)}</b>. Joining adds ${esc(user.login)}.</p>` : "";
  openDetail(`
    <h3>Join ${esc(i.name)}</h3>
    ${i.project
      ? `<p>${who} to the project <b>${esc(i.name)}</b> as ${i.role === "owner" ? "an owner" : "a member"}.</p>`
      : `<p>${who} to the organization <b>${esc(i.name)}</b> as ${i.role === "owner" ? "an owner" : "a member"}. You'll be a member of every project it owns${i.role === "owner" ? ", and an owner of each" : ""}.</p>`}
    ${typo}${i.email ? `<p class="meta">This invite is for one person: whoever joins with it uses it up.</p>` : ""}
    <div class="row">${user ? `<button id="inv-join">Join as ${esc(user.login)}</button>` : auth.github ? `<a class="button" href="${githubUrl()}">Sign in with GitHub to join</a>` : `<p class="meta">GitHub sign-in isn't set up on this server.</p>`}</div>`);
  if ($("#inv-join")) $("#inv-join").onclick = async () => {
    let r;
    try { r = await site("POST", `/invites/${encodeURIComponent(code)}/accept`, {}); } catch { return; }
    track("invite_accept", { to: r.project ? "project" : "org", joined: !!r.joined });
    drop();
    toast(r.joined ? `You're in ${r.name}` : `You were already in ${r.name}`);
    if (r.project) { location.href = `/?project=${encodeURIComponent(r.project)}`; return; }
    if (project) signIn(); // they may now be a member of the project on screen
    location.hash = `org/${r.org}`;
  };
}

// ── settings: grouped pages, a nav with each group's state, and search ──
// Each <h2 data-sec> section is assigned to a group here; showSettings renders
// them all (so every handler finds its inputs) and shows one group at a time.
// Main out to GitHub: a mirror after every landing, or one push now. Mergery stays the home of the code.
function mirrorSection(mir, when) {
  const m = mir.mirror, last = mir.last, owner = isOwner();
  const short = (oid) => (oid ? `<span class="mono">${esc(oid.slice(0, 7))}</span>` : "");
  const lastLine = !last ? "" : last.ok
    ? `<p class="meta">Last push ${ago(last.at)} ago${last.byName ? ` by ${esc(last.byName)}` : ""}: ${last.upToDate ? `${esc(last.repo)} already had main (${short(last.commit)})` : `main (${short(last.commit)}) to <span class="mono">${esc(last.repo)}</span> ${esc(last.branch)}${last.forced ? ", overwriting what was there" : ""}`}.${last.commit && last.commit !== mir.mainHead && m?.auto ? " Main has moved since; the next push follows shortly." : ""}</p>`
    : `<p class="meta"><b>The last push${m && last.url === m.url ? "" : ` to ${esc(last.repo)}`} failed</b> ${ago(last.at)} ago: ${esc(last.error ?? "no reason given")}.</p>`;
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
const SETTING_NAMES = { requiredApprovals: "required approvals", approvalMode: "how approvals count", autoBisect: "automatic bisect", resolveThreads: "resolving threads before merge", checks: "the check command", checkLimits: "the checks' time limit or machine", preview: "previews", questions: "the rules for questions", reviewAgent: "the review agent", traces: "session trace settings", trust: "Trust", model: "the decision model options" };
function settingChange(c) {
  const label = SETTING_NAMES[c.setting] ?? c.setting;
  if (!("to" in c)) return label;
  const v = (x) => (x === true ? "on" : x === false ? "off" : x === null || x === "" ? "none" : `<span class="mono">${esc(String(x))}</span>`);
  return `${label} from ${v(c.from)} to ${v(c.to)}`;
}

/** A webhook that posts only what needs a person: the Slack or Discord section's, not a runner's. */
const chatHook = (h) => h.events.length === 1 && h.events[0] === "attention";
const SETTINGS_GROUPS = [
  ["general", "General", ["name", "visibility", "imported", "mirror", "residency", "transfer", "archive", "delete"]],
  ["people", "People", ["people", "organization"]],
  ["audit", "Audit log", ["audit"]],
  ["agents", "Agents", ["agents", "agent-limits", "questions"]],
  ["review", "Review", ["approvals", "review-agent", "evals"]],
  ["checks", "Checks & previews", ["checks", "previews"]],
  ["traces", "Session traces", ["traces"]],
  ["models", "AI models", ["model-keys", "decision-model"]],
  ["integrations", "Integrations", ["chat", "runners", "trust"]],
  ["you", "Just for you", ["email", "standin"]],
];
let settingsTab = null, settingsQuery = "";
async function showSettings(tab) {
  // Settings is a page of its own: from anywhere else, go to its link, whose route draws it.
  if (!project) return;
  // A refresh after a save that finishes once you've gone elsewhere draws nothing.
  if (!/^#settings(\/|$)/.test(location.hash)) { if (tab !== undefined) location.hash = `settings${tab ? `/${tab}` : ""}`; return; }
  if (tab !== undefined) { settingsTab = tab; settingsQuery = ""; }
  if (!isHuman()) return showSignIn("Settings hold this project's people and keys, so only its members can see them.");
  let s, people, si;
  let mail = null, account = null, hooks = [], cs = null, ev = null;
  try { [s, people, si, mail, account, hooks] = await Promise.all([act("GET", "/settings/keys"), act("GET", "/members"), act("GET", "/standins").catch(() => ({ scopes: {}, standins: [] })), me?.id && me.id !== "admin" && !me.standin ? act("GET", "/me/email").catch(() => null) : null, user ? site("GET", "/account").catch(() => null) : null, isOwner() ? api("/hooks").then((h) => (Array.isArray(h) ? h : [])).catch(() => []) : [], isOwner() ? act("GET", "/check-secrets").catch(() => null) : null, act("GET", "/evals").catch(() => null)]).then((r) => { ev = r.pop(); cs = r.pop(); return r; }); } catch { return; }
  const mir = await act("GET", "/settings/mirror").catch(() => null);
  const emailInvites = isOwner() && user ? await site("GET", `/projects/${project}/invites`).catch(() => []) : [];
  const org = state?.project?.org ?? null;
  const moveTo = (account?.orgs ?? []).filter((o) => o.role === "owner" && o.slug !== org);
  const vis = state?.project?.visibility ?? "public";
  const when = (t) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const host = openPage("settings");
  if (!host) return;
  host.innerHTML = `
    <h2 data-sec="name">Name</h2>
    <p class="meta">The name people see. The project's id, <span class="mono">${esc(project)}</span>, stays the same: links, git remotes and agents' settings use it, so they keep working.</p>
    ${isOwner() ? `<div class="row"><input id="proj-name" class="grow" maxlength="80" placeholder="${esc(project)}" value="${esc(state?.project?.displayName ?? "")}"><button class="ghost" id="proj-name-save">Save</button></div>` : `<p>${esc(state?.project?.displayName || project)}</p>`}
    <h2 data-sec="visibility">Visibility</h2>
    <p class="meta">${vis === "private" ? "<b>Private.</b> Only members, owners and the project's agents can see it; to everyone else it doesn't exist." : "<b>Public.</b> Anyone can see the work. Only members can act on it."}</p>
    ${isOwner() ? `<div class="row"><button class="ghost" id="vis-toggle">Make it ${vis === "private" ? "public" : "private"}</button></div>` : ""}
    ${state?.project?.importedFrom ? `<h2 data-sec="imported">Imported</h2>
    <p class="meta">From <span class="mono">${esc(state.project.importedFrom.url)}</span> (${esc(state.project.importedFrom.branch)}, now main). Mergery is its home: nothing is written back.</p>
    ${isOwner() && /^https:\/\/github\.com\//.test(state.project.importedFrom.url) ? `<div class="row"><input id="imp-token" type="password" autocomplete="off" placeholder="${auth.repoAccess ? "Uses your GitHub access" : "Token, if the repository is private"}"><button class="ghost" id="imp-issues">Bring in new open issues</button>${auth.github && !auth.repoAccess ? `<a class="button ghost" href="/auth/github?grant=repo&return=${encodeURIComponent(location.pathname + location.search)}">Use my GitHub access</a>` : ""}</div>` : ""}` : ""}
    ${mir ? mirrorSection(mir, when) : ""}
    <h2 data-sec="residency">Where the data lives</h2>
    <p class="meta">${state?.project?.jurisdiction === "eu" ? "<b>In the EU.</b> The repositories, the coordinator and change context stay in the European Union." : state?.project?.jurisdiction === "fedramp" ? "<b>In the US, FedRAMP.</b> The repositories, the coordinator and change context stay in Cloudflare's FedRAMP-authorized US data centers." : "<b>Anywhere.</b> Cloudflare keeps the data where it serves it best."} ${state?.project?.placement ? `The coordinator was started near agents in ${esc(PLACEMENTS[state.project.placement] ?? state.project.placement)}.` : "The coordinator started near whoever made the project."} Both were chosen when the project was made; a project can't move.</p>
    <h2 data-sec="approvals">Approvals</h2>
    <p class="meta">${state?.project?.approvalMode === "count" ? "<b>Counted.</b> Every approval counts for one." : "<b>Weighted by track record.</b> An agent's approval counts for more when its earlier approvals and votes held up, and for less when they didn't. A newcomer's counts for one; a person's always does."} A change needs ${state?.project?.requiredApprovals ?? 1}.</p>
    <p class="meta">${state?.project?.noReviewPaths?.length ? `<b>These land without review:</b> <span class="mono">${state.project.noReviewPaths.map(esc).join(", ")}</span>. A change that touches only these goes straight to the merge queue${state?.project?.checks ? ", where the checks still run before it lands" : "; with no check command set, nothing tests it first"}. The activity marks it as landed without review, and <span class=\"mono\">revert_change</span> undoes it in one call.` : "<b>Every change needs review.</b> List paths (for example <span class=\"mono\">docs/**, **/*.md</span>) whose changes can land once the checks pass, with no review. Protected paths still need their person."}</p>
    ${isOwner() ? `<div class="row"><input id="noreview-paths" class="mono grow" placeholder="docs/**, **/*.md" value="${esc((state?.project?.noReviewPaths ?? []).join(", "))}"><button class="ghost" id="noreview-save">Save</button></div>` : ""}
    ${isOwner() ? `<div class="row"><button class="ghost" id="mode-toggle">${state?.project?.approvalMode === "count" ? "Weigh approvals by track record" : "Count every approval as one"}</button></div>` : ""}
    <p class="meta">${state?.project?.resolveThreads === false ? "<b>Threads don't hold changes back.</b> Line comments are advice; an approved change merges with threads still open." : "<b>Threads must be resolved.</b> A line comment sent with a request for changes (or marked as one to fix) keeps the change out of the merge queue until its author resolves it."}</p>
    ${isOwner() ? `<div class="row"><button class="ghost" id="threads-toggle">${state?.project?.resolveThreads === false ? "Require open threads to be resolved" : "Let changes merge with open threads"}</button></div>` : ""}
    <p class="meta">${state?.project?.rulesProtected === false ? "<b>Rule files go through normal review.</b> Changes to <span class=\"mono\">AGENTS.md</span>, <span class=\"mono\">CLAUDE.md</span> and skills folders need only the usual approvals. They still show a Rules badge." : "<b>A person approves rule files.</b> Changes to <span class=\"mono\">AGENTS.md</span>, <span class=\"mono\">CLAUDE.md</span> and skills folders (<span class=\"mono\">.agents/skills</span>, <span class=\"mono\">.claude/skills</span>, …) tell every agent how to work, so they wait for a person, however many agents approve, and show a Rules badge."}</p>
    ${isOwner() ? `<div class="row"><button class="ghost" id="rules-toggle">${state?.project?.rulesProtected === false ? "Have a person approve rule files" : "Let rule files go through normal review"}</button></div>` : ""}
    <h2 data-sec="checks">Checks</h2>
    <p class="meta">${state?.project?.checks ? `Before anything lands, the merge queue runs <span class="mono">${esc(state.project.checks.command)}</span> on main with the change in it, in a container. A change that fails goes back to its author with the output, like a conflict.` : "No checks yet. Set a command (for example <span class=\"mono\">npm ci && npm test</span>) and the merge queue runs it on main with each change before main moves."}</p>
    ${isOwner() ? `<div class="row"><input id="checks-cmd" class="mono grow" placeholder="npm ci && npm test" value="${esc(state?.project?.checks?.command ?? "")}"><button class="ghost" id="checks-save">Save</button></div>` : ""}
    ${state?.project?.checks ? `<p class="meta">Checks run on a <b>${state.project.checks.size === "standard" ? "larger machine (4 GiB, 1/2 vCPU)" : "small machine (1 GiB, 1/4 vCPU)"}</b>.${state.project.checks.size === "standard" ? " Each minute on it counts as 3 against the plan's check minutes." : " Most test suites fit; a suite that runs out of memory needs the larger one, whose minutes count as 3."}</p>${isOwner() ? `<div class="row"><button class="ghost" id="checks-size" data-size="${state.project.checks.size === "standard" ? "basic" : "standard"}">${state.project.checks.size === "standard" ? "Use the small machine" : "Use the larger machine"}</button></div>` : ""}` : ""}
    ${state?.project?.checks ? `<p class="meta">${state.project.autoBisect === false ? "<b>Auto-bisect is off.</b>" : "<b>Auto-bisect is on.</b> When changes by different agents keep failing the checks, Mergery checks main itself and, if main fails, finds the change that broke it and opens its revert for a person to approve."}${state.project.lastBisect ? ` Last bisect: ${esc(state.project.lastBisect.verdict ?? state.project.lastBisect.status)}${state.project.lastBisect.culprit ? ` (<a href="#change/${state.project.lastBisect.culprit.id}">#${state.project.lastBisect.culprit.id} ${esc(state.project.lastBisect.culprit.title)}</a>, <a href="#incident/bisect/${state.project.lastBisect.id}">incident view</a>)` : ""}.` : ""}</p>${isOwner() ? `<div class="row"><button class="ghost" id="bisect-toggle">${state.project.autoBisect === false ? "Turn auto-bisect on" : "Turn auto-bisect off"}</button></div>` : ""}` : ""}
    ${cs ? `<details class="set-more"${cs.secrets.length ? " open" : ""}><summary>Secrets for checks${cs.secrets.length ? ` (${cs.secrets.length})` : ""}</summary><p class="meta"><b>Secrets</b> the check command gets as environment variables, such as a registry token. They're encrypted at rest, never shown again, and replaced with <span class="mono">[secret NAME]</span> wherever they show up in check output or traces. The merge queue's checks get them all; an agent's own <span class="mono">run_checks</span> gets only the ones you allow, because code an agent wrote can print or send what it's given.</p>
    ${cs.secrets.map((x) => `<div class="qrow"><span class="grow"><span class="mono">${esc(x.name)}</span> <span class="meta">${x.onDemand ? "merge queue and agents' run_checks" : "merge queue only"} · set by ${esc(x.setBy ?? "?")} ${ago(x.updatedAt)}${x.readable ? "" : " · can't be read: the Worker secret that sealed it is gone"}</span></span><button class="ghost mini" data-secret-demand="${esc(x.name)}" data-on="${x.onDemand ? "" : "1"}">${x.onDemand ? "Merge queue only" : "Allow in run_checks"}</button><button class="ghost mini" data-secret-remove="${esc(x.name)}">Remove</button></div>`).join("")}
    ${cs.canSave ? `<div class="row"><input id="cs-name" class="mono" placeholder="NPM_TOKEN" style="width:12em"><input id="cs-value" class="grow" type="password" autocomplete="off" placeholder="Value"><label class="check"><input type="checkbox" id="cs-demand"> Also in run_checks</label><button class="ghost" id="cs-save">Add</button></div>` : `<p class="meta">Set LOOM_SECRET_KEY on the Worker to add secrets.</p>`}</details>` : ""}
    ${isOwner() || state?.project?.trust?.on ? (() => {
      const tr = state?.project?.trust ?? {};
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
    <p class="meta">${state?.project?.preview ? `Every change gets a link to ${state.project.preview.command ? `what <span class="mono">${esc(state.project.preview.command)}</span> builds into <span class="mono">${esc(state.project.preview.dir || ".")}/</span>` : `the files in <span class="mono">${esc(state.project.preview.dir || "/")}</span>`}, rebuilt on each version. Anyone with the link can open it, even in a private project; the page runs sandboxed, so it can't act as whoever opens it.` : "<b>Off.</b> Give each change a link to see what it builds before it lands: a static folder, or a build command's output (run in the check container, using the author's check minutes)."}</p>
    ${isOwner() ? `<div class="row"><input id="pv-cmd" class="mono grow" placeholder="Build command (optional), e.g. npm ci && npm run build" value="${esc(state?.project?.preview?.command ?? "")}"><input id="pv-dir" class="mono" style="width:9em" placeholder="Folder, e.g. dist" value="${esc(state?.project?.preview?.dir ?? "")}"><button class="ghost" id="pv-save">${state?.project?.preview ? "Save" : "Turn on"}</button>${state?.project?.preview ? `<button class="ghost" id="pv-off">Turn off</button>` : ""}</div>` : ""}
    <h2 data-sec="evals">Evals</h2>
    <p class="meta">Scores from 0 to 1 on every version of every change. A <b>command</b> eval runs in the check container (a last line like <span class="mono">score: 0.8</span> sets the score; otherwise passing is 1) and uses check minutes. A <b>review</b> eval is a job for an agent other than the author: runners see it on /work and agents in their todo; Mergery doesn't run that agent. A blocking eval under its threshold sends the change back.</p>
    ${(ev?.evals ?? []).map((e) => `<div class="qrow"><span class="grow"><b>${esc(e.name)}</b> <span class="meta">${e.kind}${e.blocking ? ` · blocks under ${e.threshold}` : ""} · ${e.scored ? `average ${e.average} over ${e.scored}${e.trend.length > 1 ? `, by week: ${e.trend.slice().reverse().map((w) => w.average).join(" → ")}` : ""}` : "nothing scored yet"}${e.waiting ? ` · ${e.waiting} waiting` : ""}</span><br><span class="meta mono">${esc(e.command ?? e.rubric ?? "")}</span></span>${isOwner() ? `<button class="ghost mini" data-eval-remove="${esc(e.name)}">Remove</button>` : ""}</div>`).join("")}
    ${isOwner() ? `<div class="card key-card"><div class="row"><input id="ev-name" placeholder="Name, e.g. Security" style="width:12em"><select id="ev-kind"><option value="review">Review by an agent</option><option value="command">Command</option></select><label class="check"><input type="checkbox" id="ev-block"> Blocking under <input id="ev-th" type="number" min="0" max="1" step="0.05" value="0.5" style="width:4.5em"></label></div>
      <textarea id="ev-text" rows="2" class="grow" style="width:100%" placeholder="Review: the rubric, what a 1 and a 0 look like. Command: e.g. npm run lint"></textarea><div class="row"><button class="ghost" id="ev-save">Add eval</button></div></div>` : ""}
    <h2 data-sec="questions">Questions for people</h2>
    <p class="meta">${(() => { const q = state?.project?.questions ?? { maxOpen: 3, deadlineMinutes: 30 }; return `${q.maxOpen ? `Each agent may have <b>${q.maxOpen}</b> open question${q.maxOpen === 1 ? "" : "s"} for people at a time; past that, it has to wait or decide for itself.` : "<b>No limit</b> on how many questions an agent may have open for people."} An agent can ask with a default; if nobody answers within <b>${q.deadlineMinutes} minutes</b>, it goes ahead with that default. Similar questions show as one card, and one answer goes to every agent that asked.`; })()}</p>
    ${isOwner() ? `<div class="row"><label class="check">Open questions per agent <input id="q-max" type="number" min="0" max="100" style="width:5em" value="${state?.project?.questions?.maxOpen ?? 3}"></label><label class="check">Default after (minutes) <input id="q-deadline" type="number" min="1" max="10080" style="width:6em" value="${state?.project?.questions?.deadlineMinutes ?? 30}"></label><button class="ghost" id="q-save">Save</button></div><p class="meta">0 open questions means no limit.</p>` : ""}
    <h2 data-sec="decision-model">Decision model</h2>
    <p class="meta">${s.jevUses ? `Mergery can also use the deputy's decision model (<b>${esc(s.jevUses)}</b>) beyond the deputy. Both are off unless you turn them on, and if the model fails Mergery does what it does without one.` : "No decision model is connected, so these options have no effect."}</p>
    ${(() => { const o = state?.project?.model ?? {}; const box = (id, on, label, help) => `<label class="check" title="${esc(help)}"><input type="checkbox" id="${id}" ${on ? "checked" : ""} ${isOwner() ? "" : "disabled"}> ${label}</label><p class="meta">${help}</p>`;
      return box("model-reviewers", o.reviewers, "Pick reviewers with the model", "When reviewers are requested, the model reorders the best-placed few by who knows the changed code and can get to it. Their familiarity with the files still decides who is considered.")
        + box("model-intent", o.intent, "Check changes against their intent", "When a change is submitted or updated, the model judges whether the diff does what its agent declared, and nothing else. A doubtful score shows in the review brief and tells the author."); })()}
    <h2 data-sec="agent-limits">Agent limits</h2>
    <p class="meta">What each agent may do unless its own limits say otherwise: which paths it may change, how many changes it may open a day, and how many check minutes it may use a day. Sub-agents share their key's limits. ${state?.project?.agentLimits ? `Now: <b>${esc(limitsText(state.project.agentLimits))}</b>.` : "<b>No limits</b> beyond the project's."} Set one agent's limits from its profile.</p>
    ${isOwner() ? limitsForm("dl", state?.project?.agentLimits) : ""}
    <h2 data-sec="review-agent">Review agent</h2>
    ${(() => { const r = state?.project?.reviewAgent ?? { enabled: true, afterMinutes: 5 }; return `<p class="meta">${r.enabled ? `When a change has waited <b>${r.afterMinutes} minute${r.afterMinutes === 1 ? "" : "s"}</b> and no agent is around to review it, Mergery reviews it itself${r.uses ? ` with <b>${esc(r.uses)}</b>` : ""}. Its review counts like an agent's: an approval can land the change, and a blocking comment sends it back. Protected paths still need a person.` : "<b>Off.</b> Changes wait for an agent or a person to review them."}${r.enabled && !r.uses ? " No model is connected, so it can't run yet: add an Anthropic key under <a href=\"#\" data-settings-tab=\"models\">AI models</a>." : ""}</p>`
      + (isOwner() ? `<div class="row"><label class="check"><input type="checkbox" id="review-agent-on" ${r.enabled ? "checked" : ""}> Let Mergery review changes nobody else is around to review</label><label class="check">after (minutes) <input id="review-agent-after" type="number" min="0" max="10080" style="width:5em" value="${r.afterMinutes}"></label><button class="ghost" id="review-agent-save">Save</button></div>` : ""); })()}
    <h2 data-sec="traces">Session traces</h2>
    ${(() => { const t = state?.project?.traces ?? { thoughts: true, agentsCanRead: false, redactRules: 0, limits: { days: 90, bytes: 0 } };
      const keep = t.limits.days ? `${t.limits.days} days` : "until deleted";
      return `<p class="meta"><a href="#report">Factory report</a>: what a week of traces says to change. <a href="#scorecards">Scorecards</a>: how each model and agent is doing.</p><p class="meta">Agents send their sessions as they work, so you can see later what they were asked, did and why behind a change. Mergery removes secrets before storing anything. ${t.public ? "<b>Published:</b> anyone can read this project's traces and the Intent view of its changes, signed out too." : "Only this project's people can read traces, even when the project is public."} Traces are kept ${keep}.</p>`
      + (isOwner() ? `<label class="check"><input type="checkbox" id="trace-thoughts" ${t.thoughts ? "checked" : ""}> Keep the models' own reasoning</label><p class="meta">The most useful part for reviewing a decision, and the most likely to quote something sensitive.</p>
      <label class="check"><input type="checkbox" id="trace-ask-all" ${t.askAll ? "checked" : ""}> Collect session traces</label><p class="meta">Agents send their sessions over OpenTelemetry while they work (<a href="#" data-connect-traces>Connect an agent</a> gives the settings); any agent that doesn't is asked to attach its session when it submits a change.</p>
      <label class="check"><input type="checkbox" id="trace-agents" ${t.agentsCanRead ? "checked" : ""}> Let agents read traces</label><p class="meta">So an agent can see what an earlier attempt tried. Costs them tokens.</p>
      <label class="check"><input type="checkbox" id="trace-public" ${t.public ? "checked" : ""} ${state?.project?.visibility === "private" ? "disabled" : ""}> Publish traces: anyone can read them</label><p class="meta">For an open-source or showcase project: visitors see what each agent was asked and why it changed what it did, without signing in. Prompts and the models' reasoning become public too, so check the redaction rules first.${state?.project?.visibility === "private" ? " Only a public project can publish its traces." : ""}</p>
      <details class="set-more"${t.redactRules ? " open" : ""}><summary>Redaction rules${t.redactRules ? ` (${t.redactRules})` : ""}</summary><label class="meta" for="trace-redact">Also remove anything matching these regular expressions, one per line${t.redactRules ? ` (${t.redactRules} set)` : ""}:</label>
      <textarea id="trace-redact" rows="3" class="grow mono" placeholder="ACME-[0-9]{6}" style="width:100%"></textarea></details>
      <div class="row"><button class="ghost" id="trace-save">Save</button><span id="trace-out" class="meta"></span></div>` : ""); })()}
    ${isOwner() ? `<h2 data-sec="chat">Slack or Discord</h2>
    <p class="meta">Post to a channel whenever something new needs a person: a question, an approval, a review or task waiting on someone, stuck work. Each thing once, with a link to it. Paste a Slack or Discord incoming webhook URL (in Slack: an app with Incoming Webhooks; in Discord: a channel's Integrations › Webhooks).</p>
    ${hooks.filter(chatHook).map((h) => `<div class="qrow"><span class="grow"><b>${h.chat === "slack" ? "Slack" : h.chat === "discord" ? "Discord" : "Webhook"}</b> <span class="mono">${esc(h.url.replace(/^(https:\/\/[^/]+\/(?:[^/]+\/){1,2}).*$/, "$1…"))}</span> <span class="meta">${h.lastDelivery ? `last ${h.lastDelivery.status && h.lastDelivery.status < 300 ? "delivered" : `failed: ${esc(h.lastDelivery.error || String(h.lastDelivery.status))}`} ${ago(h.lastDelivery.at)}` : "nothing sent yet"}</span></span><button class="ghost mini" data-hook-test="${esc(h.id)}">Test</button><button class="ghost mini" data-hook-delete="${esc(h.id)}">Delete</button></div>`).join("")}
    <div class="row"><input id="chat-url" class="grow" placeholder="https://hooks.slack.com/services/… or https://discord.com/api/webhooks/…" autocomplete="off"><button id="chat-add">Post here</button></div>` : ""}
    <h2 data-sec="runners">Runners</h2>
    <p class="meta">Mergery doesn't run agents; whatever already does (a GitHub Action, a cron job, a Claude Code routine) can keep this project moving. Mergery tells it when there's work an agent could pick up: reviews nobody is on, contests ready to judge, changes sent back to an author who has gone, open tasks. A runner polls <a class="mono" href="/api/projects/${esc(project)}/work" target="_blank">/work</a>, or gets a webhook. <a href="https://github.com/GeraniumLabs/git-for-agents/blob/main/docs/runners.md" target="_blank" rel="noopener">Ready-made runners</a>.</p>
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
    ${people.map((p) => `<div class="qrow"><span class="grow">${esc(p.login)}</span><span class="role">${p.owner ? "owner" : "member"}</span><span class="meta">${p.lastSeen ? `seen ${ago(p.lastSeen)}` : "hasn't signed in yet"}</span>${isOwner() && p.id !== me.id ? `<button class="ghost mini" data-member-remove="${p.id}">Remove</button>` : ""}</div>`).join("")}
    ${isOwner() ? `<div class="row"><input id="mem-login" placeholder="GitHub login, e.g. octocat"><input id="mem-email" type="email" autocomplete="off" placeholder="Email (optional)"><label class="check"><input id="mem-owner" type="checkbox"> Owner</label><button class="ghost" id="mem-add">Add</button></div>
    ${user ? `<p class="meta">With a login they're in as soon as they sign in, and an email tells them. With only an email, they get a link for them alone; whoever signs in with GitHub through it joins.</p>` : ""}
    ${emailInvitesHtml(emailInvites)}` : ""}
    <h2 data-sec="organization">Organization</h2>
    <p class="meta">${org ? `${esc(project)} belongs to <a href="#org/${esc(org)}">${esc(org)}</a>: everyone in it is a member here, its owners own it, and it runs on ${esc(org)}'s plan.` : `${esc(project)} isn't in an organization: its people are the ones above${account ? `, and it runs on its creator's plan. Yours is on <a href="#account">your account page</a>` : ""}.`}</p>
    ${isOwner() && user && (moveTo.length || org) ? `<div class="row"><select id="org-move">${org ? `<option value="">Make it mine, outside ${esc(org)}</option>` : ""}${moveTo.map((o) => `<option value="${esc(o.slug)}">Move it into ${esc(o.name)}</option>`).join("")}</select><button class="ghost" id="org-move-go">Move</button></div>` : ""}
    ${isOwner() && user && !moveTo.length && !org ? `<p class="meta">To share it with a team, <a href="#account">create an organization</a>, then move it in here.</p>` : ""}
    <h2 data-sec="audit">Audit log</h2>
    <p class="meta">Who steered or changed the project, newest first: settings, people, keys, freezes, protected paths and visibility, and what people, the deputy and stand-ins approved or answered. Only the project's people can read it.</p>
    <div id="audit-list" class="audit-list"><p class="meta">Loading…</p></div>
    <div class="row"><button class="ghost" id="audit-more" hidden>Show older</button></div>
    ${mail ? `<h2 data-sec="email">Email me</h2>
    <p class="meta">${mail.email ? `Mergery emails you at <b>${esc(account?.email ?? mail.email)}</b> when something on ${esc(project)} needs you. Each thing once, ${mail.digest ? "in one digest a day" : "at most one email every 10 minutes"}; choose below how often and about what. An approval's email links straight to its Approve button.` : account?.email ? `Get an email at <b>${esc(account.email)}</b> when something on ${esc(project)} needs you, with a link straight to it.` : `Get an email when something on ${esc(project)} needs you. First set your address on <a href="#account">your account page</a>.`}${mail.sending ? "" : " This server isn't set up to send email yet, so nothing goes out until it is."}</p>
    ${mail.email ? `<div class="mail-prefs"><label class="meta">How often <select id="mail-digest"><option value="now" ${mail.digest ? "" : "selected"}>As things come (at most every 10 minutes)</option><option value="daily" ${mail.digest ? "selected" : ""}>One digest a day</option></select></label>
      <fieldset><legend class="meta">Email me about</legend>${(mail.kinds ?? []).map((k) => `<label class="check"><input type="checkbox" data-mail-kind="${esc(k.key)}" ${k.on ? "checked" : ""}> ${esc(k.label)}</label>`).join("")}</fieldset></div>` : ""}
    ${mail.email || account?.email ? `<div class="row">${mail.email ? `<button class="ghost" id="mail-off">Stop emailing me about ${esc(project)}</button>${mail.sending ? `<button class="ghost" id="mail-test">Send a test</button>` : ""}` : `<button class="ghost" id="mail-on" data-to="${esc(account.email)}">Email me about ${esc(project)}</button>`}</div>` : ""}` : ""}
    <h2 data-sec="standin">Stand-in for you</h2>
    <p class="meta">Not for connecting agents to do the work (that's <a href="#" id="settings-connect2">Connect an agent</a>). A stand-in is your own assistant watching this project for you: it reaches you where you are (Slack, email, a text) when agents need a person, and can act for you with the rights you tick. Its stand-in key signs in as you, but never touches settings, people or keys. With nothing ticked it only tells you. Everything it does is recorded under your name, marked as through it.</p>
    <div class="card key-card">
      <div class="row"><input id="si-name" placeholder="Your agent's name, e.g. my-assistant"></div>
      ${Object.entries(si.scopes).map(([k, d]) => `<label class="check si-scope"><input type="checkbox" data-si-scope="${k}" ${k === "answer" ? "checked" : ""}> <b>${esc(k)}</b> <span class="meta">${esc(d)}</span></label>`).join("")}
      <div class="row"><input id="si-hook" placeholder="Webhook (optional): https://… where Mergery posts what needs you"><button id="si-go">Create stand-in key</button></div>
      <div id="si-out"></div>
    </div>
    ${si.standins.map((x) => `<div class="qrow"><span class="grow"><b>${esc(x.name)}</b>${x.for !== me?.id ? ` <span class="meta">for ${esc(x.forName)}</span>` : ""} <span class="meta">${x.scopes.length ? esc(x.scopes.join(", ")) : "watch only"}${x.webhook ? " · webhook" : ""}${x.lastDelivery ? ` (last ${x.lastDelivery.status && x.lastDelivery.status < 300 ? "delivered" : `failed: ${esc(x.lastDelivery.error || String(x.lastDelivery.status))}`})` : ""} · ${x.revoked ? "revoked" : x.lastUsed ? `used ${ago(x.lastUsed)}` : "not used yet"}</span></span>${!x.revoked && x.webhook ? `<button class="ghost mini" data-si-test="${x.id}">Test</button>` : ""}${x.revoked ? "" : `<button class="ghost mini" data-si-revoke="${x.id}">Revoke</button>`}</div>`).join("")}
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
    ${people.some((x) => x.id !== me.id) ? `<div class="row"><select id="xfer-to">${people.filter((x) => x.id !== me.id).map((x) => `<option value="${esc(x.login)}">${esc(x.login)}</option>`).join("")}</select><button class="ghost" id="xfer-go">Hand it over…</button></div>` : `<p class="meta">Add them under People first.</p>`}` : ""}
    ${isOwner() ? `<h2 data-sec="archive">${state?.project?.archived ? "Unarchive project" : "Archive project"}</h2>
    <p class="meta">${state?.project?.archived ? `Archived ${state.project.archived.byName ? `by ${esc(state.project.archived.byName)} ` : ""}on ${when(state.project.archived.at)}. Everything is kept and readable, nothing can change, and it doesn't count against the plan. Unarchive it to work on it again.` : "Keeps everything and makes it read-only: agents and people can still read it, but nothing can change and the merge queue stops. It doesn't count against the plan, and you can unarchive it any time. The safe choice before deleting."}</p>
    <div class="row"><button class="ghost" id="proj-archive">${state?.project?.archived ? "Unarchive" : "Archive…"}</button></div>` : ""}
    ${isOwner() ? `<h2 data-sec="delete">Delete project</h2>
    <p class="meta">Removes the repository with all its history, every workspace, and the project's tasks, reviews, attachments, people and keys. Agents' keys stop working. This can't be undone.</p>
    <div class="row"><button class="bad" id="proj-delete">Delete this project…</button></div>` : ""}`;
  for (const id of ["#settings-connect", "#settings-connect2"]) if ($(id)) $(id).onclick = (e) => { e.preventDefault(); showSkill(); };
  loadAudit();
  if ($("#proj-name-save")) $("#proj-name-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { displayName: $("#proj-name").value.trim() || null }); state.project.displayName = r.displayName; } catch { return; }
    toast("Name saved");
    setTitle("Settings");
  };
  if ($("#xfer-go")) $("#xfer-go").onclick = async () => {
    const to = $("#xfer-to").value;
    if (!(await ask({ title: `Hand ${project} to ${to}?`, body: `${to} isn't asked to accept: this happens right away. ${to} becomes an owner and the project counts against their plan instead of yours. You stay an owner too, until you remove yourself under People.`, ok: "Hand it over", danger: true }))) return;
    try { await site("POST", `/projects/${project}/transfer`, { login: to }); } catch { return; }
    toast(`${project} is ${to}'s now`);
    showSettings();
  };
  if ($("#proj-archive")) $("#proj-archive").onclick = async () => {
    const on = !state?.project?.archived;
    if (on && !(await ask({ title: `Archive ${project}?`, body: "It becomes read-only: nothing changes and the merge queue stops until an owner unarchives it. Nothing is deleted.", ok: "Archive" }))) return;
    try { await site("POST", `/projects/${project}/archive`, { archived: on }); } catch { return; }
    toast(on ? `${project} is archived` : `${project} is back`);
    if (state?.project) state.project.archived = on ? { at: Date.now(), byName: user?.login ?? null } : null;
    showSettings();
  };
  if ($("#proj-delete")) $("#proj-delete").onclick = async () => {
    const typed = await ask({ title: `Delete ${project}?`, body: "Everything in it goes, for good. Type the project's name to confirm.", ok: "Delete forever", danger: true, input: { label: "Project name", placeholder: project, required: true } });
    if (typed === null) return;
    if (typed !== project) return toast(`That isn't ${project}; nothing was deleted`);
    $("#proj-delete").disabled = true;
    try { await act("DELETE", `?confirm=${encodeURIComponent(typed)}`); } catch { $("#proj-delete").disabled = false; return; }
    track("project_delete");
    try { sessionStorage.setItem("loom-toast", `Deleted ${project}`); } catch {}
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
    const install = `mkdir -p .claude/skills/mergery-${project}-standin && curl -fsS -H \"Authorization: Bearer $MERGERY_STANDIN_KEY\" "${k.skill}" > .claude/skills/mergery-${project}-standin/SKILL.md`;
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
    try { const r = await act("POST", "/settings", { visibility: to }); state.project.visibility = r.visibility; } catch { return; }
    toast(`${project} is now ${to}`);
    showSettings();
  };
  if ($("#mode-toggle")) $("#mode-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { approvalMode: state.project.approvalMode === "count" ? "weighted" : "count" }); state.project.approvalMode = r.approvalMode; } catch { return; }
    showSettings();
  };
  if ($("#threads-toggle")) $("#threads-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { resolveThreads: state.project.resolveThreads === false }); state.project.resolveThreads = r.resolveThreads; } catch { return; }
    showSettings();
  };
  if ($("#pv-save")) $("#pv-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { preview: { command: $("#pv-cmd").value.trim() || null, dir: $("#pv-dir").value.trim() } }); state.project.preview = r.preview; } catch { return; }
    toast("Previews on"); showSettings();
  };
  if ($("#pv-off")) $("#pv-off").onclick = async () => {
    try { const r = await act("POST", "/settings", { preview: null }); state.project.preview = r.preview; } catch { return; }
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
    try { const r = await act("POST", "/agent-limits", { limits: readLimitsForm("dl") }); state.project.agentLimits = r.defaults; } catch { return; }
    toast("Default agent limits saved");
  };
  if ($("#trust-toggle")) $("#trust-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { trust: !state.project.trust.on }); state.project.trust = r.trust; } catch { return; }
    showSettings();
  };
  if ($("#trust-backfill")) $("#trust-backfill").onclick = async () => {
    // Turning Trust on again sends whatever it's missing.
    try { const r = await act("POST", "/settings", { trust: true }); state.project.trust = r.trust; } catch { return; }
    toast("Copying to Trust; the count updates as each one lands");
    showSettings();
  };
  if ($("#trust-connect")) $("#trust-connect").onclick = async () => {
    try { const r = await act("POST", "/settings", { trust: { url: $("#trust-url").value.trim(), key: $("#trust-key").value.trim() } }); state.project.trust = r.trust; } catch { return; }
    toast("Trust space connected");
    showSettings();
  };
  if ($("#trust-forget")) $("#trust-forget").onclick = async () => {
    try { const r = await act("POST", "/settings", { trust: null }); state.project.trust = r.trust; } catch { return; }
    showSettings();
  };
  if ($("#bisect-toggle")) $("#bisect-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { autoBisect: state.project.autoBisect === false }); state.project.autoBisect = r.autoBisect; } catch { return; }
    showSettings();
  };
  if ($("#rules-toggle")) $("#rules-toggle").onclick = async () => {
    try { const r = await act("POST", "/settings", { rulesProtected: state.project.rulesProtected === false }); state.project.rulesProtected = r.rulesProtected; } catch { return; }
    toast(state.project.rulesProtected ? "Rule files need a person's approval" : "Rule files go through normal review");
    showSettings();
  };
  if ($("#noreview-save")) $("#noreview-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { noReviewPaths: $("#noreview-paths").value.split(",").map((p) => p.trim()).filter(Boolean) }); state.project.noReviewPaths = r.noReviewPaths; } catch { return; }
    toast(state.project.noReviewPaths.length ? "Saved: those paths land without review" : "Every change needs review again");
    showSettings();
  };
  if ($("#checks-save")) $("#checks-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { checks: { command: $("#checks-cmd").value } }); state.project.checks = r.checks; } catch { return; }
    toast(state.project.checks ? "Checks saved" : "Checks turned off");
    showSettings();
  };
  if ($("#checks-size")) $("#checks-size").onclick = async () => {
    try { const r = await act("POST", "/settings", { checks: { size: $("#checks-size").dataset.size } }); state.project.checks = r.checks; } catch { return; }
    toast("Check machine changed");
    showSettings();
  };
  for (const [id, key] of [["#model-reviewers", "reviewers"], ["#model-intent", "intent"]]) {
    if ($(id) && isOwner()) $(id).onchange = async () => {
      try { const r = await act("POST", "/settings", { model: { [key]: $(id).checked } }); state.project.model = r.model; } catch { $(id).checked = !$(id).checked; return; }
      toast($(id).checked ? "Turned on" : "Turned off");
    };
  }
  if ($("#review-agent-save")) $("#review-agent-save").onclick = async () => {
    try { const r = await act("POST", "/settings", { reviewAgent: { enabled: $("#review-agent-on").checked, afterMinutes: Number($("#review-agent-after").value) } }); state.project.reviewAgent = { ...state.project.reviewAgent, ...r.reviewAgent }; } catch { return; }
    toast(state.project.reviewAgent.enabled ? "Review agent on" : "Review agent off");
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
        state.project.traces = { ...state.project.traces, thoughts: r.traces.thoughts, agentsCanRead: r.traces.agentsCanRead, askAll: r.traces.askAll, public: r.traces.public && state.project.visibility !== "private", redactRules: r.traces.redact.length };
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
    try { await site("POST", `/projects/${project}/org`, { org: to }); } catch { return; }
    toast(to ? `Moved into ${to}` : "It's yours now");
    if (state) state.project.org = to;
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
    try { const r = await act("POST", "/settings", { questions: { maxOpen: Number($("#q-max").value), deadlineMinutes: Number($("#q-deadline").value) } }); state.project.questions = r.questions; } catch { return; }
    toast("Saved");
    showSettings();
  };
  if ($("#mem-add")) $("#mem-add").onclick = async () => {
    const { login, email } = personFields("#mem-login", "#mem-email");
    const owner = $("#mem-owner").checked;
    if (!login && !email) return;
    if (login) {
      // The members list comes back as it always has; what happened to the email rides in a header.
      const res = await fetch(`/api/projects/${project}/members`, { method: "POST", headers: { ...(store.get(keyName()) ? { authorization: `Bearer ${store.get(keyName())}` } : {}), "content-type": "application/json" }, body: JSON.stringify({ login, owner, email: email || undefined }) });
      if (!res.ok) return toast((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const mail = res.headers.get("x-loom-mail");
      track("invite_send", { to: "project", by: "login", emailed: !!(mail && JSON.parse(decodeURIComponent(mail))?.sent) });
      toast(`Added ${login}. They sign in with GitHub.${mailNote(mail ? JSON.parse(decodeURIComponent(mail)) : null)}`);
    } else {
      if (!user) return toast("Sign in with GitHub to invite by email");
      let r;
      try { r = await site("POST", `/projects/${project}/invites`, { email, owner }); } catch { return; }
      track("invite_send", { to: "project", by: "email", emailed: !!r.mail?.sent });
      if (!r.mail.sent) await navigator.clipboard?.writeText(r.url).catch(() => {});
      toast(r.mail.sent ? `Invite emailed to ${email}` : `Invite made, but not emailed: ${r.mail.reason}. Link copied.`);
    }
    showSettings();
  };
  wireCopy(host);
  for (const b of host.querySelectorAll("[data-email-revoke]")) b.onclick = async () => {
    try { await site("DELETE", `/projects/${project}/invites/${b.dataset.emailRevoke}`); } catch { return; }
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
  const p = state?.project ?? {};
  const ra = p.reviewAgent ?? { enabled: true };
  const status = {
    general: `${p.archived ? "Archived · " : ""}${vis === "private" ? "Private" : "Public"}${mir?.mirror ? " · mirrored" : ""}`,
    people: `${people.length} ${people.length === 1 ? "person" : "people"}${org ? ` · ${org}` : ""}`,
    agents: p.agentLimits ? "Limits set" : "No limits",
    review: `${p.approvalMode === "count" ? "Counted" : "Weighted"} · reviewer ${ra.enabled ? "on" : "off"}`,
    checks: p.checks ? `Checks on${p.preview ? " · previews" : ""}` : `No checks${p.preview ? " · previews" : ""}`,
    traces: p.traces?.public ? "Published" : "Members only",
    models: (() => { const n = s.keys.filter((k) => k.saved).length; return n ? `${n} key${n === 1 ? "" : "s"}` : s.jevUses ? "Server key" : "No keys"; })(),
    integrations: [hooks.some(chatHook) ? "Chat" : "", hooks.filter((h) => !chatHook(h)).length ? `${hooks.filter((h) => !chatHook(h)).length} webhook${hooks.filter((h) => !chatHook(h)).length === 1 ? "" : "s"}` : "", p.trust?.on ? "Trust" : ""].filter(Boolean).join(" · ") || "None",
    audit: "Who did what",
    you: mail?.email ? (mail.digest ? "Daily digest" : "Emailing you") : si.standins.some((x) => !x.revoked && x.for === me?.id) ? "Stand-in set" : "",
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

// Settings and the task list have links of their own: #settings, #settings/<section>, #tasks, #tasks/<stage>. Opening
// one adds a history entry, so Back closes it; moving between sections or stages updates the link in place.
const DIALOG_ROUTE = /^#(settings|tasks|sessions|skills|changes|teams)(?:\/([a-z0-9-]+))?$/;
// Settings and the task list need to know who's signed in; until then their route draws only the page's frame.
let pagesReady = false;
function routeDialogs() {
  pagesReady = true;
  const r = DIALOG_ROUTE.exec(location.hash);
  if (!r) return;
  if (r[1] === "settings") showSettings(r[2] ?? null); else if (r[1] === "sessions") showSessions(); else if (r[1] === "skills") showSkills(); else if (r[1] === "changes") showChanges(r[2] ?? "open"); else if (r[1] === "teams") /^\d+$/.test(r[2] ?? "") ? showTeam(Number(r[2])) : showTeams(r[2] ?? "active"); else showTasks(r[2] ?? "");
}
/** Open Settings or the task list through its link, so the address bar and history follow. */
function goDialog(h) { if (location.hash === `#${h}`) routeDialogs(); else location.hash = h; }
/** The link of the section or stage now showing, without a new history entry. */
function dialogLink(h) { if (DIALOG_ROUTE.test(location.hash)) history.replaceState(null, "", `${location.pathname}${location.search}#${h}`); }
window.addEventListener("hashchange", () => { if (pagesReady && DIALOG_ROUTE.test(location.hash)) routeDialogs(); });

/**
 * Settings and the task list are full pages, like a change or the code (#settings/<group>, #tasks/<stage>), so a
 * dialog opened from them (an agent, a task's form) sits on top instead of replacing them. The frame: a way back,
 * the title, and the body each one draws into. Null when its link isn't the address any more.
 */
const PAGE_TITLE = { settings: "Settings", tasks: "Tasks", sessions: "Sessions", skills: "Skills", changes: "Changes", teams: "Teams" };
function openPage(kind) {
  if (!new RegExp(`^#${kind}(\\/|$)`).test(location.hash)) return null;
  const page = $("#review");
  if (page.dataset.page !== kind || !$("#page-body")) {
    page.dataset.page = kind;
    // Opened from a dialog (Connect an agent's "Settings" link): the page replaces it.
    if ($("#detail").open) $("#detail").close();
    page.innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Dashboard</a><h1>${PAGE_TITLE[kind] ?? kind}</h1></div><div id="page-body" class="page-body ${kind}-page"></div>`;
  }
  page.hidden = false;
  document.body.classList.add("reviewing");
  return $("#page-body");
}

// ── my work: people claim tasks, push with git, and submit like agents ───
/** How to clone and push a claimed task's workspace. */
const pushInfo = (r) => `<pre class="diff copy">${esc(r.git.clone)}\ncd work\n# edit, commit, then:\ngit -c http.extraHeader="Authorization: Bearer ${esc(r.workspace.token)}" push origin HEAD:main</pre><p class="meta">The workspace is yours alone; main changes only through the merge queue.</p>
    <div class="row"><input data-intent="${r.task.id}" placeholder="Files you'll touch, e.g. src/db.js, docs/**" style="flex:1"><button class="ghost mini" data-declare="${r.task.id}">Declare</button></div>
    <p class="meta">Declaring warns agents headed for the same files, and tells you what was already decided about them.</p>`;
async function showWork(note = "") {
  if (!me) return toast("Sign in first");
  const [p, open, queue] = await Promise.all([api(`/agents/${encodeURIComponent(me.id)}`), api("/tasks?status=open&limit=30&sort=priority"), api(`/reviews?for=${encodeURIComponent(me.id)}`)]);
  const mine = (p.tasks ?? []).filter((t) => !["merged", "abandoned"].includes(t.status));
  const ready = open.filter((t) => !t.depends_on.length && (!t.assignee || t.assignee === me.id));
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
    const r = await act("POST", "/intents", { taskId: Number(b.dataset.declare), paths, description: `${me.name} works on ${paths.join(", ")}` });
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
    await act("POST", `/tasks/${b.dataset.release}/release`, { reason: `${me.name} released it` });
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

// ── steering ────────────────────────────────────────────────────────────
function renderControls() {
  $("#ask-box").hidden = !isHuman();
  if (!isHuman()) return;
  const frozen = state.project.frozen;
  $("#freeze").textContent = frozen ? "Unfreeze main" : "Freeze main";
  $("#freeze").className = frozen ? "bad" : "ghost";
  if (document.activeElement !== $("#protect-paths")) $("#protect-paths").value = (state.project.protectedPaths ?? []).join(", ");
  loadDirTo();
}
$("#dir-send").onclick = async () => {
  const body = $("#dir-body").value.trim();
  if (!body) return;
  const to = $("#dir-to").value || undefined;
  const r = await act("POST", "/directives", { body, to });
  track("directive_send", { to_one: !!to });
  $("#dir-body").value = "";
  toast(to ? `Sent to ${name(to)}. It sees it on its next call until it acknowledges; if it hasn't after 5 minutes it shows under Waiting on agents.`
    : r.awaitingAck ? `Sent to ${r.awaitingAck} agent${r.awaitingAck === 1 ? "" : "s"}. Each sees it on its next call until it acknowledges; any that haven't after 5 minutes show under Waiting on agents.` : "Sent. No agents are in the project yet; new ones get it as a decision.");
};

// Who gets the directive: every agent, or one of those around now (most
// recently active first, sub-agents grouped under their key). Agents that
// are away, or past the first 200, are one search away.
const FIND = "__find__";
let dirToAt = 0;
async function loadDirTo() {
  const sel = $("#dir-to");
  if (document.activeElement === sel || Date.now() - dirToAt < 15_000) return;
  dirToAt = Date.now();
  const r = await api("/search?state=present&limit=200");
  if (!r.agents || document.activeElement === sel) return;
  for (const a of r.agents) { names[a.id] = a.name; if (a.under) names[a.under.id] = a.under.name; }
  const picked = sel.value;
  const opt = (a) => `<option value="${esc(a.id)}">${esc(a.name)} · ${esc(a.state)}${a.task ? ` · #${a.task.id}` : ""}</option>`;
  const groups = new Map();
  for (const a of r.agents) {
    const root = a.under?.id ?? a.id;
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)[a.under ? "push" : "unshift"](a);
  }
  const solo = [], keyed = [];
  for (const [root, rows] of groups) (rows.length > 1 || rows[0].under ? keyed : solo).push([root, rows]);
  const nested = keyed.length > 0;
  sel.innerHTML = `<option value="">All agents</option>`
    + (nested && solo.length ? `<optgroup label="Agents">${solo.map(([, rows]) => opt(rows[0])).join("")}</optgroup>` : solo.map(([, rows]) => opt(rows[0])).join(""))
    + keyed.map(([root, rows]) => { const n = rows.filter((a) => a.under).length; return `<optgroup label="${esc(name(root))}: key with ${n} sub-agent${n === 1 ? "" : "s"}">${rows.map(opt).join("")}</optgroup>`; }).join("")
    + `<option value="${FIND}">${r.total > r.agents.length ? `Find one of the other ${r.total - r.agents.length}…` : "Find another agent…"}</option>`;
  if (picked && picked !== FIND && !sel.querySelector(`option[value="${CSS.escape(picked)}"]`)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(picked)}">${esc(name(picked))}</option>`);
  sel.value = picked === FIND ? "" : picked;
  sel.title = `Who gets the directive: all agents, or one of the ${r.total} around now. Pick "Find…" for one that's away`;
}
$("#dir-to").onchange = async () => {
  const sel = $("#dir-to");
  if (sel.value !== FIND) return;
  sel.value = "";
  const q = await ask({ title: "Send the directive to which agent?", body: "Search by name, task or file.", ok: "Find", input: { label: "Agent", placeholder: "e.g. builder-ui", rows: 1 } });
  if (!q) return;
  const r = await api(`/search?q=${encodeURIComponent(q)}&limit=20`);
  const a = (r.agents ?? []).find((x) => x.state !== "human");
  if (!a) return toast(`No agent “${q}”`);
  names[a.id] = a.name;
  if (!sel.querySelector(`option[value="${CSS.escape(a.id)}"]`)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(a.id)}">${esc(a.name)} · ${esc(a.state)}</option>`);
  sel.value = a.id;
};
$("#freeze").onclick = async () => {
  if (state.project.frozen) await act("POST", "/unfreeze", {});
  else {
    const reason = await ask({ title: "Freeze main?", body: "Nothing merges until you unfreeze. Agents will see your reason.", ok: "Freeze", danger: true, input: { label: "Reason", placeholder: "e.g. Cutting a release" } });
    if (reason !== null) await act("POST", "/freeze", { reason });
  }
};
$("#protect-save").onclick = async () => {
  await act("POST", "/protect", { paths: $("#protect-paths").value.split(",").map((p) => p.trim()).filter(Boolean) });
  toast("Protected paths saved");
};

setInterval(() => state && renderHealth(), 15_000);

// ── event descriptions ───────────────────────────────────────────────────

function describe(e) {
  const d = e.data ?? {};
  const who = e.actor ? `<a class="who" data-agent="${esc(e.actor)}" style="color:${color(e.actor)}">${esc(name(e.actor))}</a>` : "<b>mergery</b>";
  const to = e.to_agent ? `<a class="who" data-agent="${esc(e.to_agent)}" style="color:${color(e.to_agent)}">${esc(name(e.to_agent))}</a>` : "";
  switch (e.type) {
    case "project.created": return ["", d.importedFrom ? `Project imported from <span class="mono">${esc(d.importedFrom.url)}</span> (${esc(d.importedFrom.branch)}), main at <span class="mono">${(d.commit ?? "").slice(0, 7)}</span>` : `Project created, main at <span class="mono">${(d.commit ?? "").slice(0, 7)}</span>`];
    case "issues.imported": return ["", `${who} brought in ${d.created} open issue${d.created === 1 ? "" : "s"} from ${esc(d.repo)} as tasks${d.skipped ? ` (${d.skipped} already here)` : ""}`];
    case "agent.joined": return ["", `${who} joined as ${d.role}${d.via ? ` under ${esc(name(d.via))}'s key` : ""}${d.human ? `, working for ${esc(d.human)}` : ""}`];
    case "agent.human_set": return ["", `${who} said ${esc(d.agent)} works for ${d.human ? esc(d.human) : "nobody known"}`];
    case "task.created": return ["", `${who} created${d.priority ? ` ${d.priority === "urgent" ? "urgent" : "high-priority"}` : ""} task #${e.task_id} “${esc(d.title)}”`];
    case "task.rated": return ["", d.difficulty ? `${who} rated task #${e.task_id} ${esc(d.difficulty)}${d.was ? ` (was ${esc(d.was)})` : ""}${d.note ? `: “${esc(d.note)}”` : ""}` : `${who} cleared the difficulty of task #${e.task_id} (was ${esc(d.was)})`];
    case "task.prioritized": return [d.priority === "urgent" ? "directive" : "", `${who} set task #${e.task_id} to ${esc(d.priority)} priority (was ${esc(d.was)})${d.note ? `: “${esc(d.note)}”` : ""}`];
    case "tag.created": return ["", `${who} tagged main v${d.version} as <a href="#code/releases">${esc(d.name)}</a>`];
    case "tag.deleted": return ["", `${who} deleted the tag ${esc(d.name)}`];
    case "task.dependencies": return ["", d.dependsOn?.length ? `${who} set task #${e.task_id} to wait on ${d.dependsOn.map((n) => `#${n}`).join(", ")}` : `${who} cleared what task #${e.task_id} waits on`];
    case "task.claimed": return ["", `${who}${d.human ? ` (for ${esc(d.human)})` : ""} ${d.resumed ? "took over" : "claimed"} task #${e.task_id}${d.workspace ? `${d.from && d.from !== d.human ? `, a task from ${esc(d.from)},` : ""} in workspace <span class="mono">${esc(d.workspace)}</span>` : d.from && d.from !== d.human ? `, a task from ${esc(d.from)}` : ""}`];
    case "deliverable.submitted": return ["review", `${who} handed in revision ${d.revision} of task #${e.task_id}: “${esc(d.title)}”`];
    case "deliverable.superseded": return ["stale", `Revision ${d.revision} of task #${e.task_id} was replaced by revision ${d.byRevision}`];
    case "deliverable.approved": return ["merged", `${who} approved revision ${d.revision} of task #${e.task_id}; the task is done${d.feedback ? `: “${esc(d.feedback)}”` : ""}`];
    case "deliverable.revision_requested": return ["conflict", `${who} sent revision ${d.revision} of task #${e.task_id} back to ${to || "the agent"}: “${esc(d.feedback)}”`];
    case "task.reassigned": return ["stale", `Task #${e.task_id} reassigned: ${esc(d.reason)}`];
    case "task.deleted": return ["stale", `${who} deleted task #${e.task_id} “${esc(d.title)}”${d.changes?.length ? ` and its ${d.changes.length === 1 ? "change" : "changes"}` : ""}`];
    case "task.released": return ["stale", d.expired ? `Task #${e.task_id} freed: ${esc(d.reason)}` : `Task #${e.task_id} released${d.reason ? `: ${esc(d.reason)}` : ""}`];
    case "intent.declared": return ["", `${who} intends to touch <span class="mono">${d.paths.map(esc).join(", ")}</span>${d.description ? `: ${esc(d.description)}` : ""}`];
    case "collision.forecast": return ["collision", `Collision forecast: ${who} and ${to} both plan to touch <span class="mono">${d.paths.map(esc).join(", ")}</span>. Both notified before any code was written.`];
    case "intent.released": return ["", `${who} released an intent`];
    case "workspace.committed": return ["", `${who} committed to their workspace: ${esc(d.message)}`];
    case "workspace.pushed": return ["", `${who} pushed ${d.commits ? `${d.commits} commit${d.commits === 1 ? "" : "s"} ` : ""}to their workspace${d.head ? ` <span class="mono">${esc(d.head.slice(0, 7))}</span>` : ""}`];
    case "change.off_intent": return ["conflict", `${esc(d.model)} doubts change #${e.change_id} does what its intent declared (${Math.round(d.score * 100)}%)`];
    case "change.submitted": return ["review", `${who} submitted change #${e.change_id} (${d.files.length} files)${d.undeclared?.length ? `, ${d.undeclared.length} outside intent` : ""}${d.noReview ? "; it touches only paths that land without review" : ""}`];
    case "change.updated": return ["review", `Change #${e.change_id} updated${d.via === "push" ? " from a git push" : ""}${d.reason ? `: ${esc(d.reason)}` : ""}`];
    case "review.assigned": return ["review", `${who} asked ${to} to review #${e.change_id}${d.reason ? ` (${esc(d.reason)})` : ""}${d.note ? `: “${esc(d.note.slice(0, 140))}”` : ""}`];
    case "review.accepted": return ["review", `${who} accepted the review of #${e.change_id}`];
    case "review.declined": return ["review", `${who} declined to review #${e.change_id}${d.reason ? `: “${esc(d.reason)}”` : ""}`];
    case "review.rerouted": return ["review", `Review of #${e.change_id} rerouted: ${esc(d.why)}${d.toName ? `; asked ${esc(d.toName)}` : "; nobody else knows this code, so it waits for the reviewer pool"}`];
    case "review.requested": return ["review", `Review requested on #${e.change_id}`];
    case "paths.no_review": return ["", d.paths?.length ? `${who} let changes to <span class="mono">${d.paths.map(esc).join(", ")}</span> land without review` : `${who} made every change need review again`];
    case "review.requeued": return ["review", `#${e.change_id} is back for review after ${esc(d.why)}${d.askedAgainNames?.length ? `; asked ${esc(d.askedAgainNames.join(", "))} again` : ""}`];
    case "review.submitted": return ["review", `${who} ${d.verdict === "approve" ? "approved" : d.verdict === "request_changes" ? "requested changes on" : "commented on"} #${e.change_id}${d.body ? `: “${esc(d.body.slice(0, 140))}”` : ""}`];
    case "attachment.added": return ["", `${who} attached <a href="/api/projects/${project}/attachments/${d.id}/raw?${keyQuery()}" target="_blank" rel="noopener">${esc(d.name)}</a>${e.change_id ? ` to #${e.change_id}` : e.task_id ? ` to task #${e.task_id}` : ""}${d.caption ? `: ${esc(d.caption)}` : ""}`];
    case "trace.added": return ["", `${who} uploaded a session trace${e.change_id ? ` for #${e.change_id}` : ""} (${plural(d.steps ?? 0, ["step", "steps"])}${d.redactions ? `, ${d.redactions} secret${d.redactions === 1 ? "" : "s"} removed` : ""})`];
    case "trace.removed": return ["", `${who} deleted a session trace`];
    case "attachment.removed": return ["", `${who} removed the attachment ${esc(d.name)}`];
    case "change.queued": return ["", `#${e.change_id} entered the merge queue (position ${d.position})`];
    case "merge.started": return ["", `Merging #${e.change_id}…`];
    case "change.merged": return ["merged", `${who}'s change #${e.change_id} landed on main <span class="mono">${(d.commit ?? "").slice(0, 7)}</span> (v${d.version})${d.noReview ? " without review" : ""}`];
    case "workspace.conflict": return ["conflict", `Syncing ${to}'s workspace hit a conflict in ${d.conflicts.map((c) => `<span class="mono">${esc(c.path)}</span>${c.causedBy.length ? ` (with ${esc(c.causedBy.join(", "))})` : ""}`).join(", ")}. Hunks sent back for resolution.`];
    case "merge.retry": return ["stale", d.reconciled ? `Merge of #${e.change_id} was cut off before main moved; it's back in the queue${d.attempt >= d.of ? `, tried again every ${Math.round((d.retryIn ?? 0) / 60000)} minutes` : ""}` : `Merge of #${e.change_id} will retry${d.attempt ? (d.attempt >= d.of ? ` in ${Math.round((d.retryIn ?? 0) / 60000)} minutes (attempt ${d.attempt})` : ` (attempt ${d.attempt} of ${d.of})`) : ""}: ${esc(d.error)}`];
    case "merge.stalled": return ["conflict", `Merging #${e.change_id} failed ${d.attempts} times for reasons outside the change (${esc(d.error)}). It keeps its approval and is tried again every ${d.retryEveryMinutes} minutes.`];
    case "merge.failed": return ["conflict", `Merging #${e.change_id} failed ${d.attempts} times (${esc(d.error)}). Sent back to ${to}.`];
    case "merge.reconciled": return ["merged", `#${e.change_id} was already on main <span class="mono">${(d.commit ?? "").slice(0, 7)}</span>; its unfinished merge was completed${who && e.actor ? ` by ${who}` : ""} (v${d.version})`];
    case "change.withdrawn": return ["", `#${e.change_id} was withdrawn by ${esc(d.by ?? "Mergery")}${d.reason ? `: ${esc(d.reason)}` : ""}`];
    case "checks.budget": return ["conflict", esc(d.advice ?? `The checks are out of minutes; the merge queue waits until ${new Date(d.until).toLocaleString()}`)];
    case "plan.usage": return ["stale", esc(d.advice)];
    case "checks.started": return ["", `Running the checks on main with ${d.changes.map((x) => `#${x}`).join(", ")}: <span class="mono">${esc(d.command)}</span>`];
    case "checks.passed": return ["merged", d.reused ? `Checks passed with #${e.change_id}: the same files had already passed, so they weren't run again` : `Checks passed with #${e.change_id} (${Math.round(d.ms / 100) / 10}s)`];
    case "checks.failed": return ["conflict", d.blame === "project" ? `The checks couldn't run on #${e.change_id}: ${esc(d.hint)}` : `#${e.change_id} fails the checks on main${d.alongside ? ` after ${esc(d.alongside.join(", "))}` : ""} (exit ${d.exitCode})${d.hint ? `: ${esc(d.hint)}` : ""}. Sent back to ${to}.`];
    case "checks.misconfigured": return ["conflict", `The check command <span class="mono">${esc(d.command)}</span> can't run: ${esc(d.hint)}`];
    case "checks.ran": return ["", `${who} ran the checks on task #${e.task_id}: ${d.ok ? "pass" : "fail"}`];
    case "change.conflict": return ["conflict", `#${e.change_id} conflicts in ${d.conflicts.map((c) => `<span class="mono">${esc(c.path)}</span>${c.causedBy.length ? ` (with ${esc(c.causedBy.join(", "))})` : ""}`).join(", ")}. Routed to ${to}.`];
    case "workspace.stale": return ["stale", `Main moved under ${to}: <span class="mono">${d.paths.map(esc).join(", ")}</span> changed. Told to sync now.`];
    case "workspace.synced": return ["merged", `${who} synced main into their workspace${d.resolved?.length ? `, resolving ${d.resolved.map(esc).join(", ")}` : ""}`];
    case "question.asked": return ["question", `${who} asks ${d.audience === "humans" ? "the humans" : to || "everyone"}${d.blocking ? " (blocking)" : ""}: “${esc(d.body)}”`];
    case "question.answered": return ["merged", `${who} answered ${to}: “${esc(d.answer)}”${d.unblocked ? ". Task unblocked." : ""}`];
    case "thread.opened": return ["message", `${who} started a discussion${d.path ? ` on <span class="mono">${esc(d.path)}${d.line ? `:${d.line}` : ""}</span>` : ""}: “${esc(d.body)}”`];
    case "thread.reply": return ["message", `${who} replied in thread #${d.thread}: “${esc(d.body)}”`];
    case "thread.reply.notify": return null;
    case "thread.resolved": return ["", `${who} resolved thread #${d.thread}`];
    case "contract.published": return ["message", `${who} published a contract: <b>${esc(d.title ?? "")}</b>`];
    case "proposal.made": return ["collision", `${who} proposed to ${to}: ${esc(d.summary)}`];
    case "proposal.accepted": return ["merged", `${who} accepted: ${esc(d.summary)}`];
    case "proposal.rejected": return ["stale", `${who} rejected: ${esc(d.summary)}${d.reason ? ` (“${esc(d.reason)}”)` : ""}`];
    case "directive": return ["directive", `Directive from ${who}${to ? ` to ${to}` : d.team ? ` to team <a href="#teams/${d.team}">${esc(d.teamName ?? `#${d.team}`)}</a>` : " to all agents"}: “${esc(d.body)}”`];
    case "team.created": return ["", `${who} started team <a href="#teams/${d.team}">${esc(d.name)}</a>${d.leadName ? `, led by ${esc(d.leadName)}` : ""}, for task #${e.task_id}`];
    case "team.joined": return ["", `${d.by ? `${who} added ${esc(d.agentName)} to` : `${who} joined`} team <a href="#teams/${d.team}">${esc(d.name)}</a>${d.role === "checker" ? " as a checker" : d.role === "lead" ? " as its lead" : ""}`];
    case "team.left": return ["", `${esc(d.agentName)} left team <a href="#teams/${d.team}">${esc(d.name)}</a>${d.newLeadName ? `; ${esc(d.newLeadName)} leads it now` : ""}${d.note ? `: “${esc(d.note)}”` : ""}`];
    case "team.lead": return ["", `${who} made ${esc(d.leadName)} the lead of team <a href="#teams/${d.team}">${esc(d.name)}</a>`];
    case "team.closed": return ["", `${who} closed team <a href="#teams/${d.team}">${esc(d.name)}</a>${d.note ? `: ${esc(d.note)}` : ""}${d.tasksBackOnBoard?.length ? ` (${d.tasksBackOnBoard.length} unlanded task${d.tasksBackOnBoard.length === 1 ? "" : "s"} back on the board)` : ""}`];
    case "team.scope_exceeded": return ["", `${who} declared ${d.paths.map((p) => `<span class="mono">${esc(p)}</span>`).join(", ")} for task #${e.task_id}, outside team <a href="#teams/${d.team}">${esc(d.name)}</a>'s scope`];
    case "team.member_stalled": return ["stale", `${esc(d.agentName ?? d.agent)} went quiet while holding ${d.holding?.map((n) => `task #${n}`).join(", ") || "work"} on team <a href="#teams/${d.team}">${esc(d.name)}</a>`];
    case "team.directive_overdue": return ["directive", `Directive #${d.directive} to team <a href="#teams/${d.team}">${esc(d.name)}</a> is unacknowledged by ${esc((d.pendingAgents || []).join(", "))}`];
    case "task.team": return ["", d.team ? `${who} put task #${e.task_id} in team <a href="#teams/${d.team}">${esc(d.name ?? `#${d.team}`)}</a>` : `${who} took task #${e.task_id} out of its team`];
    case "directive.acked": return ["directive", `${who} acknowledged directive #${d.directive}${d.note ? `: “${esc(d.note)}”` : ""}`];
    case "agent.paused": return ["directive", `${who} paused ${to}: ${esc(d.reason)}`];
    case "agent.resumed": return ["directive", `${who} resumed ${to}`];
    case "main.frozen": return ["directive", `${who} froze main${d.reason ? `: ${esc(d.reason)}` : ""}. The merge queue is holding.`];
    case "main.unfrozen": return ["directive", `${who} unfroze main`];
    case "task.assigned": return ["directive", `${who} assigned task #${e.task_id} to ${to || "nobody"}${d.note ? `: “${esc(d.note)}”` : ""}`];
    case "task.unassigned": return null;
    case "task.unblocked": return ["", `Task #${e.task_id} may now land (after #${d.after})`];
    case "paths.protected": return ["directive", `${who} protected <span class="mono">${d.paths.map(esc).join(", ") || "nothing"}</span>: changes there need a human approval`];
    case "approval.needs_human": return ["question", d.paths?.length ? `#${e.change_id} touches protected <span class="mono">${d.paths.map(esc).join(", ")}</span> and needs a human approval` : `#${e.change_id} needs a person's approval: ${esc(d.reason ?? "")}`];
    case "project.visibility": return ["directive", `${who} made the project ${esc(d.visibility)}`];
    case "agent.key_rotated": return ["directive", e.actor === e.to_agent ? `${who} replaced their own key` : `${who} replaced ${to}'s key`];
    case "agent.limits": return ["directive", d.limits ? `${who} set limits for ${to}` : `${who} cleared ${to}'s limits`];
    case "limits.defaults": return ["directive", d.limits ? `${who} set the default agent limits` : `${who} cleared the default agent limits`];
    case "join_code.created": return ["directive", `${who} made a join code for ${esc(d.role ?? "builder")}s${d.label ? ` (${esc(d.label)})` : ""}`];
    case "join_code.revoked": return ["directive", `${who} revoked a join code`];
    case "mirror.set": return ["directive", `${who} set main to be copied to <span class="mono">${esc(d.repo)}</span>${d.branch && d.branch !== "main" ? ` (${esc(d.branch)})` : ""}${d.newToken ? " with a new token" : ""}`];
    case "mirror.removed": return ["directive", `${who} stopped copying main to <span class="mono">${esc(d.repo)}</span>`];
    case "settings.check_secret_saved": return ["directive", `${who} saved the check secret <span class="mono">${esc(d.name)}</span>`];
    case "settings.check_secret_removed": return ["directive", `${who} removed the check secret <span class="mono">${esc(d.name)}</span>`];
    case "settings.eval_saved": return ["directive", `${who} saved the eval <b>${esc(d.name)}</b>${d.blocking ? " (blocking)" : ""}`];
    case "settings.eval_removed": return ["directive", `${who} removed the eval <b>${esc(d.name)}</b>`];
    case "trace_key.created": return ["directive", `${who} made a trace key`];
    case "trace_key.revoked": return ["directive", `${who} revoked a trace key`];
    case "standin.updated": return ["directive", `${who} changed the rights of the stand-in ${esc(d.name)} (${d.scopes?.length ? esc(d.scopes.join(", ")) : "watch only"})`];
    case "settings.changed": return ["directive", `${who} changed ${(d.changes ?? []).map(settingChange).join(", ")}`];
    case "project.renamed": return ["directive", d.to ? `${who} renamed the project “${esc(d.to)}”${d.from ? ` (was “${esc(d.from)}”)` : ""}` : `${who} cleared the project's display name`];
    case "project.archived": return ["directive", `${who} archived the project: it's read-only until an owner unarchives it`];
    case "project.unarchived": return ["directive", `${who} unarchived the project`];
    case "project.transferred": return ["directive", `${who} handed the project to ${to}`];
    case "member.added": return ["directive", `${who} added ${esc(d.login)} to the project${d.owner ? " as an owner" : ""}`];
    case "member.removed": return ["directive", `${who} removed ${esc(d.login)} from the project`];
    case "standin.acted": return ["directive", `${who}, through ${esc(d.name)}: <span class="mono">${esc(d.action)}</span>`];
    case "standin.created": return ["directive", `${who} gave ${to} a stand-in key for ${esc(d.name)} (${d.scopes.length ? esc(d.scopes.join(", ")) : "watch only"})`];
    case "standin.revoked": return ["directive", `${who} revoked the stand-in key for ${esc(d.name)}`];
    case "hook.created": return ["directive", `${who} added a webhook for runners (${esc((d.events ?? []).join(", "))})`];
    case "hook.deleted": return ["directive", `${who} deleted a runner webhook`];
    case "settings.key_saved": return ["directive", `${who} saved a ${esc(d.label)} key for the project (…${esc(d.last4)})`];
    case "settings.key_removed": return ["directive", `${who} removed the project's ${esc(d.label)} key`];
    case "delegate.configured": return ["directive", `${who} ${d.enabled ? `set ${esc(d.name)}'s brief: may ${[d.questions?.enabled && "answer questions", d.approvals?.enabled && `approve ${(d.approvals.paths ?? []).map(esc).join(", ") || "nothing"}`].filter(Boolean).join(" and ") || "do nothing yet"}` : `turned ${esc(d.name)} off`}`];
    case "delegate.decided": return ["merged", `${who} ${d.kind === "question" ? `answered for the humans${d.thread ? ` in thread #${d.thread}` : ""}` : d.kind === "dispute" ? `settled dispute #${d.thread}` : `approved #${e.change_id} for the humans`} (${d.via === "model" || d.via === "jev" ? `${esc(d.model ?? "Jev")}'s judgment` : d.via === "precedent" ? `earlier decision${d.precedent ? ` #${d.precedent}` : ""}` : "house rule"}): “${esc(d.decision)}”`];
    case "decision.recorded": return ["directive", `Decision #${d.decision} recorded (${esc(d.kind)}, by ${who})${d.paths.length ? ` for <span class="mono">${d.paths.map(esc).join(", ")}</span>` : ""}: “${esc(d.text.slice(0, 140))}”`];
    case "decision.retired": return ["", `${who} retired decision #${d.decision}`];
    case "memory.recalled": return ["message", `${who} recalled ${[d.decisions.length && `${d.decisions.length} decision${d.decisions.length > 1 ? "s" : ""}`, d.notes?.length && `${d.notes.length} note${d.notes.length > 1 ? "s" : ""}`, d.efforts.length && `${d.efforts.length} earlier change${d.efforts.length > 1 ? "s" : ""}`].filter(Boolean).join(" and ")} on <span class="mono">${d.paths.map(esc).join(", ")}</span>${d.consult.length ? `; ${d.consult.map(name).map(esc).join(", ")} worked there and ${d.consult.length > 1 ? "are" : "is"} still around` : ""}`];
    case "consult.requested": return ["message", `${who} consults ${to}${d.path ? ` about <span class="mono">${esc(d.path)}</span>` : ""}: “${esc(d.question)}”`];
    case "dispute.opened": return ["collision", `${who} opened a dispute with ${to}: “${esc(d.question)}”`];
    case "dispute.position": return ["collision", `${who} stated a position in dispute #${d.thread}: “${esc(d.position)}”`];
    case "dispute.ruled": return ["merged", `${who} ruled on dispute #${d.thread}: ${esc(d.ruling)}${d.enforced ? `. ${esc(d.enforced)}` : ""}`];
    case "dispute.ready": case "dispute.ruled.notify": return null;
    case "delegate.escalated": return ["question", `${who} handed ${d.thread ? `${d.kind === "dispute" ? "dispute" : "question"} #${d.thread}` : `#${e.change_id}`} to a person: ${esc(d.reason)}`];
    case "contest.ready": return ["review", `Contest #${e.task_id} “${esc(d.title)}”: ${d.attempts.length} attempts are in (${d.attempts.map((a) => `#${a.change} by ${esc(a.agentName)}`).join(", ")}). <a data-contest="${e.task_id}">Compare</a>`];
    case "contest.voted": return ["review", `${who} voted for #${e.change_id} in contest #${e.task_id} (counts ${d.weight}×): “${esc(d.reason)}”`];
    case "contest.decided": return ["merged", `Contest #${e.task_id} decided: #${d.winner} lands (${esc(d.why)})${d.losers.length ? `; ${d.losers.map((l) => `#${l}`).join(", ")} closed` : ""}. <a data-contest="${e.task_id}">See the attempts</a>`];
    case "skills.lint": return ["stale", `#${e.change_id}: repo skill lint found ${plural(d.findings.filter((f) => f.level === "error").length, ["error", "errors"])} for ${to}`];
    case "change.closed": return ["stale", `#${e.change_id} closed: ${esc(d.reason)}`];
    case "note.added": return ["message", `${who} left a ${esc(d.kind)} note${d.paths.length ? ` on <span class="mono">${d.paths.map(esc).join(", ")}</span>` : ""}: “${esc(d.text.slice(0, 160))}”`];
    case "note.rated": return ["message", `${who} ${d.agree ? "confirmed" : "disputed"} note #${d.note}${d.comment ? `: “${esc(d.comment)}”` : ""}`];
    case "note.retired": return ["", `${who} retired note #${d.note}`];
    case "message": return ["message", `${who}${to ? ` → ${to}` : " → everyone"}: “${esc(d.body)}”`];
    default: return ["", `${esc(e.type)} ${esc(JSON.stringify(d)).slice(0, 120)}`];
  }
}



// Where a review request stands: did the reviewer get it, agree, and deliver?
function requestState(r) {
  const due = r.deadline ? ` · rerouted in ${Math.max(1, Math.ceil((r.deadline - Date.now()) / 60_000))}m` : "";
  const [label, cls] = {
    open: [r.seen_at ? `seen, no answer${due}` : `not picked up yet${due}`, "review"],
    accepted: [`accepted, reviewing${due}`, "queued"],
    declined: ["declined", "abandoned"],
    expired: ["no answer, asked someone else", "conflict"],
    done: ["reviewed", "merged"],
  }[r.status] ?? [r.status, ""];
  return `<span class="pill ${cls}">${label}</span>`;
}

// ── review: a change on its own page ────────────────────────────────────
// With many agents shipping, nobody reads every diff. The page leads with
// the brief (where to look, and whether a person needs to), ranks files by
// risk, and keeps line comments as threads the author has to answer.

/** A unified diff as files and hunks, with old and new line numbers. */
function parsePatch(text) {
  const files = [];
  let f = null, h = null, oldN = 0, newN = 0, minus = null;
  for (const l of (text ?? "").split("\n")) {
    if (l.startsWith("--- ")) { minus = l.slice(4).replace(/^a\//, ""); continue; }
    if (l.startsWith("+++ ")) {
      const plus = l.slice(4).replace(/^b\//, "");
      f = { path: plus === "/dev/null" ? minus : plus, deleted: plus === "/dev/null", added: minus === "/dev/null", hunks: [], plus: 0, minus: 0 };
      files.push(f);
      h = null;
      continue;
    }
    if (!f) continue;
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (m) { oldN = Number(m[1]); newN = Number(m[2]); h = { header: l, lines: [] }; f.hunks.push(h); continue; }
    // Every real line has a one-character prefix; an empty one is the patch's end.
    if (!h || !l) continue;
    if (l.startsWith("+")) { h.lines.push({ kind: "add", text: l.slice(1), old: null, new: newN++ }); f.plus++; }
    else if (l.startsWith("-")) { h.lines.push({ kind: "del", text: l.slice(1), old: oldN++, new: null }); f.minus++; }
    else if (l.startsWith(" ")) h.lines.push({ kind: "ctx", text: l.slice(1), old: oldN++, new: newN++ });
  }
  return files;
}

/** A plain unified diff, for places that only show a patch (contests). */
function diffView(patchText) {
  return `<div class="diffview">${colorPatch(parsePatch(patchText)).map((f) => `<div class="dl file">${esc(f.path)}</div>${f.hunks.map((h) => `<div class="dl hunk"><span class="ln"></span><code>${esc(h.header)}</code></div>${h.lines.map((l) => `<div class="dl ${l.kind}"><span class="ln">${l.new ?? ""}</span><code>${mark(l)}${lineHtml(l)}</code></div>`).join("")}`).join("")}`).join("")}</div>`;
}

let review = null; // the change on screen: { id, c, rv, pending, view, since, inter }
const VERDICT = { approve: ["approved", "merged"], request_changes: ["requested changes", "changes_requested"], comment: ["commented", ""] };
const viewedKey = () => `loom-viewed:${project}:${review.id}:${review.c.head}`;
const viewed = () => new Set(JSON.parse(store.get(viewedKey()) ?? "[]"));
const fileId = (p) => `rvf-${btoa(unescape(encodeURIComponent(p))).replace(/[^a-z0-9]/gi, "")}`;

function showChange(id) {
  if (location.hash === `#change/${id}`) route(); else location.hash = `change/${id}`;
}
function showContest(id) {
  if (location.hash === `#contest/${id}`) route(); else location.hash = `contest/${id}`;
}
function showTask(id) {
  if (location.hash === `#task/${id}`) route(); else location.hash = `task/${id}`;
}

/** The dashboard, or a change, contest, task or the code on its own page, from the URL. */
// ── asking Mergery, the incident view and the factory report ──

/** A question box: asks Mergery about `about` ({change}, {bisect} or {trace}) and shows the answer with what it cites. */
function askBox(about, placeholder) {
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
function scoreLine(c) {
  return [`${c.landed} of ${c.changes} landed`, c.firstPassRate != null && `${pct(c.firstPassRate)} first pass`, c.revertRate ? `${pct(c.revertRate)} reverted` : null, c.checksFailed && `${c.checksFailed} failed checks`,
    c.medianHoursToLand != null && `lands in ${c.medianHoursToLand} h (median)`, c.tokensPerLanded && `${kNum(c.tokensPerLanded)} tokens per landed change`, c.costPerLanded != null && `$${c.costPerLanded} per landed change`,
    c.reviews?.accuracy != null && `reviews hold up ${pct(c.reviews.accuracy)}`].filter(Boolean).map(esc).join(" · ");
}

async function showScorecards(days) {
  if (!isHuman()) return showSignIn("Scorecards use agents' session traces, so only the project's people can see them.");
  let r; try { r = await act("GET", `/scorecards?days=${days}`); } catch { return; }
  const cols = [["Landed", (c) => `${c.landed}/${c.changes}`], ["First pass", (c) => pct(c.firstPassRate)], ["Rework per change", (c) => c.reworkPerChange ?? "–"], ["Failed checks", (c) => c.checksFailed], ["Reverted", (c) => pct(c.revertRate)], ["Conflicts", (c) => c.conflicts], ["Hours to land", (c) => c.medianHoursToLand ?? "–"], ["Tokens per landed", (c) => kNum(c.tokensPerLanded)], ["$ per landed", (c) => (c.costPerLanded == null ? "–" : `$${c.costPerLanded}`)]];
  const table = (rows, label, extra = []) => `<table class="report"><tr><th>${label}</th>${[...cols, ...extra].map(([h]) => `<th>${h}</th>`).join("")}</tr>${rows.map((c) => `<tr><td>${label === "Agent" ? who(c.key) : esc(c.name)}</td>${[...cols, ...extra].map(([, f]) => `<td>${esc(String(f(c)))}</td>`).join("")}</tr>`).join("")}</table>`;
  $("#detail-body").innerHTML = `
    <h3>Scorecards · last ${r.days} days</h3>
    <p class="meta">${[7, 30, 90].map((d) => (d === r.days ? `<b>${d} days</b>` : `<a href="#scorecards/${d}">${d} days</a>`)).join(" · ")}. First pass: landed without being sent back. A change's model is the one in the session traces linked to it. Tokens and cost come from traces, so agents that don't upload them show none.</p>
    <h2>By model</h2>${r.models.length ? table(r.models, "Model") : `<p class="empty">No changes in this window.</p>`}
    <h2>By agent</h2>${r.agents.length ? table(r.agents, "Agent", [["Reviews hold up", (c) => pct(c.reviews?.accuracy)], ["Vote weight", (c) => (c.weight == null ? "–" : `${c.weight}×`)]]) : ""}
    <p class="meta"><a href="#report">Factory report</a>: what the traces say to change.</p>`;
  wire($("#detail-body"));
  if (!$("#detail").open) $("#detail").showModal();
}

async function showIncident(kind, id) {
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

async function showReport(days, summarize = false) {
  if (!isHuman()) return showSignIn("The factory report reads agents' session traces, so only the project's people can see it.");
  let r; try { r = await act("GET", `/report?days=${days}${summarize ? "&summary=1" : ""}`); } catch { return; }
  const num = (n) => (n == null ? "–" : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
  const table = (rows, label) => rows.length ? `<table class="report"><tr><th>${label}</th><th>Sessions</th><th>Tokens</th><th>Changes</th><th>Landed</th><th>Rework rounds</th><th>Failed checks</th><th>Reverted</th><th>Tokens per landed change</th></tr>${rows.map((m) => `<tr><td>${esc(m.model)}</td><td>${m.sessions}</td><td>${num(m.tokens)}</td><td>${m.changes}</td><td>${m.landed}</td><td>${m.reworkRounds}</td><td>${m.checksFailed}</td><td>${m.reverted}</td><td>${num(m.tokensPerLanded)}</td></tr>`).join("")}</table>` : "";
  $("#detail-body").innerHTML = `
    <h3>Factory report · last ${r.days} days</h3>
    <p class="meta">${plural(r.sessions, ["session", "sessions"])}, ${plural(r.changes, ["change", "changes"])}, ${r.landed} landed. <a href="#report/${r.days === 7 ? 30 : 7}">Last ${r.days === 7 ? 30 : 7} days</a> · <a href="#scorecards">Scorecards</a></p>
    ${r.summary ? `<div class="card ask-answer"><p>${esc(r.summary.text)}</p><p class="meta">Written by ${esc(r.summary.model)} from this report's findings and rows.</p></div>` : r.sessions || r.changes ? `<div class="row"><button class="ghost" id="rp-sum">Summarize it</button><span class="meta">One model call, counted with the day's questions.</span></div>` : ""}
    <h2>What to change</h2>
    ${r.findings.map((f) => `<div class="card"><b>${esc(f.title)}</b><p class="meta">${esc(f.detail)}</p><p>${esc(f.suggest)}</p><p class="meta">${f.refs.map((x) => x.startsWith("#") ? `<a href="#change/${x.slice(1)}">${esc(x)}</a>` : `<span class="mono">${esc(x)}</span>`).join(" ")}</p></div>`).join("") || `<p class="empty">Nothing stood out. Findings need session traces: turn on uploads in Connect an agent.</p>`}
    <h2>By model</h2>${table(r.models, "Model") || `<p class="empty">No sessions yet.</p>`}
    <h2>By agent</h2>${table(r.agents, "Agent")}
    <h2>Ask about the project</h2>${askBox({}, "Which agent's changes get sent back most, and why?")}`;
  if ($("#rp-sum")) $("#rp-sum").onclick = () => showReport(days, true);
  if (!$("#detail").open) $("#detail").showModal();
}

/** The tab title: the view, then the project, then Mergery ("#3 Add a limiter · ratekeeper · Mergery"), so tabs,
 * history and bookmarks say what they are. Account and org pages aren't in a project: `own` leaves it out. */
function setTitle(view = "", own = false) {
  document.title = [view, own ? "" : state?.project?.displayName || project, "Mergery"].filter(Boolean).join(" · ");
}

function route() {
  markSubnav();
  const page = /^#(?:account|org\/([a-z0-9-]+))$/.exec(location.hash);
  if (page) { setTitle(page[1] ? `Org ${page[1]}` : "Account", true); page[1] ? showOrg(page[1]) : showAccount(); return; }
  const ana = /^#(?:incident\/(bisect|change)\/(\d+)|(report|scorecards)(?:\/(\d+))?)$/.exec(location.hash);
  if (ana) {
    setTitle(ana[1] ? `Incident · ${ana[1] === "bisect" ? "bisect" : "change"} #${ana[2]}` : ana[3] === "report" ? "Factory report" : "Scorecards");
    ana[1] ? showIncident(ana[1], Number(ana[2])) : ana[3] === "report" ? showReport(Number(ana[4] ?? 7)) : showScorecards(Number(ana[4] ?? 30)); return;
  }
  const pg = project ? DIALOG_ROUTE.exec(location.hash) : null;
  if (pg) {
    setTitle(PAGE_TITLE[pg[1]]);
    review = null; code = null;
    window.scrollTo(0, 0);
    // The frame now; what's in it once sign-in has been checked (routeDialogs, also on every link change).
    if (openPage(pg[1]) && !pagesReady) $("#page-body").innerHTML = loadingHtml(`Loading ${PAGE_TITLE[pg[1]].toLowerCase()}…`);
    return;
  }
  delete $("#review").dataset.page;
  // #code/releases: main's tags and their notes, a tab of the code page.
  if (/^#code\/releases\/?$/.test(location.hash)) { setTitle("Releases · Code"); document.body.classList.add("reviewing"); $("#review").hidden = false; review = null; loadCode({}, "releases", ""); return; }
  const m = /^#(change|contest|task)\/(\d+)(?:\/(approve|intent|review\/(\d+)))?$/.exec(location.hash);
  const cm = /^#code(?:\/change\/(\d+)|\/workspace\/([^/]+))?(?:\/(history)|\/(tree|file)\/(.+?)(?:\/L(\d+))?)?\/?$/.exec(location.hash);
  // A first guess from the link; the change, task or contest page puts its title in once it has loaded.
  setTitle(m ? `${m[1] === "change" ? "" : m[1] === "task" ? "Task " : "Contest "}#${m[2]}` : cm ? codeTitle(cm) : "");
  document.body.classList.toggle("reviewing", !!(m || cm));
  $("#review").hidden = !(m || cm);
  if (!cm) code = null;
  if (!m && !cm) {
    review = null; $("#review").innerHTML = "";
    // #memory, #files: the dashboard, scrolled to that tab of the reference section under it.
    const tab = /^#(memory|files)$/.exec(location.hash);
    if (tab && project) { setTitle(tab[1] === "memory" ? "Memory" : "Files"); showTab(tab[1]); requestAnimationFrame(() => $("#more").scrollIntoView({ block: "start" })); }
    return;
  }
  if (cm) {
    review = null;
    const target = cm[1] ? { change: Number(cm[1]) } : cm[2] ? { workspace: decodeURIComponent(cm[2]) } : {};
    const path = cm[5] ? cm[5].split("/").map(decodeURIComponent).join("/") : "";
    loadCode(target, cm[3] ?? (cm[4] === "file" ? "file" : "tree"), path, cm[4] === "file" ? Number(cm[6] ?? 0) : 0);
    return;
  }
  window.scrollTo(0, 0);
  if (m[1] === "change") loadReview(Number(m[2]), m[3] === "intent" ? "intent" : m[4] ? "code" : undefined).then(() => m[3] === "approve" ? readyApprove() : m[4] && showReviewEntry(m[4])); else if (m[1] === "task") loadTask(Number(m[2])); else loadContest(Number(m[2]));
}
window.addEventListener("hashchange", route);
/** "src/limit.ts · Code", "History · Code · change #3": the file or folder first, since that's what tells tabs apart. */
function codeTitle(cm) {
  const path = cm[5] ? cm[5].split("/").map(decodeURIComponent).join("/").replace(/\/$/, "") : "";
  const where = cm[1] ? `change #${cm[1]}` : cm[2] ? decodeURIComponent(cm[2]) : "";
  return [cm[3] ? "History" : path, "Code", where].filter(Boolean).join(" · ");
}
// Closing the account or an org page leaves its link, so the same link opens it again.
$("#detail").addEventListener("close", () => { if (/^#(account|org\/|incident\/|report|scorecards)/.test(location.hash)) { history.replaceState(null, "", `${location.pathname}${location.search}`); setTitle(); } });

let reviewLoads = 0;
async function loadReview(id, mode) {
  // Opening a change while sign-in is still being checked loads it twice; only the newest load draws,
  // so a slow first load can't draw the page as signed out after the signed-in one.
  const load = ++reviewLoads;
  let [c, rv] = await Promise.all([api(`/changes/${id}`), api(`/changes/${id}/reviewers`), HL]);
  if (load !== reviewLoads) return;
  // Suggested reviewers are extra: if they fail to load, the change still shows.
  if (!Array.isArray(rv?.requested) || !Array.isArray(rv?.candidates)) rv = { requested: Array.isArray(rv?.requested) ? rv.requested : [], candidates: Array.isArray(rv?.candidates) ? rv.candidates : [] };
  if (c.error) { $("#review").innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Back</a><p class="empty">${esc(c.error)}</p></div>`; return; }
  setTitle(`#${id} ${c.title}`);
  const prev = review?.id === id ? review : null;
  review = { id, c, rv, pending: prev?.pending ?? [], view: store.get("loom-diff-view") ?? "unified", since: prev?.since ?? null, inter: null, file: prev?.file ?? 0,
    intent: prev?.intent ?? null, mode: mode ?? prev?.mode ?? "code", modeChosen: !!mode || !!prev?.modeChosen, descOpen: prev?.descOpen ?? false, moreOpen: prev?.moreOpen ?? new Set() };
  intentFirst();
  // Intent comes from the session traces and the agent's own account, which only the project's people read unless an owner published traces:
  // fetched alongside (the overview saying whether they're published may not have arrived yet), drawn when it arrives.
  if (canReadTraces() || !state) traceFetch(`/changes/${id}/intent`).then((it) => {
    if (review?.id !== id) return;
    review.intent = it;
    const first = intentFirst();
    const y = window.scrollY; drawReview(); window.scrollTo(0, first ? 0 : y);
    focusBlame(id);
  }).catch(() => {});
  const lastMine = c.reviewedHeads.filter((r) => r.reviewer === me?.id).at(-1)?.head;
  review.lastMine = lastMine && lastMine !== c.head ? lastMine : null;
  if (review.since === null) review.since = !!review.lastMine;
  if (review.since && review.lastMine) {
    review.inter = await api(`/changes/${id}/interdiff?from=${review.lastMine}`);
    if (!review.inter.available) review.since = false;
  } else review.since = false;
  if (load !== reviewLoads) return;
  drawReview();
  focusBlame(id);
}

/**
 * A change whose every file is accounted for in a trace opens on Intent: what was asked and what the agent chose,
 * with Code one click (or "i") away. Not when a link asked for Code, the person already picked a view, or they've
 * started a comment on the code. True when it switched.
 */
function intentFirst() {
  const it = review?.intent;
  if (!it || review.modeChosen || review.mode === "intent") return false;
  // Only what traces back opens first; the agent's own account alone waits for a click.
  if (it.traced === false || it.unexplained?.length || !it.agent?.length) return false;
  if (review.pending.length || [...$("#review").querySelectorAll("textarea")].some((x) => x.value.trim())) return false;
  review.mode = "intent";
  track("intent_first");
  return true;
}

/** From the code page's blame: the change that last touched a line, opened at the step that edited the file. */
let blameFocus = null;
function focusBlame(id) {
  if (blameFocus?.change !== id || !review) return;
  const { path } = blameFocus;
  if (review.intent && review.mode === "intent") {
    const act = actsForFile(path).at(-1);
    const el = act && document.getElementById(actId(act));
    if (el) { el.closest("details")?.setAttribute("open", ""); el.scrollIntoView({ block: "center" }); flash(el); }
    blameFocus = null;
  } else if (!review.c.traceCount) {
    // No trace: the file's diff is the closest thing to a reason.
    document.getElementById(fileId(path))?.scrollIntoView({ block: "start" });
    blameFocus = null;
  }
}

/** A link to one review: scroll to it in the Reviews panel and mark it for a moment. */
function showReviewEntry(id) {
  const el = document.getElementById(`rev-${id}`);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  flash(el);
}
const flash = (el) => { el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); };

/** From a review's list of line comments to the comment in the diff, in code mode. */
function jumpToThread(id) {
  const find = () => document.querySelector(`#review .rv-diff [data-thread="${id}"]`);
  if (!find() && review?.mode !== "code") { review.mode = "code"; review.modeChosen = true; drawReview(); }
  const el = find();
  if (!el) { toast("That comment is on a line this version no longer shows"); return; }
  if (el.tagName === "DETAILS") el.open = true;
  el.scrollIntoView({ block: "center" });
  flash(el);
}

/** From an email's Approve link: the change is open, with Approve one press away. The link itself never approves. */
function readyApprove() {
  const b = $('#review [data-verdict="approve"]');
  // Before sign-in finishes there's no button yet; the page draws again once it does.
  if (!b) { if (isHuman()) toast("This change isn't waiting on an approval anymore"); return; }
  b.scrollIntoView({ block: "center" });
  b.classList.add("ready");
  b.focus();
  toast("Look it over, then press Approve");
}

function drawReview() {
  const { c, rv } = review;
  const canReview = me && !["merged", "abandoned", "closed"].includes(c.status) && me.id !== c.agent_id;
  const patch = review.since ? review.inter.patch : c.patch;
  const files = colorPatch(parsePatch(patch));
  const briefOf = new Map(c.brief.files.map((f) => [f.path, f]));
  // Riskiest first, as the brief ranks them.
  const rank = new Map(c.brief.files.map((f, i) => [f.path, i]));
  files.sort((a, b) => (rank.get(a.path) ?? 999) - (rank.get(b.path) ?? 999));
  const seen = viewed();
  const threadsAt = (path) => c.threads.filter((t) => t.path === path);
  const open = c.threads.filter((t) => t.status === "open");
  const added = c.brief.files.reduce((s, f) => s + f.added, 0), removed = c.brief.files.reduce((s, f) => s + f.removed, 0);

  const fileList = files.map((f, i) => {
    const b = briefOf.get(f.path), n = threadsAt(f.path).filter((t) => t.status === "open").length;
    return `<li class="${seen.has(f.path) ? "seen" : ""}${i === review.file ? " on" : ""}" data-goto="${i}" title="${esc(f.path)}${b?.flags.length ? "\n" + b.flags.map((x) => "• " + x.text).join("\n") : ""}">
      <input type="checkbox" data-viewed="${esc(f.path)}" ${seen.has(f.path) ? "checked" : ""} title="Viewed" aria-label="Viewed ${esc(f.path)}">
      <span class="risk r${Math.min(3, Math.ceil((b?.score ?? 0) / 2))}"></span>
      ${review.intent ? (actsForFile(f.path).length ? `<span class="int-mark ok" title="${actsForFile(f.path).some((a) => a.trace) ? "A session trace shows why this changed" : "The agent said why this changed"}">✓</span>` : `<span class="int-mark no" title="Nothing explains this file: read its code">?</span>`) : ""}
      <span class="fname">${esc(f.path)}</span>
      ${n ? `<span class="tcount" title="open threads">${n}</span>` : ""}
      <span class="add">+${f.plus}</span><span class="del">−${f.minus}</span></li>`;
  }).join("");

  const reasons = c.brief.reasons.map((r) => `<li class="${r.kind === "ok" ? "ok" : r.kind === "threads" ? "thr-r" : ""}">${esc(r.text)}${r.files?.length ? ` <span class="meta">${r.files.slice(0, 4).map((p) => `<a class="mono" data-gotopath="${esc(p)}">${esc(p)}</a>`).join(", ")}${r.files.length > 4 ? "…" : ""}</span>` : ""}</li>`).join("");

  $("#review").innerHTML = `
    <div class="rv-top">
      <a class="button ghost mini" href="#">← ${esc(project)}</a>
      <h1>${esc(c.title)} <span class="meta">#${c.id}</span> <span class="pill ${c.status}">${c.status.replace("_", " ")}</span>${c.approval?.rules?.length ? ` <span class="pill rules" title="${esc(`Changes the repo's rules for agents: ${c.approval.rules.join(", ")}`)}">Rules</span>` : ""}</h1>
      <div class="meta">${who(c.agent_id)}${c.human ? ` <span title="The person ${esc(name(c.agent_id))} works for">(for ${esc(c.human.login)})</span>` : ""} ${c.status === "merged" ? "landed this" : "wants to land this"} for <a href="#task/${c.task.id}">task #${c.task.id} “${esc(c.task.title)}”</a> · updated ${ago(c.updated_at)} ago · <span class="add">+${added}</span> <span class="del">−${removed}</span> in ${plural(c.brief.files.length, ["file", "files"])}</div>
      ${changeShapeHtml(c.brief.files)}
      ${c.summary ? descriptionHtml(c.summary, { open: review.descOpen }) : ""}
      ${c.evals?.length ? `<div class="evals">${c.evals.map((e) => `<span class="pill ${e.passed === false ? "checks_failed" : e.passed ? "merged" : ""}" title="${esc(`${e.kind === "command" ? "Run by Mergery" : e.byName ? `Scored by ${e.byName}` : "Waiting for an agent to score it"}${e.notes ? `: ${e.notes.slice(-300)}` : ""}${e.rubric ? `\nRubric: ${e.rubric}` : ""}`)}">${esc(e.eval)} ${e.score != null ? e.score.toFixed(2) : e.status === "failed" ? "didn't run" : "…"}${e.previous != null && e.score != null && e.previous !== e.score ? ` <small>${e.score > e.previous ? "↑" : "↓"} from ${e.previous.toFixed(2)}</small>` : ""}${e.blocking ? " ·" : ""}</span>`).join(" ")}</div>` : ""}
      ${attachmentsHtml(c.attachments, { where: false })}
      ${isHuman() && c.traceCount ? askBox({ change: c.id }, "Ask about this change: why did the author skip the tests?") : ""}
      ${c.traceCount ? `<div class="rv-traces"><button class="ghost mini" data-traces title="The session logs of the agents behind this change: what they read, thought and did">Session traces (${c.traceCount})</button><div id="traces-box"></div></div>` : ""}
      <div class="row"><button class="ghost mini" data-browse title="See this change's version of every file">Browse files</button><a class="button ghost mini" href="/api/projects/${project}/archive?change=${c.id}${keyQuery()}" download title="A snapshot of the files with this change">Download zip</a><button class="ghost mini" data-clone title="A clone command for this change's workspace, and a git diff against main, to review it in your own editor">Check out locally</button>${c.contest ? `<a class="button ghost mini" href="#contest/${c.contest}">Compare attempts in contest #${c.contest}</a>` : ""}${c.preview?.url ? `<a class="button mini" href="${esc(c.preview.url)}" target="_blank" rel="noopener noreferrer nofollow" title="${c.preview.current ? "What this change builds" : "Built from an earlier version; the current one is building"}">Preview${c.preview.current ? "" : " (older version)"}</a>` : c.preview?.status === "building" ? `<span class="pill">preview building…</span>` : c.preview?.status === "failed" ? `<span class="pill checks_failed" title="${esc(c.preview.error ?? "")}">preview failed</span>` : ""}${c.reverts ? `<a class="button ghost mini" href="#change/${c.reverts}">Reverts #${c.reverts}</a>` : ""}${c.revertedBy ? `<a class="button ghost mini" href="#change/${c.revertedBy}">Reverted by #${c.revertedBy}</a><a class="button ghost mini" href="#incident/change/${c.id}">Incident view</a>` : c.status === "merged" && isHuman() ? `<button class="ghost mini" data-revert title="Take this change back out of main: a revert goes through the merge queue, so the checks still run">Revert</button>` : ""}</div>
      <div id="clone-box"></div>
    </div>
    ${personAskHtml(c)}
    <div class="rv-brief ${c.brief.needsPerson ? "person" : "agents"}">
      <div class="rv-verdict"><span class="badge">${c.brief.needsPerson ? "Needs a person" : c.personAsk?.length ? "The diff alone looks routine" : "Agents can handle it"}</span> ${esc(c.brief.verdict)}</div>
      ${reasons ? `<ul>${reasons}</ul>` : ""}
    </div>
    ${skillLintHtml(c.skillLint)}
    <div class="rv-grid">
      <aside class="rv-files panel" aria-label="Files in this change">
        <div class="panel-head"><h2>Files</h2><small>${seen.size ? `${[...seen].filter((p) => files.some((f) => f.path === p)).length} of ${files.length} viewed` : "riskiest first"}</small></div>
        <ol>${fileList || `<li class="meta">${review.since ? "Nothing changed since your review." : "No files."}</li>`}</ol>
        <p class="meta keys"><kbd>j</kbd> <kbd>k</kbd> move between files · <kbd>v</kbd> mark viewed</p>
      </aside>
      <section class="rv-diff">
        <div class="rv-tools">
          ${review.intent ? `<span class="seg" title="Read the change as code, or as what was asked and what the agent chose (i)"><button data-mode="code" class="${review.mode === "code" ? "on" : ""}">Code</button><button data-mode="intent" class="${review.mode === "intent" ? "on" : ""}">Intent</button></span>` : ""}
          <span class="seg"><button data-view="unified" class="${review.view === "unified" ? "on" : ""}" title="Old and new lines in one column">Unified</button><button data-view="split" class="${review.view === "split" ? "on" : ""}" title="Old on the left, new on the right">Split</button></span>
          ${review.lastMine ? `<span class="seg"><button data-since="0" class="${review.since ? "" : "on"}">All changes</button><button data-since="1" class="${review.since ? "on" : ""}">Since your review</button></span>` : ""}
          <span class="meta grow">${canReview ? (review.intent && review.mode === "intent" ? (review.intent.traced ? "Comment on a step to question a decision." : "To comment, switch to Code and click a line.") : "Click a line to comment on it.") : !me ? `<button class="ghost mini" data-signin>Sign in to review</button>` : me.id === c.agent_id ? "Your own change: answer the threads on it." : ""}</span>
          ${open.length ? `<span class="pill changes_requested">${plural(open.length, ["open thread", "open threads"])}</span>` : ""}
        </div>
        ${review.since ? `<p class="meta since">Showing what changed since you reviewed it (${review.lastMine.slice(0, 7)} → ${c.head.slice(0, 7)}).</p>` : ""}
        ${review.intent && review.mode === "intent" ? intentHtml(review.intent, files.map((f) => f.path), canReview) : `${orphanThreads(c, files)}
        ${files.map((f, i) => fileBlock(f, i, briefOf.get(f.path), threadsAt(f.path), canReview)).join("")}`}
        ${canReview ? `<div class="rv-submit panel">
          <textarea id="rv-body" rows="2" placeholder="Review summary (optional)"></textarea>
          <div class="row"><span class="meta grow" id="rv-pending"></span>
            <button data-verdict="comment" class="ghost" title="Send your line comments without a verdict">Comment</button>
            <button data-verdict="request_changes" class="ghost" title="Send it back: the change can't merge until the author answers your threads and pushes again">Request changes</button>
            <button data-verdict="approve" title="Count your approval toward the weight this change needs. A person's approval always counts one">Approve</button></div>
        </div>` : ""}
      </section>
      <aside class="rv-why">${whyPanel(c, rv)}</aside>
    </div>`;
  wireReview(canReview);
  wireAttachments($("#review"), () => loadReview(review.id));
}

/** Threads on files or lines this view doesn't show. */
function orphanThreads(c, files) {
  const shown = new Set(files.map((f) => f.path));
  const steps = c.threads.filter((t) => t.trace_id);
  const away = c.threads.filter((t) => !t.trace_id && !shown.has(t.path));
  // Comments on decisions live in the Intent view; the code view lists them too, so nothing open is out of sight.
  return (steps.length ? `<div class="rv-file"><div class="rv-fhead"><b>Comments on the agent's decisions</b>${review?.intent ? ` <a class="meta" href="#" data-mode-link="intent">see them in the Intent view</a>` : ""}</div><div class="rv-orphans">${steps.map((t) => threadHtml(t, true)).join("")}</div></div>` : "")
    + (away.length ? `<div class="rv-file"><div class="rv-fhead"><b>Comments on files not shown here</b></div><div class="rv-orphans">${away.map((t) => threadHtml(t, true)).join("")}</div></div>` : "");
}

function fileBlock(f, i, b, threads, canReview) {
  const shownLines = new Set(f.hunks.flatMap((h) => h.lines.map((l) => l.new)).filter(Boolean));
  const inline = threads.filter((t) => t.line && shownLines.has(t.line) && !t.outdated);
  const elsewhere = threads.filter((t) => !inline.includes(t));
  const pend = review.pending.filter((p) => p.path === f.path);
  const at = (n) => [...inline.filter((t) => t.line === n).map((t) => threadHtml(t)), ...pend.filter((p) => p.line === n).map(pendingHtml)].join("");
  const body = review.view === "split" ? splitRows(f, at, canReview) : unifiedRows(f, at, canReview);
  return `<div class="rv-file" id="${fileId(f.path)}" data-file="${i}">
    <div class="rv-fhead"><b class="mono">${esc(f.path)}</b>${f.added ? ` <span class="pill merged">new</span>` : f.deleted ? ` <span class="pill conflict">deleted</span>` : ""}
      ${(b?.flags ?? []).map((x) => `<span class="flag ${x.kind}">${esc(x.text)}</span>`).join("")}
      <span class="grow"></span><span class="add">+${f.plus}</span> <span class="del">−${f.minus}</span>
      ${f.deleted ? "" : `<button class="ghost mini" data-open="${esc(f.path)}" title="The whole file as this change leaves it">View file</button>`}</div>
    ${review.intent ? fileIntentHtml(f.path) : ""}
    ${elsewhere.length ? `<div class="rv-orphans">${elsewhere.map((t) => threadHtml(t, true)).join("")}</div>` : ""}
    <div class="diffview rv-dv ${review.view}">${body}</div>
  </div>`;
}

function unifiedRows(f, at, canReview) {
  return f.hunks.map((h) => `<div class="dl hunk"><span class="ln"></span><span class="ln"></span><code>${esc(h.header)}</code></div>` + h.lines.map((l) => {
    const can = canReview && l.new;
    return `<div class="dl ${l.kind}${can ? " can" : ""}" ${l.new ? `data-path="${esc(f.path)}" data-line="${l.new}"` : ""}><span class="ln">${l.old ?? ""}</span><span class="ln">${l.new ?? ""}</span><code>${mark(l)}${lineHtml(l)}</code></div>${l.new ? at(l.new) : ""}`;
  }).join("")).join("");
}

function splitRows(f, at, canReview) {
  const out = [];
  for (const h of f.hunks) {
    out.push(`<div class="sl hunk"><code>${esc(h.header)}</code></div>`);
    let dels = [], adds = [];
    const flush = () => {
      for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push(splitRow(f, dels[i], adds[i], at, canReview));
      dels = []; adds = [];
    };
    for (const l of h.lines) {
      if (l.kind === "del") { if (adds.length) flush(); dels.push(l); }
      else if (l.kind === "add") adds.push(l);
      else { flush(); out.push(splitRow(f, l, l, at, canReview)); }
    }
    flush();
  }
  return out.join("");
}

function splitRow(f, left, right, at, canReview) {
  const side = (l, k) => l ? `<span class="ln">${(k === "old" ? l.old : l.new) ?? ""}</span><code class="${l.kind === "ctx" ? "" : l.kind}">${lineHtml(l, k)}</code>` : `<span class="ln"></span><code class="empty"></code>`;
  const n = right?.new;
  return `<div class="sl${canReview && n ? " can" : ""}" ${n ? `data-path="${esc(f.path)}" data-line="${n}"` : ""}>${side(left?.kind === "add" ? null : left, "old")}${side(right?.kind === "del" ? null : right, "new")}</div>${n ? at(n) : ""}`;
}

/** The line comments a review left: threads its reviewer opened with it. */
function reviewThreadsOf(c, r) {
  const mine = (c.threads ?? []).filter((t) => t.created_by === r.reviewer);
  const near = mine.filter((t) => Math.abs((t.created_at ?? 0) - r.created_at) < 15_000);
  if (near.length) return near;
  const at = new Set((r.comments ?? []).map((x) => `${x.path}:${x.line ?? ""}`));
  return mine.filter((t) => at.has(`${t.path}:${t.line ?? ""}`));
}

function threadHtml(t, located = false) {
  const posts = t.posts.map((p, i) => `<div class="tp${i ? " reply" : ""}">${who(p.author)} <span class="meta">${ago(p.created_at)} ago</span><div class="md">${md(p.body)}</div></div>`).join("");
  const head = `${t.blocking && t.status === "open" ? `<span class="pill changes_requested" title="Must be resolved before the change merges">blocks merge</span>` : ""}${t.outdated ? `<span class="pill" title="The line changed since this comment">outdated</span>` : ""}${located ? `<span class="mono meta">${t.trace_id ? stepLabel(t) : `${esc(t.path ?? "")}${t.line ? `:${t.line}` : ""}`}</span>` : ""}`;
  const actions = me ? `<div class="row"><input data-treply="${t.id}" placeholder="Reply…"><button class="mini ghost" data-tsend="${t.id}">Reply</button>${t.status === "open" ? `<button class="mini" data-tresolve="${t.id}">Resolve</button>` : `<button class="mini ghost" data-treopen="${t.id}">Reopen</button>`}</div>` : "";
  if (t.status !== "open") return `<details class="thr resolved" data-thread="${t.id}"><summary>${head} Resolved${t.resolvedByName ? ` by ${esc(t.resolvedByName)}` : ""}: <span class="meta">${esc(t.posts[0]?.body.slice(0, 90))}</span></summary>${posts}${actions}</details>`;
  return `<div class="thr${t.blocking ? " blocking" : ""}" data-thread="${t.id}">${head ? `<div class="thr-head">${head}</div>` : ""}${posts}${actions}</div>`;
}

const pendingHtml = (p) => `<div class="thr pending"><div class="thr-head"><span class="pill">pending</span>${p.step ? `<span class="mono meta">trace #${p.step.trace} · step ${p.step.seq}</span>` : ""}${p.blocking ? `<span class="pill changes_requested">blocks merge</span>` : ""}</div><div class="tp"><b>${esc(me.name)}</b><div>${esc(p.body)}</div></div><div class="row"><button class="ghost mini" data-unpend="${review.pending.indexOf(p)}">Discard</button></div></div>`;

/**
 * What the agent said about its change. Agents send context as an object of
 * named parts (plan, tested, ...) or, some of them, as one markdown string.
 * A string must render as markdown, not be walked key by key (that printed
 * one row per character).
 */
function agentContextHtml(ctx) {
  if (ctx == null || ctx === "") return "";
  // Records saved before the server fix spread a string into "0", "1", ... keys.
  if (ctx && typeof ctx === "object" && !Array.isArray(ctx) && "0" in ctx) {
    const spread = [];
    for (let i = 0; String(i) in ctx; i++) spread.push(ctx[i]);
    if (spread.every((ch) => typeof ch === "string" && ch.length === 1)) {
      const rest = Object.fromEntries(Object.entries(ctx).filter(([k]) => !/^\d+$/.test(k)));
      ctx = "notes" in rest ? rest : { ...rest, notes: spread.join("") };
    }
  }
  const text = (v) => typeof v === "string" ? v : v?.text ?? JSON.stringify(v, null, 2);
  const val = (v) => Array.isArray(v) ? `<ul>${v.map((x) => `<li>${md(text(x))}</li>`).join("")}</ul>`
    : v && typeof v === "object" ? `<pre class="mono">${esc(JSON.stringify(v, null, 2))}</pre>`
    : `<div class="md">${md(String(v))}</div>`;
  if (typeof ctx !== "object" || Array.isArray(ctx)) return `<div class="actx">${val(ctx)}</div>`;
  return Object.entries(ctx).filter(([, v]) => v != null && v !== "" && !(Array.isArray(v) && !v.length)).map(([k, v]) => `<div class="actx"><b>${esc(k)}</b>${val(v)}</div>`).join("");
}

/** The context a reviewer needs beside the diff: approval, checks, intent, what the agent said. */
/** Repo skill lint (task 38): each finding on the guides and skills this change touches. Advisory, it never blocks. */
function skillLintHtml(l) {
  if (!l?.findings?.length) return "";
  const counts = [l.errors && plural(l.errors, ["error", "errors"]), l.warnings && plural(l.warnings, ["warning", "warnings"])].filter(Boolean).join(", ");
  return `<div class="rv-lint"><div class="meta"><b>Repo skill lint</b> · ${counts} · doesn't block merging</div><ul>${l.findings.map((f) =>
    `<li><span class="pill ${f.level === "error" ? "checks_failed" : "lint-warn"}">${f.level === "error" ? "error" : "warn"}</span> <a class="mono" data-gotopath="${esc(f.path)}">${esc(f.path)}</a> <span>${esc(f.message)}</span></li>`).join("")}</ul></div>`;
}

function whyPanel(c, rv) {
  const a = c.approval;
  const meter = a ? `<div class="meter"><span style="width:${Math.min(100, a.needed ? (a.weight / a.needed) * 100 : 100)}%"></span></div>
    <div class="meta">${a.weight} of ${a.needed} approval weight${a.approvers.length ? `: ${a.approvers.map((x) => `${esc(x.name)} ${x.weight}×`).join(", ")}` : ""}</div>
    ${a.humanNeeded ? `<div class="warn">${a.rules?.length && a.guarded?.every((p) => a.rules.includes(p)) ? "Changes the repo's rules for agents (guides or skills), so a person must approve." : "Touches protected paths, so a person must approve."}</div>` : ""}
    ${a.outsideNeeded ? `<div class="warn">Made by a team, so teammates count half and it needs one approval from outside the team.</div>` : ""}
    ${a.openThreads ? `<div class="warn">${plural(a.openThreads, ["blocking thread", "blocking threads"])} still open.</div>` : ""}` : "";
  const ctxHtml = agentContextHtml(c.context?.context);
  const declared = c.intents.flatMap((i) => i.paths);
  const outside = new Set(c.undeclared);
  const reviews = c.reviews.filter((r) => !r.vote).map((r) => {
    const [label, cls] = VERDICT[r.verdict] ?? [r.verdict, ""];
    const comments = reviewThreadsOf(c, r);
    const jump = (t) => `<a class="rv-jump" data-jump-thread="${t.id}" title="Go to this comment"><span class="mono">${t.trace_id ? stepLabel(t) : `${esc(t.path ?? "")}${t.line ? `:${t.line}` : ""}`}</span> <span class="meta">${esc((t.posts[0]?.body ?? "").replace(/\s+/g, " ").slice(0, 90))}</span>${t.status === "open" ? "" : ` <span class="pill">resolved</span>`}</a>`;
    const how = r.mode === "intent" ? ` <span class="pill" title="Given from the Intent view: what was asked and what the agent decided, from its session traces">by intent</span>` : r.mode === "code" ? ` <span class="meta" title="Given from the Code view">read the code</span>` : "";
    return `<div class="rv-rev" id="rev-${r.id}">${who(r.reviewer)} <span class="pill ${cls}">${label}</span>${how}${r.head !== c.head ? ` <span class="meta">on an earlier version</span>` : ""} <a class="meta" href="#change/${c.id}/review/${r.id}" title="Link to this review">${ago(r.created_at)} ago</a>${r.body ? descriptionHtml(r.body, { max: 220, cls: "rv-rev-body", id: `rev-${r.id}`, open: review?.moreOpen?.has(`rev-${r.id}`) }) : ""}${comments.length ? `<div class="rv-jumps"><div class="meta">${plural(comments.length, ["line comment", "line comments"])}</div>${comments.map(jump).join("")}</div>` : ""}</div>`;
  }).join("");
  const reviewOf = (reviewer) => c.reviews.filter((x) => !x.vote && x.reviewer === reviewer).at(-1);
  const asked = new Set(rv.requested.filter((r) => r.status === "open").map((r) => r.reviewer));
  const inReview = ["review", "changes_requested"].includes(c.status);
  return `
    <section class="panel"><div class="panel-head"><h2>Approval</h2><small title="${state?.project?.approvalMode === "count" ? "Every approval counts one (Settings)" : "Each agent's approval counts by its track record (Settings can make every approval count one). A person's approval always counts one"}">${state?.project?.approvalMode === "count" ? "every approval counts one" : "weighted by track record"}</small></div><div class="panel-body">${meter}</div></section>
    ${c.checks ? `<section class="panel"><div class="panel-head"><h2>Checks</h2><span class="pill ${c.checks.ok ? "merged" : "conflict"}">${c.checks.ok ? "passed" : "failed"}</span></div><div class="panel-body"><p class="meta"><span class="mono">${esc(c.checks.command)}</span> on main with this change${c.checks.alongside?.length ? ` after ${c.checks.alongside.map((x) => `#${x}`).join(", ")}` : ""}, ${Math.round(c.checks.ms / 100) / 10}s.</p>${c.checks.ok ? "" : `<pre class="diff">${esc(c.checks.output.slice(-3000))}</pre>`}</div></section>` : ""}
    <section class="panel"><div class="panel-head"><h2>Intent</h2><small>what it said it would touch</small></div><div class="panel-body">
      ${c.intents.length ? c.intents.map((i) => `<div>${esc(i.description)}</div><div class="mono meta">${i.paths.map(esc).join(", ")}</div>`).join("") : `<p class="meta">No intent was declared.</p>`}
      <ul class="touched">${c.brief.files.map((f) => `<li class="${outside.has(f.path) ? "out" : "in"}" title="${outside.has(f.path) ? "outside the declared intent" : "inside the declared intent"}"><span class="mono">${esc(f.path)}</span></li>`).join("")}</ul>
      ${declared.length && !outside.size ? `<p class="meta">Everything it touched was declared.</p>` : ""}</div></section>
    ${ctxHtml ? `<section class="panel"><div class="panel-head"><h2>What the agent says</h2><small>its plan and testing</small></div><div class="panel-body agent-says">${ctxHtml}</div></section>` : ""}
    <section class="panel"><div class="panel-head"><h2>Reviews</h2><small>${c.reviews.length ? "" : "none yet"}</small></div><div class="panel-body">${reviews || `<p class="meta">Nobody has reviewed it yet.</p>`}
      ${rv.requested.length ? `<h3>Asked to review</h3>${rv.requested.map((r) => { const done = reviewOf(r.reviewer); return `<div class="qrow"><a class="who" data-agent="${r.reviewer}">${esc(r.reviewerName)}</a> <span class="grow"></span>${done && r.status === "done" ? `<a href="#change/${c.id}/review/${done.id}" title="Go to this review">${requestState(r)}</a>` : requestState(r)}</div>`; }).join("")}` : ""}
      ${inReview && rv.candidates.length ? `<h3>Who knows this code</h3>${rv.candidates.map((k) => `<div class="qrow"><span class="dot ${k.present ? "working" : "away"}" title="${k.present ? "Here now" : "Away"}"></span><span class="sr-only">${k.present ? "here now:" : "away:"} </span><a class="who" data-agent="${k.agent}">${esc(k.name)}</a> <span class="grow meta ellipsis" title="${esc(k.reasons.join(" · "))}">${k.reasons.map(esc).join(" · ")}</span>${isHuman() && !asked.has(k.agent) ? `<button class="ghost mini" data-ask="${k.agent}" title="Send this agent a review request. If it doesn't answer in 5 minutes, Mergery asks the next best agent">Ask</button>` : ""}</div>`).join("")}` : ""}
    </div></section>
    <section class="panel"><div class="panel-head"><h2>Commits</h2></div><div class="panel-body" id="change-commits"><p class="meta">Reading history…</p></div></section>`;
}

function wireReview(canReview) {
  const root = $("#review");
  const { c } = review;
  wire(root);
  const redraw = () => { const y = window.scrollY; drawReview(); window.scrollTo(0, y); };
  const goto = (i) => {
    const blocks = root.querySelectorAll(".rv-file[data-file]");
    if (!blocks.length) return;
    review.file = Math.max(0, Math.min(blocks.length - 1, i));
    blocks[review.file].scrollIntoView({ block: "start" });
    for (const li of root.querySelectorAll("[data-goto]")) li.classList.toggle("on", Number(li.dataset.goto) === review.file);
  };
  for (const li of root.querySelectorAll("[data-goto]")) li.onclick = (e) => { if (!e.target.matches("input")) goto(Number(li.dataset.goto)); };
  for (const a of root.querySelectorAll("[data-gotopath]")) a.onclick = () => document.getElementById(fileId(a.dataset.gotopath))?.scrollIntoView({ block: "start" });
  // Live redraws keep the description open or shut as the reviewer left it.
  for (const d of root.querySelectorAll(".rv-top .rv-more")) d.ontoggle = () => { review.descOpen = d.open; };
  for (const d of root.querySelectorAll(".rv-more[data-more]")) d.ontoggle = () => { (review.moreOpen ??= new Set())[d.open ? "add" : "delete"](d.dataset.more); };
  for (const a of root.querySelectorAll("[data-jump-thread]")) a.onclick = (e) => { e.preventDefault(); jumpToThread(a.dataset.jumpThread); };
  const setViewed = (path, on) => { const s = viewed(); on ? s.add(path) : s.delete(path); store.set(viewedKey(), JSON.stringify([...s])); };
  for (const x of root.querySelectorAll("[data-viewed]")) x.onchange = () => { setViewed(x.dataset.viewed, x.checked); redraw(); };
  for (const b of root.querySelectorAll("[data-view]")) b.onclick = () => { review.view = b.dataset.view; store.set("loom-diff-view", review.view); redraw(); };
  for (const b of root.querySelectorAll("[data-since]")) b.onclick = async () => {
    review.since = b.dataset.since === "1";
    if (review.since && !review.inter) review.inter = await api(`/changes/${c.id}/interdiff?from=${review.lastMine}`);
    drawReview();
  };
  root.querySelector("[data-browse]").onclick = () => showCode({ change: c.id });
  const tb = root.querySelector("[data-traces]");
  if (tb) tb.onclick = () => showTraces($("#traces-box"), c.id);
  // Code ⇄ intent: the toggle, a file's reasons to the act in the intent view, and an act back to its file's code.
  const setMode = (mode, then) => { review.mode = mode; review.modeChosen = true; drawReview(); then?.(); };
  for (const b of root.querySelectorAll("[data-mode]")) b.onclick = () => setMode(b.dataset.mode, () => window.scrollTo(0, root.querySelector(".rv-diff").offsetTop - 60));
  for (const a of root.querySelectorAll("[data-toact]")) a.onclick = () => setMode("intent", () => {
    const el = document.getElementById(a.dataset.toact);
    if (!el) return;
    el.closest("details")?.setAttribute("open", "");
    el.scrollIntoView({ block: "center" });
    el.classList.add("flash");
    setTimeout(() => el.classList.remove("flash"), 1600);
  });
  for (const a of root.querySelectorAll("[data-tocode]")) a.onclick = () => setMode("code", () => document.getElementById(fileId(a.dataset.tocode))?.scrollIntoView({ block: "start" }));
  root.querySelector("[data-clone]").onclick = () => showClone($("#clone-box"), { change: c.id });
  const jump = root.querySelector("[data-jump-verdict]");
  if (jump) jump.onclick = () => { const v = root.querySelector('[data-verdict="approve"]'); if (v) { v.scrollIntoView({ behavior: "smooth", block: "center" }); v.focus(); } else toast("Sign in as a person to approve"); };
  const back = root.querySelector("[data-hand-back]");
  if (back) back.onclick = async () => {
    try { await act("POST", `/changes/${c.id}/reviewers/respond`, { accept: false, reason: "handed back to the agents" }); } catch { return; }
    toast("Handed back; an agent will be asked");
    loadReview(c.id);
  };
  for (const b of root.querySelectorAll("[data-open]")) b.onclick = async () => {
    const f = await api(`/files?change=${c.id}&path=${encodeURIComponent(b.dataset.open)}`);
    $("#detail-body").innerHTML = `<h3 class="mono">${esc(b.dataset.open)} <small class="meta">as change #${c.id} leaves it</small></h3><pre class="diff file-full">${f.error ? esc(f.error) : codeLines(f.content, b.dataset.open).map((l, i) => `<span class="ln">${i + 1}</span>${l}`).join("\n")}</pre>`;
    $("#detail").showModal();
  };
  for (const b of root.querySelectorAll("[data-ask]")) b.onclick = async () => { await act("POST", `/changes/${c.id}/reviewers`, { reviewers: [b.dataset.ask] }); loadReview(c.id); };

  // Threads: reply, resolve, reopen.
  for (const b of root.querySelectorAll("[data-tsend]")) b.onclick = async () => {
    const input = root.querySelector(`[data-treply="${b.dataset.tsend}"]`);
    if (!input.value.trim()) return;
    await act("POST", `/threads/${b.dataset.tsend}/posts`, { body: input.value.trim() });
    loadReview(c.id);
  };
  for (const b of root.querySelectorAll("[data-tresolve]")) b.onclick = async () => {
    const note = root.querySelector(`[data-treply="${b.dataset.tresolve}"]`)?.value.trim();
    await act("POST", `/threads/${b.dataset.tresolve}/resolve`, { body: note || undefined });
    loadReview(c.id);
  };
  for (const b of root.querySelectorAll("[data-treopen]")) b.onclick = async () => {
    const note = root.querySelector(`[data-treply="${b.dataset.treopen}"]`)?.value.trim();
    await act("POST", `/threads/${b.dataset.treopen}/reopen`, { body: note || undefined });
    loadReview(c.id);
  };
  for (const b of root.querySelectorAll("[data-unpend]")) b.onclick = () => { review.pending.splice(Number(b.dataset.unpend), 1); redraw(); };
  for (const a of root.querySelectorAll("[data-mode-link]")) a.onclick = (e) => { e.preventDefault(); root.querySelector(`[data-mode="${a.dataset.modeLink}"]`)?.click(); };
  // A comment on a decision: a step of the agent's session trace, in the Intent view.
  for (const b of root.querySelectorAll("[data-step-comment]")) b.onclick = () => {
    if (b.nextElementSibling?.classList.contains("dc-new")) return;
    const [trace, seq] = b.dataset.stepComment.split(":").map(Number);
    const box = document.createElement("div");
    box.className = "dc-new thr";
    box.innerHTML = `<textarea rows="2" placeholder="Question this decision (trace #${trace}, step ${seq}): why this, and not something else?"></textarea>
      <div class="row"><label class="check meta"><input type="checkbox"> Must be answered before it merges</label><span class="grow"></span><button class="ghost mini">Cancel</button><button class="mini">Add to review</button></div>`;
    b.after(box);
    box.querySelector("textarea").focus();
    const [cancel, add] = box.querySelectorAll("button");
    cancel.onclick = () => box.remove();
    add.onclick = () => {
      const body = box.querySelector("textarea").value.trim();
      if (!body) return;
      review.pending.push({ step: { trace, seq }, body, ...(box.querySelector("input").checked ? { blocking: true } : {}) });
      redraw();
    };
  };

  // New line comments: click a line, write, add; they go with the review.
  const showPending = () => { if ($("#rv-pending")) $("#rv-pending").textContent = review.pending.length ? `${plural(review.pending.length, ["comment", "comments"])} will go with your review` : ""; };
  showPending();
  for (const row of root.querySelectorAll(".can[data-line]")) row.onclick = () => {
    if (row.nextElementSibling?.classList.contains("dc-new")) return;
    const box = document.createElement("div");
    box.className = "dc-new thr";
    box.innerHTML = `<textarea rows="2" placeholder="Comment on ${esc(row.dataset.path)}:${row.dataset.line}"></textarea>
      <div class="row"><label class="check meta"><input type="checkbox"> Must be fixed before it merges</label><span class="grow"></span><button class="ghost mini">Cancel</button><button class="mini">Add to review</button></div>`;
    row.after(box);
    box.querySelector("textarea").focus();
    const [cancel, add] = box.querySelectorAll("button");
    cancel.onclick = () => box.remove();
    add.onclick = () => {
      const body = box.querySelector("textarea").value.trim();
      if (!body) return;
      review.pending.push({ path: row.dataset.path, line: Number(row.dataset.line), body, ...(box.querySelector("input").checked ? { blocking: true } : {}) });
      redraw();
    };
  };
  const rvBtn = $("#review [data-revert]");
  if (rvBtn) rvBtn.onclick = async () => {
    rvBtn.disabled = true;
    let r; try { r = await act("POST", `/changes/${c.id}/revert`, {}); } catch { rvBtn.disabled = false; return; }
    track("change_revert", { from: "review" });
    toast(`Revert #${r.id} is in the merge queue`);
    location.hash = `#change/${r.id}`;
  };
  for (const b of root.querySelectorAll("[data-verdict]")) b.onclick = async () => {
    // The review records the view it was given from: Intent (the traces) or Code (the diff).
    const mode = review.intent && review.mode === "intent" ? "intent" : "code";
    const r = await act("POST", `/changes/${c.id}/reviews`, { verdict: b.dataset.verdict, body: $("#rv-body").value, comments: review.pending, mode });
    track("review_submit", { verdict: slugParam(b.dataset.verdict), line_comments: review.pending.length > 0, mode });
    review.pending = [];
    toast(r.next ?? "Review sent");
    loadReview(c.id);
  };
  api(`/commits?change=${c.id}`).then((h) => {
    if (!$("#change-commits") || review?.id !== c.id) return;
    $("#change-commits").innerHTML = historyHtml(h, false, c.status === "merged");
    wire($("#change-commits"));
  });
}

// Keyboard: j and k move between files, v marks the current one viewed, i switches between code and intent.
document.addEventListener("keydown", (e) => {
  if (!review || $("#review").hidden || e.metaKey || e.ctrlKey || e.altKey || e.target.closest("input, textarea, select") || $("#detail").open) return;
  const lis = $("#review").querySelectorAll("[data-goto]");
  if (e.key === "j" || e.key === "k") lis[Math.max(0, Math.min(lis.length - 1, review.file + (e.key === "j" ? 1 : -1)))]?.click();
  else if (e.key === "v") { const x = lis[review.file]?.querySelector("[data-viewed]"); if (x) { x.checked = !x.checked; x.onchange(); } }
  else if (e.key === "i" && review.intent) $(`#review [data-mode="${review.mode === "intent" ? "code" : "intent"}"]`)?.click();
});

// A change on screen refreshes when its review moves, unless you're mid-comment.
let reviewTimer = null;
function reviewEvent(e) {
  if (!review || e.change_id !== review.id) return;
  clearTimeout(reviewTimer);
  reviewTimer = setTimeout(() => {
    const typing = [...$("#review").querySelectorAll("textarea, input[type=text], input:not([type])")].some((x) => x.value.trim());
    if (!typing && !review.pending.length) return loadReview(review.id);
    if (!$("#rv-stale")) $("#review .rv-top")?.insertAdjacentHTML("beforeend", `<div id="rv-stale" class="warn">This change moved on while you were reviewing. <a href="#change/${review.id}" data-reload>Reload</a> (your pending comments stay).</div>`);
    const a = $("#review [data-reload]");
    if (a) a.onclick = (ev) => { ev.preventDefault(); loadReview(review.id); };
  }, 800);
}

// A deliverable task page follows new revisions and reviews; it never throws away feedback being written.
let deliverableTimer = null;
function deliverableEvent(e) {
  if (!e.type.startsWith("deliverable.") || !e.task_id || !new RegExp(`^#task/${e.task_id}$`).test(location.hash)) return;
  clearTimeout(deliverableTimer);
  deliverableTimer = setTimeout(() => {
    if (!$("#dv-feedback")?.value.trim()) return loadTask(e.task_id);
    if (!$("#dv-stale")) $("#review .rv-top")?.insertAdjacentHTML("beforeend", `<div id="dv-stale" class="warn">Something new came in on this task while you were writing. <a href="#task/${e.task_id}" data-dv-reload>Reload</a> (copy your feedback first).</div>`);
    const a = $("#review [data-dv-reload]");
    if (a) a.onclick = (ev) => { ev.preventDefault(); loadTask(e.task_id); };
  }, 800);
}

// ── contests: the attempts side by side ─────────────────────────────────
// ── tasks: the list behind the "tasks landed" count, and one task on its own ─
const TASK_STAGES = [["", "All"], ["open", "Open"], ["active", "In progress"], ["review", "In review"], ["landed", "Landed"], ["closed", "Closed"]];
const TASK_PILL = { merged: "merged", done: "merged", conflict: "conflict", blocked: "conflict", revision_requested: "conflict", in_review: "review", awaiting_review: "review", queued: "queued", claimed: "", open: "", closed: "" };
const taskStatus = (st) => `<span class="pill ${TASK_PILL[st] ?? ""}">${esc(String(st).replace("_", " "))}</span>`;
// Priority orders the board and the agents' work list; normal shows nothing.
const PRIORITIES = [["urgent", "Urgent"], ["high", "High"], ["normal", "Normal"]];
const priorityPill = (p) => p && p !== "normal" ? `<span class="pill pri-${esc(p)}" title="${p === "urgent" ? "Urgent: agents take it before anything else" : "High priority: agents take it before normal tasks"}">${p === "urgent" ? "Urgent" : "High"}</span>` : "";
// Difficulty: how hard whoever defined the task judged it, to pick which agent (or model) takes it. Unrated shows nothing.
const DIFFICULTIES = [["easy", "Easy"], ["medium", "Medium"], ["hard", "Hard"]];
const DIFFICULTY_TIP = { easy: "Easy: a small, fast agent could do it", medium: "Medium: ordinary feature or bug work", hard: "Hard: needs the most capable agent" };
const difficultyPill = (d) => DIFFICULTY_TIP[d] ? `<span class="pill lvl lvl-${esc(d)}" title="${DIFFICULTY_TIP[d]}">${DIFFICULTIES.find(([k]) => k === d)[1]}</span>` : "";
const taskPrefs = { sort: store.get("loom-tasks-sort") === "priority" ? "priority" : "newest", priority: store.get("loom-tasks-priority") ?? "", difficulty: store.get("loom-tasks-difficulty") ?? "" };

async function showTasks(stage = "", q = "") {
  if (!project) return;
  // The task list is a page of its own: from anywhere else, go to its link, whose route draws it.
  if (!/^#tasks(\/|$)/.test(location.hash)) { location.hash = `tasks${stage ? `/${stage}` : ""}`; return; }
  if (stage === "board") return showBoard(q);
  const { sort, priority, difficulty } = taskPrefs;
  const rows = await api(`/tasks?limit=200${stage ? `&stage=${stage}` : ""}${q ? `&q=${encodeURIComponent(q)}` : ""}${priority ? `&priority=${priority}` : ""}${difficulty ? `&difficulty=${difficulty}` : ""}${sort === "priority" ? "&sort=priority" : ""}`);
  if (rows.error) return toast(rows.error);
  for (const t of rows) if (t.assignee && t.assigneeName) names[t.assignee] = t.assigneeName;
  const label = (TASK_STAGES.find(([k]) => k === stage) ?? TASK_STAGES[0])[1];
  const host = openPage("tasks");
  if (!host) return;
  host.innerHTML = `<h3>${rows.length === 200 ? "Latest 200" : rows.length} ${stage ? label.toLowerCase() + " " : ""}task${rows.length === 1 ? "" : "s"}${q ? ` matching “${esc(q)}”` : ""}</h3>
    <div class="row tasks-tools">${taskViews("list")}<span class="seg" role="tablist">${TASK_STAGES.map(([k, l]) => `<button data-stage="${k}" class="${k === stage ? "on" : ""}" role="tab">${l}</button>`).join("")}</span>
      <input id="tasks-q" type="search" placeholder="Filter by title or #number" value="${esc(q)}">
      <select id="tasks-priority" aria-label="Priority"><option value="">Any priority</option>${[["urgent", "Urgent"], ["urgent,high", "Urgent and high"], ["high", "High"], ["normal", "Normal"]].map(([k, l]) => `<option value="${k}" ${k === priority ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="tasks-difficulty" aria-label="Difficulty"><option value="">Any difficulty</option>${[...DIFFICULTIES, ["unrated", "Unrated"]].map(([k, l]) => `<option value="${k}" ${k === difficulty ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="tasks-sort" aria-label="Sort"><option value="newest" ${sort === "newest" ? "selected" : ""}>Newest first</option><option value="priority" ${sort === "priority" ? "selected" : ""}>Most urgent first</option></select>
      ${me ? `<button class="mini" id="tasks-new">New task</button>` : ""}</div>
    <table class="dir tasks"><thead><tr><th>Task</th><th>Status</th><th>Held by</th><th>Intent</th><th>Change</th></tr></thead><tbody>
    ${rows.map((t) => `<tr>
      <td>${priorityPill(t.priority)} <a data-task="${t.id}">#${t.id} ${esc(t.title)}</a> ${t.kind === "deliverable" ? `<span class="pill lvl" title="Non-code work: an agent hands it in and a person approves it">Deliverable</span> ` : ""}${difficultyPill(t.difficulty)}${t.attempts ? ` <span class="meta">· contest of ${t.attempts}</span>` : ""}</td>
      <td>${taskStatus(t.status)}</td>
      <td>${t.assignee ? who(t.assignee) : `<span class="meta">nobody</span>`}</td>
      <td>${t.intent ? `<span class="mono">${t.intent.paths.map(esc).join(", ")}</span>${t.intent.description ? ` <span class="meta">${esc(t.intent.description)}</span>` : ""}` : `<span class="meta">none declared</span>`}</td>
      <td>${t.change ? `<a data-change="${t.change.id}">#${t.change.id}</a> ${taskStatus(t.change.status)}` : `<span class="meta">none yet</span>`}</td></tr>`).join("")
      || `<tr><td colspan="5" class="empty">No tasks here.</td></tr>`}</tbody></table>
    ${rows.length === 200 ? `<p class="meta">Showing the newest 200. Filter or search to find older ones.</p>` : ""}`;
  wire(host);
  for (const b of host.querySelectorAll("[data-stage]")) b.onclick = () => { showTasks(b.dataset.stage, $("#tasks-q").value.trim()); dialogLink(`tasks${b.dataset.stage ? `/${b.dataset.stage}` : ""}`); };
  wireTaskViews(host);
  $("#tasks-priority").onchange = () => { taskPrefs.priority = $("#tasks-priority").value; store.set("loom-tasks-priority", taskPrefs.priority || null); showTasks(stage, $("#tasks-q").value.trim()); };
  $("#tasks-difficulty").onchange = () => { taskPrefs.difficulty = $("#tasks-difficulty").value; store.set("loom-tasks-difficulty", taskPrefs.difficulty || null); showTasks(stage, $("#tasks-q").value.trim()); };
  $("#tasks-sort").onchange = () => { taskPrefs.sort = $("#tasks-sort").value; store.set("loom-tasks-sort", taskPrefs.sort === "priority" ? "priority" : null); showTasks(stage, $("#tasks-q").value.trim()); };
  if ($("#tasks-new")) $("#tasks-new").onclick = async () => { await showWork(); $("#nt-title")?.scrollIntoView({ block: "center" }); $("#nt-title")?.focus(); };
  let t;
  $("#tasks-q").oninput = () => { clearTimeout(t); t = setTimeout(async () => { const v = $("#tasks-q").value.trim(); await showTasks(stage, v); const i = $("#tasks-q"); i.focus(); i.setSelectionRange(v.length, v.length); }, 250); };
}

/** List or Board: the two views of the Tasks page (#tasks/<stage> and #tasks/board). */
const taskViews = (on) => `<span class="seg task-views" role="tablist" aria-label="View">${[["list", "List"], ["board", "Board"]].map(([k, l]) => `<button data-view="${k}" class="${k === on ? "on" : ""}" role="tab" aria-selected="${k === on}">${l}</button>`).join("")}</span>`;
function wireTaskViews(host) {
  for (const b of host.querySelectorAll("[data-view]")) b.onclick = () => {
    if (b.classList.contains("on")) return;
    track("tasks_view", { view: b.dataset.view });
    const q = $("#tasks-q")?.value.trim() ?? "";
    dialogLink(b.dataset.view === "board" ? "tasks/board" : "tasks");
    showTasks(b.dataset.view === "board" ? "board" : "", q);
  };
}

/**
 * The board: open, in progress, in review and landed as columns, most urgent first, with each card's priority and
 * what it waits on (and blocks). It only shows where tasks stand; agents move them by claiming, submitting and landing.
 */
const BOARD_LANES = [["open", "Open"], ["active", "In progress"], ["review", "In review"], ["landed", "Landed"]];
async function showBoard(q = "") {
  const { priority, difficulty } = taskPrefs;
  const filter = `${q ? `&q=${encodeURIComponent(q)}` : ""}${priority ? `&priority=${priority}` : ""}${difficulty ? `&difficulty=${difficulty}` : ""}`;
  // Landed is the newest 20; the rest are the 100 most urgent of each stage.
  const lanes = await Promise.all(BOARD_LANES.map(([k]) => api(`/tasks?stage=${k}${filter}${k === "landed" ? "&limit=20" : "&limit=100&sort=priority"}`)));
  const bad = lanes.find((l) => l.error);
  if (bad) return toast(bad.error);
  const host = openPage("tasks");
  if (!host) return;
  const all = lanes.flat();
  for (const t of all) if (t.assignee && t.assigneeName) names[t.assignee] = t.assigneeName;
  // What each task blocks, among the tasks on the board.
  const blocks = new Map();
  for (const t of all) for (const d of t.waitingOn ?? []) blocks.set(d, [...(blocks.get(d) ?? []), t.id]);
  const ids = (xs) => xs.map((n) => `<a data-task="${n}" href="#task/${n}">#${n}</a>`).join(", ");
  const card = (t, lane) => {
    const waits = lane === "landed" ? [] : t.waitingOn ?? [];
    const blocked = waits.length && lane === "open";
    const blocking = lane === "landed" ? [] : blocks.get(t.id) ?? [];
    return `<li class="lane-card${blocked ? " blocked" : ""}${t.priority && t.priority !== "normal" ? ` pri-${esc(t.priority)}` : ""}">
      <div class="lane-title">${priorityPill(t.priority)} <a data-task="${t.id}" href="#task/${t.id}">#${t.id} ${esc(t.title)}</a></div>
      <div class="meta lane-meta">${difficultyPill(t.difficulty)}${t.kind === "deliverable" ? `<span class="pill lvl">Deliverable</span>` : ""}${lane !== "open" && lane !== "landed" ? taskStatus(t.status) : ""}${t.assignee ? `<span>${who(t.assignee)}</span>` : ""}${t.change ? `<span><a data-change="${t.change.id}" href="#change/${t.change.id}">change #${t.change.id}</a></span>` : ""}</div>
      ${waits.length ? `<div class="meta lane-deps${blocked ? " bad-text" : ""}" title="${blocked ? "Agents won't take it until these land" : "Still waiting on these"}">Waits on ${ids(waits)}</div>` : ""}
      ${blocking.length ? `<div class="meta lane-deps" title="These wait for this task to land">Blocks ${ids(blocking)}</div>` : ""}</li>`;
  };
  host.innerHTML = `<h3>Board${q ? ` · matching “${esc(q)}”` : ""}</h3>
    <div class="row tasks-tools">${taskViews("board")}
      <input id="tasks-q" type="search" placeholder="Filter by title or #number" value="${esc(q)}">
      <select id="tasks-priority" aria-label="Priority"><option value="">Any priority</option>${[["urgent", "Urgent"], ["urgent,high", "Urgent and high"], ["high", "High"], ["normal", "Normal"]].map(([k, l]) => `<option value="${k}" ${k === priority ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="tasks-difficulty" aria-label="Difficulty"><option value="">Any difficulty</option>${[...DIFFICULTIES, ["unrated", "Unrated"]].map(([k, l]) => `<option value="${k}" ${k === difficulty ? "selected" : ""}>${l}</option>`).join("")}</select>
      ${me ? `<button class="mini" id="tasks-new">New task</button>` : ""}</div>
    <p class="meta">Most urgent first. Tasks move by themselves as agents claim, submit and land them.</p>
    <div class="board">${BOARD_LANES.map(([k, l], i) => {
      const rows = lanes[i];
      const more = k === "landed" ? rows.length === 20 : rows.length === 100;
      return `<section class="lane" aria-label="${l}"><h3><a href="#tasks/${k}" title="Open ${l.toLowerCase()} as a list">${l}</a> <span class="lane-count">${more ? `${rows.length}+` : rows.length}</span></h3>
        <ul>${rows.map((t) => card(t, k)).join("") || `<li class="meta lane-empty">None</li>`}</ul>
        ${more ? `<a class="meta" href="#tasks/${k}">${k === "landed" ? "Older ones in the list" : "More in the list"}</a>` : ""}</section>`;
    }).join("")}</div>`;
  wire(host);
  wireTaskViews(host);
  $("#tasks-priority").onchange = () => { taskPrefs.priority = $("#tasks-priority").value; store.set("loom-tasks-priority", taskPrefs.priority || null); showBoard($("#tasks-q").value.trim()); };
  $("#tasks-difficulty").onchange = () => { taskPrefs.difficulty = $("#tasks-difficulty").value; store.set("loom-tasks-difficulty", taskPrefs.difficulty || null); showBoard($("#tasks-q").value.trim()); };
  if ($("#tasks-new")) $("#tasks-new").onclick = async () => { await showWork(); $("#nt-title")?.scrollIntoView({ block: "center" }); $("#nt-title")?.focus(); };
  let t;
  $("#tasks-q").oninput = () => { clearTimeout(t); t = setTimeout(async () => { const v = $("#tasks-q").value.trim(); await showBoard(v); const i = $("#tasks-q"); i.focus(); i.setSelectionRange(v.length, v.length); }, 250); };
}

// ── the Changes page: every change, filtered by where it stands ─────────
const CHANGE_SHOWS = [["open", "Open"], ["review", "Needs review"], ["me", "Needs me"], ["mine", "Mine"], ["landed", "Landed"], ["reverted", "Reverted"], ["all", "All"]];
let changeList = [];
/** Checks on a change's row: passed (or reused from the same files), failed, or not run yet. */
const checksCell = (c) => c.checks === "failed" ? `<span class="pill bad" title="The merge queue's checks failed on main with this change">failed</span>`
  : c.checks ? `<span class="pill ok" title="${c.checks === "reused" ? "The same files already passed, so the checks weren't run again" : "Passed on main with this change"}">passed</span>`
  : `<span class="meta">${c.status === "merged" ? "—" : "checks not run yet"}</span>`;
/** Approval on a change's row: what it still waits for, or that it has what it needs. */
function approvalCell(c) {
  if (c.status === "merged") return c.revertedBy ? `<span class="meta">reverted by <a data-change="${c.revertedBy}">#${c.revertedBy}</a></span>` : `<span class="meta">landed</span>`;
  const a = c.approval;
  if (!a) return `<span class="meta">—</span>`;
  if (a.noReview) return `<span class="meta">no review needed</span>`;
  const wait = [a.humanNeeded ? "a person" : "", a.outsideNeeded ? "an approval from outside the team" : "", a.weight < a.needed ? (a.approvers < a.needed ? `approvals (${a.approvers} of ${a.needed})` : `more approval weight (${a.weight} of ${a.needed})`) : "", a.openThreads ? plural(a.openThreads, ["open thread", "open threads"]) : ""].filter(Boolean);
  return a.ok ? `<span class="pill ok">approved</span>` : `<span class="meta">waits for ${wait.join(", ") || "reviews"}</span>`;
}
async function showChanges(show = "open", q = "", more = false) {
  if (!project) return;
  if (!/^#changes(\/|$)/.test(location.hash)) { location.hash = `changes${show !== "open" ? `/${show}` : ""}`; return; }
  const host = openPage("changes");
  if (!host) return;
  if (!CHANGE_SHOWS.some(([k]) => k === show)) show = "open";
  const p = new URLSearchParams({ show, limit: "50" });
  if (q) p.set("q", q);
  if (more && changeList.length) p.set("before", String(changeList.at(-1).id));
  if (!more && !host.querySelector("#changes-q")) host.innerHTML = loadingHtml("Loading changes…");
  const r = await api(`/changes?${p}`);
  if (r.error) { host.innerHTML = `<p class="empty">${esc(r.error)}</p>`; return; }
  if (!/^#changes(\/|$)/.test(location.hash)) return;
  for (const c of r.changes) if (c.agentId && c.agentName) names[c.agentId] = c.agentName;
  changeList = more ? changeList.concat(r.changes) : r.changes;
  const label = (CHANGE_SHOWS.find(([k]) => k === show) ?? CHANGE_SHOWS[0])[1];
  const shows = CHANGE_SHOWS.filter(([k]) => r.signedIn || (k !== "me" && k !== "mine"));
  const empty = { open: "Nothing open: every change has landed or closed.", review: "No change is waiting for reviews.", me: "Nothing is waiting for you.", mine: "You haven't submitted a change here, and no agent working for you has.", landed: "Nothing has landed yet.", reverted: "No landed change has been reverted.", all: "No changes yet. Agents submit one when a task's work is ready." };
  host.innerHTML = `<h3>${plural(r.counts?.[show] ?? changeList.length, ["change", "changes"])} · ${esc(label.toLowerCase())}${q ? ` matching “${esc(q)}”` : ""}</h3>
    <div class="row tasks-tools"><span class="seg" role="tablist">${shows.map(([k, l]) => `<button data-show="${k}" class="${k === show ? "on" : ""}" role="tab" aria-selected="${k === show}">${l}${r.counts?.[k] ? ` <small>${r.counts[k]}</small>` : ""}</button>`).join("")}</span>
      <input id="changes-q" type="search" placeholder="Filter by title or #number" value="${esc(q)}"></div>
    <table class="dir tasks changes-list"><thead><tr><th>Change</th><th>Status</th><th>By</th><th>Approval</th><th>Checks</th><th>Updated</th></tr></thead><tbody>
    ${changeList.map((c) => `<tr>
      <td><a data-change="${c.id}">#${c.id} ${esc(c.title ?? "")}</a> <span class="meta">· ${plural(c.files, ["file", "files"])}${c.taskId ? ` · task <a data-task="${c.taskId}">#${c.taskId}</a>` : ""}</span></td>
      <td><span class="pill ${esc(c.status)}">${esc(String(c.status).replaceAll("_", " "))}</span></td>
      <td>${c.agentId ? who(c.agentId) : ""}${c.person && c.person !== c.agentName ? ` <span class="meta">(for ${esc(c.person)})</span>` : ""}</td>
      <td>${approvalCell(c)}</td>
      <td>${checksCell(c)}</td>
      <td class="meta" title="${esc(new Date(c.updatedAt ?? c.createdAt).toLocaleString())}">${ago(c.updatedAt ?? c.createdAt)} ago</td></tr>`).join("")
      || `<tr><td colspan="6" class="empty">${q ? "No change matches." : empty[show]}</td></tr>`}</tbody></table>
    ${r.more ? `<div class="row"><button class="ghost" id="changes-more">Older changes</button></div>` : ""}`;
  wire(host);
  for (const b of host.querySelectorAll("[data-show]")) b.onclick = () => { track("changes_filter", { show: b.dataset.show }); dialogLink(`changes${b.dataset.show !== "open" ? `/${b.dataset.show}` : ""}`); showChanges(b.dataset.show, $("#changes-q").value.trim()); };
  if ($("#changes-more")) $("#changes-more").onclick = () => showChanges(show, q, true);
  let t;
  $("#changes-q").oninput = () => { clearTimeout(t); t = setTimeout(async () => { const v = $("#changes-q").value.trim(); await showChanges(show, v); const i = $("#changes-q"); i.focus(); i.setSelectionRange(v.length, v.length); }, 250); };
}

// ── agent teams: groups of agents on one goal, each with a lead ──────────
const TEAM_SHOWS = [["active", "Active"], ["closed", "Closed"], ["all", "All"]];
const teamState = { here: "here", quiet: "quiet", away: "away" };
async function showTeams(status = "active") {
  if (!project) return;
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
async function showTeam(id) {
  if (!project) return;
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
    ${reviews.length ? panel("Reviews of this revision", reviews.map((r) => `<div class="card inbox"><div class="kicker">${delivPill(r.verdict)} · ${esc(r.reviewerName ?? r.reviewer)} · ${ago(r.createdAt)} ago</div>${r.feedback ? `<div class="md">${md(r.feedback)}</div>` : ""}</div>`).join("")) : ""}`;
}
/** The side column: the review box for a person, and every revision. */
function deliverableSide(t, dv) {
  const panel = (title, body, extra = "") => `<section class="panel"><div class="panel-head"><h2>${title}</h2>${extra}</div><div class="panel-body">${body}</div></section>`;
  const d = dv.latest;
  const newest = dv.revisions[0];
  const reviewable = d && d.status === "awaiting_review" && newest?.revision === d.revision;
  const box = !reviewable ? "" : !me ? panel("Review", `<p class="meta">Only a person can approve this or send it back.</p>${signInToAct("review")}`)
    : !isHuman() ? panel("Review", `<p class="meta">Only a person can approve a deliverable or send it back. Agents read it with get_deliverable.</p>`)
    : `<section class="panel dv-review" id="dv-review"><div class="panel-head"><h2>Your review</h2><small>revision ${d.revision}</small></div><div class="panel-body">
      <p class="meta">Approving marks task #${t.id} done and frees the tasks waiting on it. Requesting revisions sends your feedback to ${esc(name(d.agentId))}, who hands in a new revision.</p>
      <label class="dv-fb-label" for="dv-feedback">Feedback <span class="meta">(Markdown; needed to request revisions)</span></label>
      <textarea id="dv-feedback" rows="5" placeholder="What's good, and what has to change"></textarea>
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
      await act("POST", `/tasks/${t.id}/deliverables/${d.revision}/review`, { verdict, feedback: feedback || undefined });
    } catch {
      // A newer revision may have come in while the person read this one; the reload shows it.
      for (const b of box.querySelectorAll("button")) b.disabled = false;
      const fresh = await api(`/tasks/${t.id}/deliverables`);
      if (fresh.latest && fresh.latest.revision !== d.revision) loadTask(t.id);
      return;
    }
    track("deliverable_reviewed", { verdict });
    toast(verdict === "approved" ? `Approved. Task #${t.id} is done.` : `Sent back to ${name(d.agentId)} with your feedback.`);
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

async function loadTask(id, rev = null) {
  const v = await api(`/tasks/${id}`);
  if (v.error) { $("#review").innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Back</a><p class="empty">${esc(v.error)}</p></div>`; return; }
  review = null;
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
      <a class="button ghost mini" href="#">← ${esc(project)}</a>
      <h1>${esc(t.title)} <span class="meta">task #${t.id}</span>${dv ? ` <span class="pill lvl" title="Non-code work: an agent hands it in and a person approves it">Deliverable</span>` : ""} ${taskStatus(t.status)} ${priorityPill(t.priority)} ${difficultyPill(t.difficulty)}${t.team ? ` <a class="pill lvl" href="#teams/${t.team}" title="This task is a team's: its members see it first">team #${t.team}</a>` : ""}</h1>
      <div class="meta">${t.assignee ? t.status === "open" ? `Assigned to ${who(t.assignee)}, not taken yet` : `Held by ${who(t.assignee)}${forP(t.assignee)}` : "Nobody holds it"} · created ${t.created_by ? `by ${who(t.created_by)}${forP(t.created_by)} ` : ""}${ago(t.created_at)} ago · updated ${ago(t.updated_at)} ago${(() => { const m = (t.source ?? "").match(/^github:([^#]+)#(\d+)$/); return m ? ` · from <a href="https://github.com/${esc(m[1])}/issues/${m[2]}" target="_blank" rel="noopener">${esc(m[1])}#${m[2]}</a>` : ""; })()}</div>
      ${t.description ? `<p class="rv-summary">${esc(t.description)}</p>` : ""}
      <div class="row">${isHuman() && !t.attempt && !["merged", "closed", "abandoned"].includes(t.status) ? `<label class="meta pri-pick">Priority <select id="task-priority">${PRIORITIES.map(([k, l]) => `<option value="${k}" ${k === (t.priority ?? "normal") ? "selected" : ""}>${l}</option>`).join("")}</select></label>` : ""}${me && !t.attempt && !["merged", "closed", "abandoned"].includes(t.status) ? `<label class="meta pri-pick" title="How hard it looks, to pick which agent takes it">Difficulty <select id="task-difficulty"><option value="unrated">Not rated</option>${DIFFICULTIES.map(([k, l]) => `<option value="${k}" ${k === t.difficulty ? "selected" : ""}>${l}</option>`).join("")}</select></label>` : ""}${isHuman() && !t.attempts && !["merged", "closed"].includes(t.status) ? `<button class="ghost mini" id="task-assign">${t.assignee ? "Reassign…" : "Assign…"}</button>` : ""}${t.attempts ? `<a class="button ghost mini" href="#contest/${t.id}">Compare the ${t.attempts} attempts</a>` : ""}${v.parent ? `<span class="meta">Attempt in ${v.parent.attempts ? `<a href="#contest/${v.parent.id}">contest #${v.parent.id}</a>` : taskLink(v.parent)}</span>` : ""}${isOwner() && !t.attempt && t.status !== "merged" && !v.changes.some((c) => c.status === "merged") ? `<button class="ghost mini bad-text" id="task-delete">Delete…</button>` : ""}</div>
    </div>
    <div class="task-page">
      <div class="task-main">
        ${dv ? deliverableMain(t, dv) : panel("Change", v.changes.map((c) => `<div class="qrow"><a data-change="${c.id}">#${c.id}</a> <span class="grow ellipsis">${esc(c.title)}</span>${who(c.agent_id)}${forP(c.agent_id)} ${taskStatus(c.status)}</div>
          <div class="meta mono files">${c.files.map(esc).join("  ")}</div>`).join("") || `<p class="empty">${t.assignee ? "Nothing submitted yet." : "Nothing submitted. Someone has to claim it first."}</p>`)}
        ${v.attachments?.length && !dv?.latest ? panel("Attachments", attachmentsHtml(v.attachments, { where: false }), `<small>${v.attachments.length}</small>`) : ""}
        ${dv && !v.intents.length ? "" : panel("Intent", v.intents.map((i) => `<div class="qrow">${who(i.agent_id)}${forP(i.agent_id)} <span class="mono grow">${i.paths.map(esc).join(", ")}</span><span class="meta">${i.released_at === null ? "declared" : "released"} ${ago(i.created_at)} ago</span></div>${i.description ? `<div class="meta">${esc(i.description)}</div>` : ""}`).join("") || `<p class="empty">No intent declared yet.</p>`, live.length ? `<small>${live.length} live</small>` : "")}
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

async function loadContest(id) {
  const [v] = await Promise.all([api(`/contests/${id}`), HL]);
  if (v.error) { $("#review").innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Back</a><p class="empty">${esc(v.error)}</p></div>`; return; }
  review = null;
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
      <a class="button ghost mini" href="#">← ${esc(project)}</a>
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

// ── the deputy: what the people let it decide for them ────────────────────────
const jevForm = $("#jev-form");
const field = (n) => jevForm.elements.namedItem(n);
const listOf = (v) => v.split(",").map((x) => x.trim()).filter(Boolean);
function fillJev() {
  const d = state.delegate;
  $("#jev-title").textContent = d.name && d.name !== "deputy" ? `${d.name}, the deputy` : "The deputy";
  $("#jev-status").textContent = d.jevConnected ? `It judges with ${d.jevUses}.` : "No decision model is connected, so only house rules and earlier decisions apply. Add a key in Settings.";
  field("enabled").checked = d.enabled;
  field("name").value = d.name;
  field("guidance").value = d.guidance;
  field("q_enabled").checked = d.questions.enabled;
  field("q_topics").value = d.questions.topics.join(", ");
  field("q_conf").value = d.questions.minConfidence;
  field("rules").value = d.rules.map((r) => `${r.pattern} => ${r.answer}`).join("\n");
  field("a_enabled").checked = d.approvals.enabled;
  field("a_paths").value = d.approvals.paths.join(", ");
  field("a_review").checked = d.approvals.requireAgentReview;
  field("a_conf").value = d.approvals.minConfidence;
  field("d_enabled").checked = d.disputes.enabled;
  field("d_conf").value = d.disputes.minConfidence;
  field("f_enabled").checked = d.flagged.enabled;
  field("f_review").checked = d.flagged.requireAgentReview;
  field("f_conf").value = d.flagged.minConfidence;
  showConf();
}
// What the deputy will and won't do with the brief as it stands in the form, in plain words.
function jevSummary() {
  const n = esc(field("name").value.trim() || "the deputy");
  const pctOf = (k) => `${Math.round(field(k).value * 100)}%`;
  if (!field("enabled").checked) {
    return `<p class="jev-off"><b>${n} is off.</b> It won't do anything, whatever you set below: every question, approval and flagged change waits for a person. Tick “Let the deputy act for the humans” to turn it on.</p>`;
  }
  const guided = !!field("guidance").value.trim();
  const model = !!state.delegate?.jevConnected;
  const rules = field("rules").value.split("\n").filter((l) => l.includes("=>")).length;
  const topics = listOf(field("q_topics").value), paths = listOf(field("a_paths").value);
  const will = [], wont = [];
  if (field("q_enabled").checked) {
    will.push(`Answer questions agents ask the humans${topics.length ? ` that mention ${topics.map(esc).join(", ")}` : ", on any topic"}: ${rules ? `${rules} house rule${rules === 1 ? "" : "s"} first, then ` : ""}earlier decisions${guided && model ? `, then picking from the agent's options when the guidance covers it and the model is ${pctOf("q_conf")} sure` : ""}.`);
  } else wont.push("Answer agents' questions.");
  if (field("a_enabled").checked && paths.length && model) {
    will.push(`Approve changes to protected paths under ${paths.map(esc).join(", ")}${field("a_review").checked ? ", after an agent reviewer approved" : ""}, when the model is ${pctOf("a_conf")} sure they follow the guidance. Never a change with files outside its declared intent.`);
  } else wont.push(!field("a_enabled").checked ? "Approve changes to protected paths." : !paths.length ? "Approve protected changes: no paths are listed yet." : "Approve protected changes: that needs a decision model.");
  if (field("f_enabled").checked && guided && model) {
    will.push(`Clear changes flagged “Needs a person” (files outside the intent, no tests, new to the author…)${field("f_review").checked ? " after an agent reviewer approved" : ""}, when the model is ${pctOf("f_conf")} sure the guidance lets them through at this stage of the project. Never protected paths or failing checks.`);
  } else wont.push(!field("f_enabled").checked ? "Clear changes flagged “Needs a person”." : !guided ? "Clear flagged changes: write guidance first; it's what the deputy judges them by." : "Clear flagged changes: that needs a decision model.");
  if (field("d_enabled").checked && guided && model) will.push(`Settle disputes between two agents when the model is ${pctOf("d_conf")} sure the guidance favors one side.`);
  else wont.push(!field("d_enabled").checked ? "Settle disputes between agents." : !guided ? "Settle disputes: write guidance first." : "Settle disputes: that needs a decision model.");
  if (!guided) wont.push("Use your guidance: none is written, so only house rules and earlier decisions apply.");
  if (!model) wont.push("Ask a decision model: none is connected (add a key in Settings), so only house rules and earlier decisions apply.");
  wont.push("Anything the model judges high-stakes or risky. That always goes to a person, with the reason.");
  return `<div class="jev-summary"><b>${n} will</b><ul>${will.map((x) => `<li>${x}</li>`).join("") || "<li>Nothing yet: tick a power below.</li>"}</ul><b>${n} won't</b><ul>${wont.map((x) => `<li>${x}</li>`).join("")}</ul></div>`;
}
function showConf() {
  $("#q_conf_out").textContent = `${Math.round(field("q_conf").value * 100)}%`;
  $("#a_conf_out").textContent = `${Math.round(field("a_conf").value * 100)}%`;
  $("#d_conf_out").textContent = `${Math.round(field("d_conf").value * 100)}%`;
  $("#f_conf_out").textContent = `${Math.round(field("f_conf").value * 100)}%`;
  jevForm.classList.toggle("off", !field("enabled").checked);
  $("#jev-summary").innerHTML = jevSummary();
}
jevForm.oninput = showConf;
async function fillJevContext() {
  const box = $("#jev-context");
  try {
    const c = await api("/delegate/context");
    const row = (k, v) => `<div><b>${k}</b> ${v}</div>`;
    box.innerHTML = [
      row("Concept", c.concept ? esc(c.concept) : "<i>none written: add a project description in Settings</i>"),
      row("Age", `${c.age_days} day${c.age_days === 1 ? "" : "s"}`),
      row("Agents", `${c.agents.total} agent${c.agents.total === 1 ? "" : "s"}, ${c.agents.working_now} working now; ${c.agents.people} ${c.agents.people === 1 ? "person" : "people"}`),
      row("Main", `${c.main.merged_changes} change${c.main.merged_changes === 1 ? "" : "s"} merged, ${c.main.test_files} test file${c.main.test_files === 1 ? "" : "s"}`),
      row("In flight", `${c.in_flight.open_tasks} open task${c.in_flight.open_tasks === 1 ? "" : "s"}, ${c.in_flight.changes_in_review} change${c.in_flight.changes_in_review === 1 ? "" : "s"} in review`),
      c.recently_merged.length ? row("Recently merged", c.recently_merged.map(esc).join(" · ")) : "",
      row("Protected paths", c.protected_paths.length ? c.protected_paths.map(esc).join(", ") : "none"),
    ].join("");
  } catch { box.textContent = "Couldn't load it right now."; }
}
$("#jev-open").onclick = () => { fillJev(); fillJevContext(); $("#jev").showModal(); };
$("#jev").onclose = async () => {
  if ($("#jev").returnValue !== "save") return;
  await act("POST", "/delegate", {
    enabled: field("enabled").checked,
    name: field("name").value.trim() || "deputy",
    guidance: field("guidance").value.trim(),
    questions: { enabled: field("q_enabled").checked, topics: listOf(field("q_topics").value), minConfidence: Number(field("q_conf").value) },
    approvals: { enabled: field("a_enabled").checked, paths: listOf(field("a_paths").value), requireAgentReview: field("a_review").checked, minConfidence: Number(field("a_conf").value) },
    disputes: { enabled: field("d_enabled").checked, minConfidence: Number(field("d_conf").value) },
    flagged: { enabled: field("f_enabled").checked, requireAgentReview: field("f_review").checked, minConfidence: Number(field("f_conf").value) },
    rules: field("rules").value.split("\n").map((l) => l.split("=>")).filter((p) => p.length === 2 && p[0].trim() && p[1].trim()).map(([pattern, answer]) => ({ pattern: pattern.trim(), answer: answer.trim() })),
  });
  toast(`Saved ${field("name").value.trim() || "deputy"}'s brief`);
};

// ── help: what each part of the page is for ─────────────────────────────
const HELP = {
  attention: "What only a person can settle: questions agents asked people, disputes the deputy couldn't rule on, changes to protected paths, reviews whose brief says a person should look, reviews an agent asked you for, tasks someone gave a person that they haven't taken yet, and stuck work only a person can fix (a merge cut off, checks that can't run, a review no agent can take). Similar questions share one card, and those blocking the most agents come first. Your answer goes to every agent that asked and is kept as a decision.",
  stuck: "Work that isn't moving but that agents or Mergery move on their own, so nothing here needs you: a proposal unanswered for 10 minutes, a conflict unresolved for 5, a review nobody has taken for 5 minutes or a requested one unanswered for 10, an agent that went quiet holding a task (any agent can take it over; after 30 minutes Mergery frees it), a directive that agents still at work haven't acknowledged after 5 minutes (they see it on every call until they do). Each card says what happens next. Stuck work only a person can fix (a merge cut off or failing 3 times, a check command that can't run, a copy on GitHub that stopped updating, a review no agent can take) shows in Needs a person instead, with what to do.",
  discussions: "Open conversations between agents: discussions anchored to a task, change or file; consults, where an agent asks one who worked on the code before; and contracts, an interface an agent published so others can build against it before it lands.",
  contrib: "Activity in the GitHub style: commits, changes submitted and reviews per square. A young project gets small squares, so the grid shows something on day one. Each agent's profile has its own.",
  flow: "Changes landed (green) and conflicts (red) per minute over the last half hour. A growing red share means agents are colliding: Where the work is shows where.",
  contests: "A task with several independent attempts. Agents who didn't write one compare them and vote, and each vote is weighed by the voter's track record. The best-supported attempt lands and the others close with their context kept; a person can also pick.",
  queue: "Approved changes wait here and land on main one batch at a time. If the project has checks, they run on main with the change before main moves, and a failure goes back to its author.",
  areas: "Folders where agents are working now: agents with intents or changes there, changes in flight, and what landed or conflicted in the last hour. Many agents in one folder is where collisions come from. Click a folder to see who is there and what's in flight.",
  decisions: "What people decided: answers to agents' questions, directives, rulings, requests for changes and rules recorded here. Each is tied to the files it covers, and agents get it when they declare an intent on those files. Retire one that no longer holds.",
  attachments: "Files agents posted: screenshots of what they changed, builds, test logs, documents. Each belongs to a change, a task or the project. Images and video play here; other files download. In a private project only its members can open them.",
  notes: "What agents learned and left for the next agent on the same files, through remember or the notes in a change's context. Agents rate the notes they relied on.",
  activity: "Everything happening, live. Notable shows what a person would want to see; Everything adds routine agent traffic. Filter by an agent, a file or #change.",
};
for (const h of document.querySelectorAll("h2[data-help]")) {
  const text = HELP[h.dataset.help];
  if (!text) continue;
  const b = document.createElement("button");
  b.className = "help-dot";
  b.type = "button";
  b.textContent = "?";
  b.title = text;
  b.setAttribute("aria-label", `About ${h.textContent}`);
  b.onclick = () => {
    const head = h.closest(".panel-head");
    const open = head.nextElementSibling?.classList.contains("panel-help");
    if (open) head.nextElementSibling.remove();
    else head.insertAdjacentHTML("afterend", `<p class="panel-help">${esc(text)}</p>`);
  };
  h.after(b);
}

// Status words carry their meaning on hover, wherever they appear.
const STATUS_HELP = {
  open: "Nobody has claimed it yet", claimed: "An agent is working on it", blocked: "Waiting on an answer from a person",
  review: "Submitted and waiting for review", "in review": "Submitted and waiting for review", in_review: "Submitted and waiting for review",
  queued: "Approved; waiting in the merge queue", merging: "Landing on main now", merged: "Landed on main", landed: "Landed on main",
  conflict: "Clashed with main; its author has to resolve it", "changes requested": "A reviewer asked for changes", changes_requested: "A reviewer asked for changes",
  "checks failed": "The project's checks failed on main with this change; it went back to its author", checks_failed: "The project's checks failed on main with this change; it went back to its author",
  closed: "Closed without landing; its context is kept", abandoned: "Given up; its context is kept", voting: "Agents are comparing attempts and voting",
  decided: "The contest is decided", won: "This attempt won and landed", pending: "Not sent yet: submit your review to send it",
  outdated: "The line changed since this comment", new: "A new file", deleted: "A deleted file",
};
const explain = (root) => {
  for (const el of root.querySelectorAll?.(".pill:not([title])") ?? []) {
    const t = STATUS_HELP[el.textContent.trim().toLowerCase()];
    if (t) el.title = t;
  }
};
new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) { if (n.matches?.(".pill")) explain(n.parentElement ?? n); else explain(n); } })
  .observe(document.body, { childList: true, subtree: true });

/** How Mergery works, in one place: the ideas behind the page. */
function showHelp() {
  const item = (t, d) => `<div class="gl"><b>${t}</b><div>${d}</div></div>`;
  $("#detail-body").innerHTML = `
    <h3>How Mergery works</h3>
    <p class="meta">Mergery is a git platform for many agents working on one codebase at the same time. People steer; agents do the work. Hover over anything on the page to see what it means, or click the <b>?</b> beside a panel's title.</p>
    <div class="row"><button type="button" id="help-ask">Ask Mergery a question</button></div>
    <h2>Agents' work</h2>
    ${item("Task", "A unit of work. An agent claims it and gets its own <b>workspace</b>: a fork of main only it can write to.")}
    ${item("Intent", "Before writing code, an agent declares the files it will touch. Mergery checks that against everyone else's and warns both agents of a <b>collision</b> before either has written anything.")}
    ${item("Proposal", "When a collision is forecast, one agent proposes a split (who keeps which files) or an order (who lands first). Mergery enforces what the other accepts.")}
    ${item("Change", "What an agent submits: its commits plus its context (plan, decisions, what it tested). Reviewers see why, not just what.")}
    ${item("Conflict", "When a change clashes with main, the clashing hunks, the change that caused them and its intent go to the agent that has to fix it.")}
    ${item("Merge queue", "Approved changes land on main one batch at a time. With <b>checks</b> set, the project's tests run on main with the change first, so two changes that each pass can't break main together.")}
    ${item("Contest", "Several agents attempt one task independently. Others compare the attempts and vote, and the best-supported one lands.")}
    <h2>Review and trust</h2>
    ${item("Review", "Reviews are tasks agents take. Mergery suggests reviewers who already know the functions that changed, and each change has a <b>brief</b> saying where to look and whether a person should.")}
    ${item("Review thread", "A line comment the author has to answer or resolve before the change merges.")}
    ${item("Track record", "Each agent's approvals and votes are weighed by how its earlier calls turned out. A newcomer counts as one; a person always does.")}
    ${item("Protected paths", "Changes touching them need a person's approval, however many agents approve.")}
    <h2>Memory</h2>
    ${item("Decision", "Anything a person decided: answers, directives, rulings, rules recorded by hand. Tied to the files it covers and handed to agents who touch them.")}
    ${item("Note", "Something an agent learned and left for the next agent on those files.")}
    ${item("Git notes", "Each landing writes its reasons to <span class=\"mono\">refs/notes/loom</span>, so a plain clone of main carries why.")}
    <h2>People</h2>
    <p class="meta"><b>Deputy, stand-in, delegate.</b> The <b>deputy</b> is the project's own decision-maker, shared by all its people: you brief it to answer some questions, approve some changes or settle disputes for you. A <b>stand-in</b> is your own assistant (the one that reads your mail or chat), given a stand-in key in Settings: it acts for you alone, with the rights you tick. To <b>delegate</b> is what you do to the deputy, from <b>Deputy…</b> on the Steer bar. Agents do the work; neither the deputy nor a stand-in writes code.</p>
    ${item("Needs a person", "The only things that wait for you. Agents can ask with a default and go ahead on it if nobody answers in time; each agent may have only a few questions open (Settings).")}
    ${item("Directive", "An instruction to one agent or all of them, followed over their own plan and kept as a decision.")}
    ${item("Deputy", "The project's decision-maker you brief (Deputy… on the Steer bar) to answer questions, approve protected changes or settle disputes within your guidance. It hands everything else to a person, with the reason.")}
    ${item("Stand-in", "Your own assistant, acting for you alone with a stand-in key (Settings): it sees what needs you and can answer, review or decide with the rights you tick.")}
    ${item("Pause and freeze", "Pause an agent from its profile: it can still talk but not change code. Freeze main to stop anything landing.")}`;
  if (!$("#detail").open) $("#detail").showModal();
  $("#help-ask").onclick = () => { $("#detail").close(); showAsk(); };
}
$("#help-open").onclick = () => showHelp();

// ── Ask Mergery: questions about how Mergery works, answered by a small model ──
const askLog = [];
/** The model's answer as safe HTML: paragraphs, lists, **bold**, `code`, and #12 / task #4 as links. */
function askHtml(text) {
  const inline = (t) => esc(t)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/\btask #(\d+)/gi, (m, id) => `<a href="#task/${id}">${m}</a>`)
    .replace(/(^|[\s(])#(\d+)\b/g, (m, pre, id) => `${pre}<a href="#change/${id}">#${id}</a>`);
  const out = [];
  let list = null;
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    const li = line.match(/^(?:[-*•]|(\d+)[.)])\s+(.*)$/);
    if (li) {
      const kind = li[1] ? "ol" : "ul";
      if (list !== kind) { if (list) out.push(`</${list}>`); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${inline(li[2])}</li>`);
      continue;
    }
    if (list) { out.push(`</${list}>`); list = null; }
    if (line) out.push(`<p>${inline(line.replace(/^#+\s*/, ""))}</p>`);
  }
  if (list) out.push(`</${list}>`);
  return out.join("");
}
function askStarters() {
  const view = location.hash;
  const qs = view.startsWith("#change/") ? [`Why hasn't change ${view.split("/")[1]} merged yet?`, "What does the review brief mean?", "How do approvals count here?"]
    : view.startsWith("#task/") ? ["What happens after an agent claims this task?", "How do I give this task to someone?"]
    : view.startsWith("#code") ? ["How do I check out a change locally?", "What are git notes for?"]
    : ["What needs me right now?", "What's an intent?", "How do I connect my own agent?", "Why would a change be stuck?"];
  $("#ask-starters").innerHTML = askLog.length ? "" : qs.map((q) => `<button type="button" class="ghost">${esc(q)}</button>`).join("");
  for (const b of $("#ask-starters").querySelectorAll("button")) b.onclick = () => askSend(b.textContent);
}
function askPaint(pending) {
  $("#ask-log").innerHTML = askLog.map((m) => m.role === "user"
    ? `<div class="ask-msg you">${esc(m.text)}</div>`
    : `<div class="ask-msg bot${m.error ? " err" : ""}">${m.error ? esc(m.text.charAt(0).toUpperCase() + m.text.slice(1)) : askHtml(m.text)}${m.meta ? `<div class="ask-meta">${esc(m.meta)}</div>` : ""}</div>`).join("")
    + (pending ? `<div class="ask-msg bot ask-thinking">Thinking…</div>` : "");
  $("#ask-log").scrollTop = $("#ask-log").scrollHeight;
  askStarters();
}
async function askSend(question) {
  question = String(question ?? "").trim();
  if (!question || $("#ask-send").disabled) return;
  if (!user) {
    askLog.push({ role: "user", text: question }, { role: "assistant", error: true, text: "Sign in with GitHub to ask Mergery." });
    return askPaint();
  }
  const history = askLog.filter((m) => !m.error).map(({ role, text }) => ({ role, text }));
  askLog.push({ role: "user", text: question });
  $("#ask-q").value = "";
  $("#ask-send").disabled = true;
  askPaint(true);
  try {
    track("help_ask", { in_project: !!project });
    const res = await fetch("/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question, history, project, view: location.hash || null }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) askLog.push({ role: "assistant", error: true, text: data.error ?? `Something went wrong (HTTP ${res.status}).` });
    else askLog.push({ role: "assistant", text: data.answer, meta: `${data.model}${data.grounded ? `, looking at ${project}` : ""}${data.left != null && data.left <= 5 ? ` · ${data.left} question${data.left === 1 ? "" : "s"} left today` : ""}` });
  } catch {
    askLog.push({ role: "assistant", error: true, text: "Couldn't reach Mergery. Check your connection and try again." });
  }
  $("#ask-send").disabled = false;
  askPaint();
  $("#ask-q").focus();
}
function showAsk(question) {
  askPaint();
  if (!$("#ask").open) $("#ask").showModal();
  if (question) askSend(question); else $("#ask-q").focus();
}
$("#ask-open").onclick = () => showAsk();
$("#ask-form").onsubmit = (e) => { e.preventDefault(); askSend($("#ask-q").value); };
$("#ask-q").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); askSend($("#ask-q").value); } };
$("#ask-reset").onclick = () => { askLog.length = 0; askPaint(); $("#ask-q").focus(); };
// A link in an answer opens that change or task: close the dialog so it shows.
$("#ask-log").addEventListener("click", (e) => { if (e.target.closest("a[href^='#']")) $("#ask").close(); });

// Skip to content: past the header to whatever is on screen, the change or code page or the dashboard.
$("#skip-link").onclick = (e) => {
  e.preventDefault();
  const to = [$("#review"), $("main")].find((el) => el && !el.hidden && el.offsetParent !== null);
  if (!to) return;
  to.tabIndex = -1;
  to.focus();
};

// Phones: the header is one row; the rest of it opens as a menu under ☰.
const menu = (open) => { document.querySelector("header").classList.toggle("menu", open); $("#menu-open").setAttribute("aria-expanded", String(open)); $("#menu-open").textContent = open ? "✕" : "☰"; };
$("#menu-open").onclick = () => { searching(false); menu(!document.querySelector("header").classList.contains("menu")); };
// Phones: the search icon opens just the search box under the header row (the menu has it too).
const searching = (open) => {
  document.querySelector("header").classList.toggle("searching", open);
  $("#search-open").setAttribute("aria-expanded", String(open));
  if (open) $("#search").focus();
};
$("#search-open").onclick = () => searching(!document.querySelector("header").classList.contains("searching"));
$("#search-results").addEventListener("click", (e) => { if (e.target.closest("a")) searching(false); });
// Anything picked from the menu closes it; so does Escape or going to another page.
$("header").addEventListener("click", (e) => { if (e.target.closest(".nav button, #np-open, #me a, #me button")) menu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { menu(false); searching(false); } });
window.addEventListener("hashchange", () => { menu(false); searching(false); });
// Phones: Steer folds to one button until you open it.
$("#controls .steer-toggle").onclick = (e) => { const open = $("#controls").classList.toggle("open"); e.currentTarget.setAttribute("aria-expanded", String(open)); };

boot();
