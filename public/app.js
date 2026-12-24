// Mergery dashboard. People don't watch agents here: the page is about the work,
// what needs a person, and what is stuck. Agents are found by search.

import { $, S, esc, isSample, keyHeader, keyName, loadedPage, names, page, projectLink, recent, sampleChange, store, toast, track } from "./js/core.js";
import { loadUser, markSubnav, renderMe, showSignIn, signIn, signingIn, startImport } from "./js/signin.js";
import { addEvent, isNotable, render, showAll, showTab } from "./js/dashboard.js";
import { route, routeDialogs, setTitle } from "./js/pages.js";
import "./js/help.js";

// Pages whose code loads the first time they open (page() in core.js).
const deliverableEvent = (...a) => loadedPage("task")?.then((m) => m.deliverableEvent(...a));
const noProjectChrome = (...a) => page("account").then((m) => m.noProjectChrome(...a));
const refreshInbox = (...a) => page("account").then((m) => m.refreshInbox(...a));
const renderProjectsHome = (...a) => page("account").then((m) => m.renderProjectsHome(...a));
const reviewEvent = (...a) => loadedPage("review")?.then((m) => m.reviewEvent(...a));
const showAsk = (...a) => page("ask").then((m) => m.showAsk(...a));
const showInbox = (...a) => page("account").then((m) => m.showInbox(...a));
const showInvite = (...a) => page("account").then((m) => m.showInvite(...a));
const showNewJoinCode = (...a) => page("connect").then((m) => m.showNewJoinCode(...a));
const showNewProject = (...a) => page("newproject").then((m) => m.showNewProject(...a));
const showSkill = (...a) => page("connect").then((m) => m.showSkill(...a));
const showWork = (...a) => page("work").then((m) => m.showWork(...a));

/** A join code made on the page before this one, waiting to be shown (showNewJoinCode). */
const newJoinWaiting = () => { try { return !!sessionStorage.getItem("loom-new-join"); } catch { return false; } };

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

