import { $, S, loadingHtml, page } from "./core.js";
import { markSubnav } from "./signin.js";
import { showTab } from "./dashboard.js";

// Pages whose code loads the first time they open (page() in core.js).
const loadCode = (...a) => page("code").then((m) => m.loadCode(...a));
const loadContest = (...a) => page("task").then((m) => m.loadContest(...a));
const loadReview = (...a) => page("review").then((m) => m.loadReview(...a));
const loadTask = (...a) => page("task").then((m) => m.loadTask(...a));
const readyApprove = (...a) => page("review").then((m) => m.readyApprove(...a));
const showAccount = (...a) => page("account").then((m) => m.showAccount(...a));
const showChanges = (...a) => page("changes").then((m) => m.showChanges(...a));
const showIncident = (...a) => page("insights").then((m) => m.showIncident(...a));
const showOrg = (...a) => page("account").then((m) => m.showOrg(...a));
const showReport = (...a) => page("insights").then((m) => m.showReport(...a));
const showReviewEntry = (...a) => page("review").then((m) => m.showReviewEntry(...a));
const showScorecards = (...a) => page("insights").then((m) => m.showScorecards(...a));
const showSessions = (...a) => page("traces").then((m) => m.showSessions(...a));
const showSettings = (...a) => page("settings").then((m) => m.showSettings(...a));
const showSkills = (...a) => page("traces").then((m) => m.showSkills(...a));
const showTasks = (...a) => page("tasks").then((m) => m.showTasks(...a));
const showTeam = (...a) => page("teams").then((m) => m.showTeam(...a));
const showTeams = (...a) => page("teams").then((m) => m.showTeams(...a));

// Settings and the task list have links of their own: #settings, #settings/<section>, #tasks, #tasks/<stage>. Opening
// one adds a history entry, so Back closes it; moving between sections or stages updates the link in place.
const DIALOG_ROUTE = /^#(settings|tasks|sessions|skills|changes|teams)(?:\/([a-z0-9-]+))?$/;
// Settings and the task list need to know who's signed in; until then their route draws only the page's frame.
let pagesReady = false;
export function routeDialogs() {
  pagesReady = true;
  const r = DIALOG_ROUTE.exec(location.hash);
  if (!r) return;
  if (r[1] === "settings") showSettings(r[2] ?? null); else if (r[1] === "sessions") showSessions(); else if (r[1] === "skills") showSkills(); else if (r[1] === "changes") showChanges(r[2] ?? "open"); else if (r[1] === "teams") /^\d+$/.test(r[2] ?? "") ? showTeam(Number(r[2])) : showTeams(r[2] ?? "active"); else showTasks(r[2] ?? "");
}
/** Open Settings or the task list through its link, so the address bar and history follow. */
export function goDialog(h) { if (location.hash === `#${h}`) routeDialogs(); else location.hash = h; }
/** The link of the section or stage now showing, without a new history entry. */
export function dialogLink(h) { if (DIALOG_ROUTE.test(location.hash)) history.replaceState(null, "", `${location.pathname}${location.search}#${h}`); }
window.addEventListener("hashchange", () => { if (pagesReady && DIALOG_ROUTE.test(location.hash)) routeDialogs(); });

/**
 * Settings and the task list are full pages, like a change or the code (#settings/<group>, #tasks/<stage>), so a
 * dialog opened from them (an agent, a task's form) sits on top instead of replacing them. The frame: a way back,
 * the title, and the body each one draws into. Null when its link isn't the address any more.
 */
const PAGE_TITLE = { settings: "Settings", tasks: "Tasks", sessions: "Sessions", skills: "Skills", changes: "Changes", teams: "Teams" };
export function openPage(kind) {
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

export function showChange(id) {
  if (location.hash === `#change/${id}`) route(); else location.hash = `change/${id}`;
}
export function showContest(id) {
  if (location.hash === `#contest/${id}`) route(); else location.hash = `contest/${id}`;
}
export function showTask(id) {
  if (location.hash === `#task/${id}`) route(); else location.hash = `task/${id}`;
}

/** The tab title: the view, then the project, then Mergery ("#3 Add a limiter · ratekeeper · Mergery"), so tabs,
 * history and bookmarks say what they are. Account and org pages aren't in a project: `own` leaves it out. */
export function setTitle(view = "", own = false) {
  document.title = [view, own ? "" : S.state?.project?.displayName || S.project, "Mergery"].filter(Boolean).join(" · ");
}

export function route() {
  markSubnav();
  const page = /^#(?:account|org\/([a-z0-9-]+))$/.exec(location.hash);
  if (page) { setTitle(page[1] ? `Org ${page[1]}` : "Account", true); page[1] ? showOrg(page[1]) : showAccount(); return; }
  const ana = /^#(?:incident\/(bisect|change)\/(\d+)|(report|scorecards)(?:\/(\d+))?)$/.exec(location.hash);
  if (ana) {
    setTitle(ana[1] ? `Incident · ${ana[1] === "bisect" ? "bisect" : "change"} #${ana[2]}` : ana[3] === "report" ? "Factory report" : "Scorecards");
    ana[1] ? showIncident(ana[1], Number(ana[2])) : ana[3] === "report" ? showReport(Number(ana[4] ?? 7)) : showScorecards(Number(ana[4] ?? 30)); return;
  }
  const pg = S.project ? DIALOG_ROUTE.exec(location.hash) : null;
  if (pg) {
    setTitle(PAGE_TITLE[pg[1]]);
    S.review = null; S.code = null;
    window.scrollTo(0, 0);
    // The frame now; what's in it once sign-in has been checked (routeDialogs, also on every link change).
    if (openPage(pg[1]) && !pagesReady) $("#page-body").innerHTML = loadingHtml(`Loading ${PAGE_TITLE[pg[1]].toLowerCase()}…`);
    return;
  }
  delete $("#review").dataset.page;
  // #code/releases: main's tags and their notes, a tab of the code page.
  if (/^#code\/releases\/?$/.test(location.hash)) { setTitle("Releases · Code"); document.body.classList.add("reviewing"); $("#review").hidden = false; S.review = null; loadCode({}, "releases", ""); return; }
  const m = /^#(change|contest|task)\/(\d+)(?:\/(approve|intent|review\/(\d+)))?$/.exec(location.hash);
  const cm = /^#code(?:\/change\/(\d+)|\/workspace\/([^/]+))?(?:\/(history)|\/(tree|file)\/(.+?)(?:\/L(\d+))?)?\/?$/.exec(location.hash);
  // A first guess from the link; the change, task or contest page puts its title in once it has loaded.
  setTitle(m ? `${m[1] === "change" ? "" : m[1] === "task" ? "Task " : "Contest "}#${m[2]}` : cm ? codeTitle(cm) : "");
  document.body.classList.toggle("reviewing", !!(m || cm));
  $("#review").hidden = !(m || cm);
  if (!cm) S.code = null;
  if (!m && !cm) {
    S.review = null; $("#review").innerHTML = "";
    // #memory, #files: the dashboard, scrolled to that tab of the reference section under it.
    const tab = /^#(memory|files)$/.exec(location.hash);
    if (tab && S.project) { setTitle(tab[1] === "memory" ? "Memory" : "Files"); showTab(tab[1]); requestAnimationFrame(() => $("#more").scrollIntoView({ block: "start" })); }
    return;
  }
  if (cm) {
    S.review = null;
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
