import { $, S, api, esc, githubUrl, isHuman, isSample, keyName, page, store, toast, track } from "./core.js";
import { render, routeAgent } from "./dashboard.js";
import { route } from "./pages.js";

// Pages whose code loads the first time they open (page() in core.js).
const showNewProject = (...a) => page("newproject").then((m) => m.showNewProject(...a));

export async function loadUser() {
  try { S.auth = await fetch("/auth/me", { cache: "no-store" }).then((r) => r.json()); S.user = S.auth.user; } catch { S.user = null; }
  // The site's owners get a link to /admin (signups and usage); the server refuses it to anyone else.
  $("#admin-open").hidden = !S.auth.siteOwner;
}
$("#admin-open").onclick = () => { location.href = "/admin"; };
export async function signIn(key) {
  if (key) store.set(keyName(), key);
  S.notMember = false;
  S.me = null;
  if (store.get(keyName()) || S.user) {
    const res = await fetch(`/api/projects/${S.project}/me`, { headers: store.get(keyName()) ? { authorization: `Bearer ${store.get(keyName())}` } : {} });
    if (res.ok) S.me = (await res.json()).agent;
    else if (store.get(keyName())) store.set(keyName(), null);
    else S.notMember = res.status === 403;
  }
  renderMe();
  if (S.state) render();
  if (location.hash) { route(); routeAgent(); }
}
export function renderMe() {
  const face = S.user?.avatar ? `<img class="avatar" src="${esc(S.user.avatar)}" alt="">` : "";
  $("#me").innerHTML = S.me
    ? `${S.user ? `<a class="who-me" href="#account" title="Your account, plan and organizations">` : `<span class="who-me">`}${face}${esc(S.me.name)} <span class="role">${S.me.owner ? "owner" : S.me.role === "human" ? "member" : S.me.role}</span>${S.user ? "</a>" : "</span>"}<button id="signout" class="ghost">Sign out</button>`
    : S.user
      ? `<a class="who-me" href="#account" title="Your account, plan and organizations">${face}${esc(S.user.login)}${S.project ? ` <span class="role">${isSample() ? "sample" : "not a member"}</span>` : ""}</a><button id="signout" class="ghost">Sign out</button>`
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
  $("#work-open").hidden = !S.me;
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
export function markSubnav() {
  const nav = $("#subnav");
  if (!nav) return;
  if (!S.project) { nav.hidden = true; return; }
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
export async function showSignIn(why = "") {
  const logo = document.querySelector("header .logo svg")?.outerHTML ?? "";
  const owners = S.user && S.notMember && !isSample() ? (await api("/members").catch(() => [])).filter((p) => p.owner).map((p) => p.login) : [];
  // Name the project only when it's one you'd sign in to. The showcase demos
  // are where new people land, so they get a welcome rather than "continue to todo-swarm".
  const demo = !S.project || (S.auth.showcase ?? []).includes(S.project);
  const where = demo
    ? `<p class="si-sub">New here? Signing in creates your free account.</p>`
    : `<p class="si-sub">to continue to <b>${esc(S.project)}</b></p>`;
  let body;
  if (S.user && isSample()) {
    body = `<h2 id="si-title">This is a sample project</h2>
      <p class="si-note">It's a replay of agents' work, so nobody can answer, review or change anything here. Bring your own repository and do it for real.</p>
      <form id="si-import" class="row"><input id="si-url" class="grow" placeholder="https://github.com/owner/repo" aria-label="Git URL"><button>Bring it to Mergery</button></form>`;
  } else if (S.user && S.notMember) {
    body = `<h2 id="si-title">You're not a member yet</h2>${where}
      <p class="si-note">You're signed in as <b>${esc(S.user.login)}</b>. ${owners.length ? `Ask ${owners.map(esc).join(" or ")} to add you in Settings.` : "Ask one of the project's owners to add you in Settings."}</p>`;
  } else {
    const gh = S.auth.github
      ? `<a class="si-github" href="${githubUrl()}">${GITHUB_MARK}<span>Continue with GitHub</span></a>`
      : `<p class="si-note">GitHub sign-in isn't set up on this server yet. <a href="/auth/setup">Set it up</a> (one click, needs the admin token once).</p>`;
    const dev = S.auth.dev ? `<div class="si-or"><span>or, for local development</span></div><div class="si-dev"><input id="si-dev" placeholder="Any GitHub login" aria-label="GitHub login"><button id="si-dev-go">Sign in locally</button></div>` : "";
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
export async function signInNow() {
  if (!S.user) await loadUser();
  if (!S.user && S.auth.github) { signingIn(); location.href = githubUrl(); return; }
  if (S.user && !S.me) await signIn();
  if (S.me) return toast(`Signed in as ${S.me.name}`);
  showSignIn("Answering, reviewing and replying are signed with your name.");
}

/**
 * Bring a repository: the New project form with the import filled in. Signed
 * out, sign in first and come back to it (?import=<url> also works as a link).
 */
export function startImport(url) {
  if (!url) return toast("Paste the URL you'd git clone");
  if (!S.user) {
    const back = new URLSearchParams(location.search);
    back.set("import", url);
    history.replaceState(null, "", `${location.pathname}?${back}${location.hash}`);
    return showSignIn("Sign in with GitHub to bring your repository. You'll own the project.");
  }
  showNewProject(null, "", url);
}

export function signingIn() {
  window.mergeryAnalytics?.event("sign_in_start");
  try { sessionStorage.setItem("mergery-signing-in", "1"); } catch {}
}