async function boot() {
  await loadUser();
  // The Inbox count, across every project you belong to; it opens straight away from an #inbox link.
  if (S.user) { refreshInbox(); setInterval(refreshInbox, 120_000); if (location.hash === "#inbox") showInbox(); }
  // Visitor counts (public/ga.js): the app reports one fixed path, never a project name or query.
  window.mergeryAnalytics?.start(S.auth.analytics, "/app");
  window.mergeryAnalytics?.event("app_open", { signed_in: !!S.user });
  // The sign-in funnel: started here, finished when the page comes back signed in.
  try { if (sessionStorage.getItem("mergery-signing-in")) { sessionStorage.removeItem("mergery-signing-in"); if (S.user) window.mergeryAnalytics?.event("login", { method: "GitHub" }); } } catch {}
  document.addEventListener("click", (e) => { if (e.target.closest?.('a[href^="/auth/github"]')) signingIn(); });
  const invite = new URLSearchParams(location.search).get("invite");
  if (invite) showInvite(invite);
  const importing = new URLSearchParams(location.search).get("import");
  if (importing) {
    const rest = new URLSearchParams(location.search);
    if (S.user) { rest.delete("import"); history.replaceState(null, "", `${location.pathname}${rest.size ? `?${rest}` : ""}${location.hash}`); }
    startImport(importing);
  }
  const projects = await fetch(`/api/projects${S.user ? "?mine=1" : ""}`).then((r) => r.json());
  const showcase = (S.auth.showcase ?? []).filter((n) => projects.some((p) => p.name === n && !p.private));
  // Signed in with one project of your own, open it; with several, land on the projects home (what needs you in
  // each); with none yet, the empty page says how to start one, rather than dropping you into a stranger's project
  // as "not a member". Signed out, the showcase.
  const mine = S.user ? projects.filter((p) => p.mine) : [];
  if (!S.project) S.project = S.user ? (mine.length === 1 ? mine[0].name : undefined) : showcase[0] ?? projects.at(-1)?.name;
  if (!location.hash) setTitle();
  // Signed out, the picker offers the showcase projects rather than everyone's.
  const listed = () => !S.user && showcase.length ? projects.filter((p) => showcase.includes(p.name) || p.name === S.project) : projects;
  // With several projects of your own, the picker leads back to the projects home.
  const fillPicker = () => {
    const here = listed().some((p) => p.name === S.project);
    const home = mine.length > 1 ? `<option value="" ${here ? "" : "selected"}>All your projects</option>` : "";
    $("#project").innerHTML = (home || (here ? "" : `<option value="" selected disabled>${listed().length ? "Open a project…" : "No projects"}</option>`)) + listed().map((p) => `<option value="${esc(p.name)}" ${p.name === S.project ? "selected" : ""}>${esc(p.name)}${p.private ? " (private)" : ""}</option>`).join("");
  };
  fillPicker();
  $("#project").onchange = (e) => { if (e.target.value) location.search = `?project=${e.target.value}`; else location.href = "/"; };
  if (!S.project && mine.length > 1) {
    renderProjectsHome();
    renderMe();
    if (location.hash) route();
    return;
  }
  if (!S.project) {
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
  const probe = await fetch(`/api/projects/${S.project}/delegate`, { headers: keyHeader() });
  if (probe.status === 404) {
    renderProjectMissing(S.user ? mine : projects.filter((p) => showcase.includes(p.name)));
    renderMe();
    if (location.hash) route();
    return;
  }
  // A project you can open that the list didn't have (one your agent key reaches): add it to the picker now that
  // it's known to exist, so a typo never lands there.
  if (!projects.some((p) => p.name === S.project)) { projects.push({ name: S.project }); fillPicker(); }
  connect();
  // Connect an agent's code (and what it imports) loads only when a join code made on the last page is waiting.
  signIn().then(() => { if (newJoinWaiting()) showNewJoinCode(); routeDialogs(); });
  renderTour(projects, showcase);
}

/** ?project=<name> that doesn't exist, or that you can't see: the projects you can open, and a way to make it. */
function renderProjectMissing(others) {
  $("#more").hidden = true;
  const slug = String(S.project).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  $("main").innerHTML = `<div class="empty missing">
    <p>There's no project called <b>${esc(S.project)}</b> that you can see. It doesn't exist, or it's private${S.user ? " and you're not a member: ask one of its owners to add you" : ": sign in if you're a member"}.</p>
    <div class="row">${S.user ? "" : `<button id="private-signin">Sign in</button>`}${slug ? `<button class="${S.user ? "" : "ghost"}" id="missing-create">Create ${esc(slug)}</button>` : ""}</div>
    ${others.length ? `<p class="meta">${S.user ? "Your projects" : "Projects you can look at"}:</p><ul class="missing-list">${others.map((p) => `<li>${projectLink(p.name)}${p.private ? ` <span class="meta">private</span>` : ""}</li>`).join("")}</ul>` : ""}
  </div>`;
  if ($("#private-signin")) $("#private-signin").onclick = () => showSignIn("Private projects are visible only to their members.");
  if ($("#missing-create")) $("#missing-create").onclick = () => showNewProject({ fields: { "#np-name": slug }, checked: [] });
}

/** For a first-time, signed-out visitor: what Mergery is, and the projects worth opening. */
function renderTour(projects, showcase) {
  if (isSample()) return renderSampleNote();
  let dismissed = false;
  try { dismissed = localStorage.getItem("loom-tour") === "off"; } catch {}
  if (dismissed || S.user || store.get(keyName()) || !showcase.length) return;
  const desc = (n) => projects.find((p) => p.name === n)?.description ?? "";
  $("#tour").innerHTML = `
    <span class="tour-text"><b>Mergery is git for agents:</b> many coding agents share one repository, and you review what they decided, not every line. <a href="/welcome">How it works</a>. These projects were built by agents working at the same time:</span>
    ${showcase.map((n) => `<a href="?project=${encodeURIComponent(n)}" class="${n === S.project ? "on" : ""}" title="${esc(desc(n))}">${esc(n)}</a>`).join("")}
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
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/projects/${S.project}/ws${key ? `?key=${encodeURIComponent(key)}` : ""}`);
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
      const first = !S.state;
      S.state = msg.overview;
      Object.assign(names, S.state.names);
      if (first) { S.lastSeq = S.state.lastSeq; for (const e of [...S.state.notable].reverse()) recent.push(e); }
      render();
    } else if (msg.kind === "event") onEvent(msg.event);
  };
}

// The overview isn't asked for here: having asked once on connect, the page gets it pushed
// by the project, computed once a second for every open page however many events arrive.
function onEvent(e) {
  if (e.seq <= S.lastSeq) return;
  S.lastSeq = e.seq;
  if (e.type === "agent.joined" && e.actor) names[e.actor] = e.data?.name ?? names[e.actor];
  recent.push(e);
  if (recent.length > 2000) recent.splice(0, recent.length - 2000);
  if (showAll || isNotable(e)) addEvent(e, true);
  reviewEvent(e);
  deliverableEvent(e);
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
$("#skill-open").onclick = () => showSkill();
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
$("#inbox-open").onclick = () => { if (location.hash === "#inbox") showInbox(); else location.hash = "inbox"; };
window.addEventListener("hashchange", () => { if (location.hash === "#inbox") showInbox(); });
$("#detail").addEventListener("close", () => { if (location.hash === "#inbox") history.replaceState(null, "", `${location.pathname}${location.search}`); });
$("#work-open").onclick = () => showWork();
$("#jev-open").onclick = () => page("deputy").then((m) => { m.fillJev(); m.fillJevContext(); $("#jev").showModal(); });
$("#ask-open").onclick = () => showAsk();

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
