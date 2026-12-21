// People sign in with GitHub; agents keep their keys.
// A session is a signed cookie (HMAC-SHA256 with LOOM_SECRET_KEY, else
// LOOM_ADMIN_TOKEN), so the Worker needs no session store. The Worker checks
// it and passes the person on to a project as the x-loom-user header, which it
// always strips from incoming requests first.

import type { Env } from "./env";
import { regions } from "./residency";
import { seal, unseal } from "./secrets";
import { githubRepo, repoVisible, sourceUrl, type GitHubRepo } from "./importer";
import { SAMPLE_PROJECT, sampleFeatured } from "./sample";
import { TOKEN_PREFIX, deviceOf, hashToken } from "./personal";

export interface User {
  /** Stable identity: "github:<lowercase login>". */
  id: string;
  login: string;
  name: string;
  avatar: string;
}

const SESSION = "loom_session";
const STATE = "loom_oauth";
/** A person's own GitHub token, sealed, kept briefly so an import can read their private repositories. */
const GRANT = "loom_gh";
const GRANT_MINUTES = 15;
const SESSION_DAYS = 30;
export const USER_HEADER = "x-loom-user";

const enc = new TextEncoder();
const b64url = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Whether a presented secret equals the expected one, in time that doesn't depend on where they differ. */
export async function sameSecret(given: string | null | undefined, expected: string | null | undefined): Promise<boolean> {
  if (!given || !expected) return false;
  const [a, b] = await Promise.all([given, expected].map((x) => crypto.subtle.digest("SHA-256", enc.encode(x))));
  return crypto.subtle.timingSafeEqual(a, b);
}

/** Whether a request carries the admin token as its bearer token. */
export async function isAdmin(env: Env, req: Request): Promise<boolean> {
  return sameSecret((req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""), env.LOOM_ADMIN_TOKEN);
}

export function signingSecret(env: Env): string | undefined {
  return env.LOOM_SECRET_KEY ?? env.LOOM_ADMIN_TOKEN;
}

// The purpose keys the signature, so a token made for one use (a session, an MCP sign-in) never passes as another.
async function hmac(env: Env, data: string, purpose = "loom-session"): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(`${purpose}:${signingSecret(env)}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
}

export async function signed(env: Env, payload: object, purpose?: string): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  return `${body}.${await hmac(env, body, purpose)}`;
}

/** A token's payload, if it was signed here for this purpose and hasn't expired. */
export async function verified<T>(env: Env, token: string | undefined, purpose?: string): Promise<T | null> {
  if (!token || !signingSecret(env)) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig || (await hmac(env, body, purpose)) !== sig) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(unb64url(body)));
    return data.exp && data.exp > Date.now() ? (data as T) : null;
  } catch {
    return null;
  }
}

function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
}

function setCookie(req: Request, name: string, value: string, maxAge: number): string {
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/**
 * The GitHub token a signed-in person granted for reading their repositories,
 * if it is still fresh and theirs. Mergery asks for it only when an import needs
 * it, keeps it sealed in a short-lived cookie in their own browser, and never
 * stores it.
 */
export async function githubGrant(env: Env, req: Request, user: User): Promise<string | null> {
  const raw = cookie(req, GRANT);
  if (!raw) return null;
  try {
    const row = JSON.parse(raw);
    const plain = await unseal(env, "__github-grant", { ct: row.ct, iv: row.iv, sealed_by: row.by });
    const g = plain ? JSON.parse(plain) : null;
    return g && g.user === user.id && g.exp > Date.now() ? g.token : null;
  } catch {
    return null;
  }
}

/** The Set-Cookie header that hands a person's GitHub token to their next imports, for a few minutes. */
export async function grantCookie(env: Env, req: Request, user: User, token: string): Promise<string> {
  const sealed = await seal(env, "__github-grant", JSON.stringify({ token, user: user.id, exp: Date.now() + GRANT_MINUTES * 60_000 }));
  return setCookie(req, GRANT, JSON.stringify(sealed), GRANT_MINUTES * 60);
}

type Session = User & { exp: number; sid?: string; iat?: number };

/** The registry, which keeps people's sessions and tokens (src/personal.ts). */
const people = (env: Env, path: string, init?: RequestInit) => env.PROJECT.get(env.PROJECT.idFromName("__registry")).fetch(`https://do/registry/${path}`, init);

/**
 * Whether a signed cookie still counts: its person may have signed it out from
 * another browser. Asked of the registry at most once a minute per session in
 * each isolate; if the registry can't be reached, the signature alone counts.
 */
const sessionChecks = new Map<string, { ok: boolean; at: number }>();
const SESSION_CHECK_MS = 60_000;
async function sessionLive(env: Env, s: Session): Promise<boolean> {
  const key = `${s.login}:${s.sid ?? ""}:${s.iat ?? 0}`;
  const hit = sessionChecks.get(key);
  if (hit && Date.now() - hit.at < SESSION_CHECK_MS) return hit.ok;
  try {
    const q = new URLSearchParams({ login: s.login.toLowerCase(), sid: s.sid ?? "", iat: String(s.iat ?? 0) });
    const r = await people(env, `session?${q}`).then((r) => r.json<{ ok: boolean }>());
    if (sessionChecks.size > 5000) sessionChecks.clear();
    sessionChecks.set(key, { ok: !!r.ok, at: Date.now() });
    return !!r.ok;
  } catch {
    return true;
  }
}

/** After a sign-out from the account page: this isolate asks the registry again instead of trusting what it remembered. */
export function forgetSessionChecks() {
  sessionChecks.clear();
}

/** The signed-in person, if the request carries a valid session that hasn't been signed out. */
export async function sessionUser(env: Env, req: Request): Promise<User | null> {
  const s = await verified<Session>(env, cookie(req, SESSION));
  if (!s || !(await sessionLive(env, s))) return null;
  return { id: s.id, login: s.login, name: s.name, avatar: s.avatar };
}

/** The id of the browser session a request carries, so the account page can mark it and keep it. */
export async function sessionId(env: Env, req: Request): Promise<string | null> {
  return (await verified<Session>(env, cookie(req, SESSION)))?.sid ?? null;
}

/** Whether a request's bearer token is a personal token (mergery_pat_…), rather than an agent key. */
export function personalToken(req: Request): string | null {
  const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  return t.startsWith(TOKEN_PREFIX) ? t : null;
}

/** The person a personal token belongs to, if it's live. Only its hash leaves the Worker. */
export async function tokenUser(env: Env, token: string): Promise<User | null> {
  const r = await people(env, `token?hash=${await hashToken(token)}`).then((r) => r.json<{ login: string | null; name?: string; avatar?: string }>()).catch(() => ({ login: null }));
  return r.login ? { id: `github:${r.login}`, login: r.login, name: r.name ?? r.login, avatar: r.avatar ?? "" } : null;
}

/** Mergery's own registry, where the GitHub app it created for itself is kept. */
export type Registry = (path: string, init?: RequestInit) => Promise<Response>;

interface GitHubApp { client_id: string; client_secret: string; slug?: string; html_url?: string }

/** Where a person installs Mergery's GitHub app on their repositories, when Mergery knows its name. */
function installUrl(env: Env, app: GitHubApp | null): string | null {
  const slug = env.GITHUB_APP_SLUG ?? app?.slug;
  return slug ? `https://github.com/apps/${slug}/installations/new` : null;
}
let cachedApp: GitHubApp | null = null;

/** GitHub sign-in credentials: from Worker secrets, or from the app Mergery created for itself. */
async function githubApp(env: Env, registry: Registry): Promise<GitHubApp | null> {
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) return { client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET };
  if (cachedApp) return cachedApp;
  const app = await registry("/registry/github").then((r) => r.json<GitHubApp | null>()).catch(() => null);
  if (app?.client_id) cachedApp = app;
  return cachedApp;
}

export const page = (title: string, body: string) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<link rel="stylesheet" href="/style.css"><body class="setup"><main class="setup-card"><h3>${title}</h3>${body}</main></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
export const escHtml = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
export const devLogin = (env: Env) => env.LOOM_DEV_LOGIN === "1";

type CodeExchange = { access_token?: string; error?: string; error_description?: string; message?: string; status: number; keys?: string[] };

/** One POST to GitHub's token endpoint, answered as status and raw text. The Worker calls it directly,
 *  and a Durable Object elsewhere calls it when github.com has rate-limited this location's egress. */
export async function githubTokenRequest(form: string): Promise<{ status: number; text: string }> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "mergery" },
    body: form,
  });
  return { status: res.status, text: await res.text() };
}

function readExchange({ status, text }: { status: number; text: string }): CodeExchange {
  let data: any = null;
  try { data = JSON.parse(text); } catch {}
  if (!data || typeof data !== "object") {
    // Some proxies and older paths answer form-encoded even when asked for JSON.
    const form = new URLSearchParams(text);
    data = form.has("access_token") || form.has("error") ? Object.fromEntries(form) : { message: text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) || undefined };
  }
  return { ...data, status, keys: Object.keys(data) };
}

/** Where to retry from when github.com turns this location away. Each name is a Durable Object
 *  created with that location hint, so its requests leave Cloudflare from a different place. */
const EGRESS_HINTS: DurableObjectLocationHint[] = ["enam", "wnam", "weur"];

/** Trade an OAuth code for a user token. github.com rate-limits by IP, and Workers share egress IPs,
 *  so a 429 (or 403) from here is retried from Durable Objects in other regions. A refused request
 *  doesn't use up the code, so the retry can still succeed. */
async function exchangeCode(env: Env, gh: GitHubApp, code: string, redirect_uri: string): Promise<CodeExchange> {
  const form = new URLSearchParams({ client_id: gh.client_id, client_secret: gh.client_secret, code, redirect_uri }).toString();
  let tok = readExchange(await githubTokenRequest(form));
  for (const hint of EGRESS_HINTS) {
    if (tok.status !== 429 && tok.status !== 403) break;
    console.log("github code exchange turned away here; retrying from", hint, tok.status);
    try {
      const stub = env.PROJECT.get(env.PROJECT.idFromName(`__egress-${hint}`), { locationHint: hint });
      const res = await stub.fetch("https://do/egress/github-token", { method: "POST", body: JSON.stringify({ form }) });
      if (!res.ok) continue;
      tok = readExchange(await res.json<{ status: number; text: string }>());
    } catch (e) {
      console.log("egress retry failed", hint, String(e));
    }
  }
  return tok;
}

export const safeReturn = (r: string | null) => (r && r.startsWith("/") && !r.startsWith("//") ? r : "/");

const randomSid = () => b64url(crypto.getRandomValues(new Uint8Array(18)));

async function startSession(env: Env, req: Request, user: User, to: string, registry?: Registry): Promise<Response> {
  // Count the sign-in for the admin page; a failure here never stops anyone signing in.
  if (registry) await registry("/registry/signin", { method: "POST", body: JSON.stringify({ login: user.login, name: user.name, avatar: user.avatar }) }).catch(() => null);
  // Each sign-in is a session of its own, listed on the account page, where it can be signed out from anywhere.
  const sid = randomSid(), iat = Date.now(), exp = iat + SESSION_DAYS * 86400_000;
  await people(env, "sessions", { method: "POST", body: JSON.stringify({ login: user.login.toLowerCase(), sid, device: deviceOf(req.headers.get("user-agent")), expiresAt: exp }) }).catch(() => null);
  const token = await signed(env, { ...user, exp, sid, iat });
  const headers = new Headers({ location: to });
  headers.append("set-cookie", setCookie(req, SESSION, token, SESSION_DAYS * 86400));
  headers.append("set-cookie", setCookie(req, STATE, "", 0));
  return new Response(null, { status: 302, headers });
}

/**
 * The change the landing page shows off: LOOM_FEATURED is "<project>/<change id>",
 * a change whose Intent view a visitor can open (a public project with published traces).
 */
/** The site's analytics settings for /auth/me: a GA4 measurement ID (G-…) or Tag Manager container (GTM-…), when set and well formed, and
 *  whether this visitor needs consent first (EU/EEA, by Cloudflare's country). Never anything about the user. */
export function analytics(env: Env, req: Request): { id: string; consent: boolean } | null {
  const id = (env.LOOM_GA_ID ?? "").trim();
  if (!/^(G|GTM)-[A-Z0-9]{4,16}$/.test(id)) return null;
  const cf = (req as Request & { cf?: { isEUCountry?: string } }).cf;
  return { id, consent: cf?.isEUCountry === "1" };
}

/** The projects a signed-out visitor is shown: the sample first, then LOOM_SHOWCASE. */
export function showcase(env: Env): string[] {
  return [SAMPLE_PROJECT, ...(env.LOOM_SHOWCASE ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== SAMPLE_PROJECT)];
}

export function featuredLink(env: Env): string | null {
  // Unset, the landing page links to the sample project's featured change (src/sample.ts).
  const m = /^([a-z0-9][a-z0-9-]{1,40})\/(\d+)$/.exec((env.LOOM_FEATURED ?? "").trim() || sampleFeatured());
  return m ? `/?project=${m[1]}#change/${m[2]}/intent` : null;
}

/** /auth/* routes, or null when the path isn't one. */
export async function handleAuth(env: Env, req: Request, registry: Registry): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (!path.startsWith("/auth/")) return null;

  if (path === "/auth/me") {
    const app = await githubApp(env, registry);
    const me = await sessionUser(env, req);
    // siteOwner: the server's owners (LOOM_OWNERS) get an Admin link to /admin in the menu.
    const siteOwner = !!me && (env.LOOM_OWNERS ?? "").split(",").map((l) => l.trim().toLowerCase()).includes(me.login.toLowerCase());
    return Response.json({ user: me, siteOwner, github: !!app, githubInstall: installUrl(env, app), repoAccess: !!(me && (await githubGrant(env, req, me))), dev: devLogin(env), showcase: showcase(env), sample: SAMPLE_PROJECT, featured: featuredLink(env), regions: regions(env), analytics: analytics(env, req) }, { headers: { "cache-control": "no-store" } });
  }

  if (path === "/auth/logout" && req.method === "POST") {
    // This session can't come back, even if a copy of its cookie is somewhere else.
    const s = await verified<Session>(env, cookie(req, SESSION));
    if (s?.sid) { await people(env, `sessions?${new URLSearchParams({ login: s.login.toLowerCase(), sid: s.sid })}`, { method: "DELETE" }).catch(() => null); forgetSessionChecks(); }
    // Expire the session cookie, and ask the browser to drop this site's cookies outright.
    const headers = new Headers({ "cache-control": "no-store", "clear-site-data": '"cookies"' });
    headers.append("set-cookie", setCookie(req, SESSION, "", 0));
    headers.append("set-cookie", setCookie(req, STATE, "", 0));
    headers.append("set-cookie", setCookie(req, GRANT, "", 0));
    return new Response(null, { status: 204, headers });
  }

  if (!signingSecret(env)) return Response.json({ error: "set LOOM_SECRET_KEY on the Worker first" }, { status: 503 });

  // Local development only: sign in as anyone, no GitHub app needed.
  if (path === "/auth/dev" && devLogin(env)) {
    const login = (url.searchParams.get("login") ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "");
    if (!login) return Response.json({ error: "add ?login=" }, { status: 400 });
    return startSession(env, req, { id: `github:${login}`, login, name: login, avatar: "" }, safeReturn(url.searchParams.get("return")), registry);
  }

  // One-click setup: Mergery asks GitHub to create a GitHub app for it (the
  // manifest flow), then keeps the app's client ID and secret itself. Needs
  // the admin token once, so nobody else can claim sign-in for this server.
  if (path === "/auth/setup") {
    const existing = await githubApp(env, registry);
    if (existing) return page("GitHub sign-in is set up", `<p>Mergery signs people in with ${existing.html_url ? `<a href="${escHtml(existing.html_url)}">its GitHub app</a>` : "GitHub"}.</p><p><a class="button" href="/auth/github">Sign in with GitHub</a></p>`);
    if (req.method !== "POST") {
      return page("Set up GitHub sign-in", `<p>Mergery will ask GitHub to create a small GitHub app for this server. It lets people sign in, and, on the repositories someone chooses to install it on, read code and issues so they can import them. You'll approve it on GitHub, and that's it.</p>
<form method="post"><label>Admin token (one last time) <input name="token" type="password" autocomplete="off" required></label>
<label>Create it under a GitHub organization (optional) <input name="org" placeholder="e.g. GeraniumLabs"></label>
<p><button>Create Mergery's GitHub app</button></p></form>`);
    }
    const form = await req.formData();
    if (!(await sameSecret(form.get("token") as string | null, env.LOOM_ADMIN_TOKEN))) return page("That isn't the admin token", `<p><a href="/auth/setup">Try again</a></p>`);
    const org = String(form.get("org") ?? "").trim().replace(/[^A-Za-z0-9-]/g, "");
    const state = await signed(env, { setup: true, exp: Date.now() + 30 * 60_000 });
    const host = url.hostname.split(".");
    const manifest = {
      name: `Mergery ${host.length > 2 ? host[1] : host[0]}`.slice(0, 34),
      url: url.origin,
      redirect_url: `${url.origin}/auth/github/setup-done`,
      callback_urls: [`${url.origin}/auth/github/callback`],
      public: true,
      // Read-only, and only on repositories people choose to install it on: so they can import their private repositories and issues.
      default_permissions: { contents: "read", issues: "read" },
      setup_url: `${url.origin}/auth/github/installed`,
      setup_on_update: true,
    };
    const target = org ? `https://github.com/organizations/${org}/settings/apps/new` : "https://github.com/settings/apps/new";
    return page("Opening GitHub…", `<form id="go" method="post" action="${target}?state=${encodeURIComponent(state)}"><input type="hidden" name="manifest" value="${escHtml(JSON.stringify(manifest))}"><button>Continue to GitHub</button></form><script>document.getElementById("go").submit()</script>`);
  }

  if (path === "/auth/github/setup-done") {
    const ok = await verified<{ setup: boolean }>(env, url.searchParams.get("state") ?? undefined);
    const code = url.searchParams.get("code");
    if (!ok?.setup || !code) return page("Setup expired", `<p><a href="/auth/setup">Start again</a></p>`);
    const res = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST", headers: { accept: "application/vnd.github+json", "user-agent": "loom" },
    });
    const app = await res.json<any>();
    if (!res.ok || !app.client_id || !app.client_secret) return page("GitHub didn't finish creating the app", `<p>${escHtml(app.message ?? `HTTP ${res.status}`)}</p><p><a href="/auth/setup">Try again</a></p>`);
    await registry("/registry/github", { method: "PUT", body: JSON.stringify({ client_id: app.client_id, client_secret: app.client_secret, slug: app.slug, html_url: app.html_url }) });
    cachedApp = null;
    return page("GitHub sign-in is ready", `<p>Mergery created <b>${escHtml(app.name ?? "its GitHub app")}</b>. People can now sign in with GitHub.</p><p><a class="button" href="/auth/github">Sign in with GitHub</a></p>`);
  }

  // After someone installs the app on their repositories, GitHub sends them here.
  // Before an import: can Mergery read this GitHub repository, and if not, what would let it?
  if (path === "/auth/github/access") {
    const me = await sessionUser(env, req);
    if (!me) return Response.json({ error: "sign in first" }, { status: 401 });
    let gh: GitHubRepo | null = null;
    try { gh = githubRepo(sourceUrl(url.searchParams.get("url") ?? "")); } catch {}
    if (!gh) return Response.json({ access: "unknown" });
    const repo = `${gh.owner}/${gh.repo}`;
    if ((await repoVisible(gh, { api: env.GITHUB_API_URL })) === "ok") return Response.json({ access: "ok", repo });
    const token = await githubGrant(env, req, me);
    if (!token) return Response.json({ access: "grant", repo });
    const seen = await repoVisible(gh, { token, api: env.GITHUB_API_URL });
    if (seen === "denied") return Response.json({ access: "grant", repo });
    if (seen === "hidden") return Response.json({ access: installUrl(env, await githubApp(env, registry)) ? "install" : "missing", repo });
    return Response.json({ access: seen === "ok" ? "ok" : "unknown", repo });
  }

  if (path === "/auth/github/installed") {
    // Installs started from the import form carry where to go back to, and the form picks up from there.
    const back = url.searchParams.get("state");
    if (back) return new Response(null, { status: 302, headers: { location: safeReturn(back) } });
    return page("Mergery can read those repositories now", `<p>Go back to Mergery and create the project again. The import uses your GitHub access, so you don't need a token.</p><p><a class="button" href="/">Back to Mergery</a></p>`);
  }

  // Sign in (or, with ?grant=repo, let an import read the person's repositories as them).
  if (path === "/auth/github") {
    const gh = await githubApp(env, registry);
    if (!gh) return page("GitHub sign-in isn't set up yet", `<p><a class="button" href="/auth/setup">Set it up</a></p>`);
    const grant = url.searchParams.get("grant") === "repo";
    if (grant && !(await sessionUser(env, req))) return Response.json({ error: "sign in first" }, { status: 401 });
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const state = await signed(env, { nonce, to: safeReturn(url.searchParams.get("return")), grant, exp: Date.now() + 10 * 60_000 });
    const go = new URL("https://github.com/login/oauth/authorize");
    go.searchParams.set("client_id", gh.client_id);
    go.searchParams.set("redirect_uri", `${url.origin}/auth/github/callback`);
    // A GitHub app ignores scopes and gets what it was installed with; an OAuth app needs "repo" to read private repositories.
    go.searchParams.set("scope", grant ? "read:user repo" : "read:user");
    go.searchParams.set("state", nonce);
    go.searchParams.set("allow_signup", "true");
    return new Response(null, { status: 302, headers: { location: go.toString(), "set-cookie": setCookie(req, STATE, state, 600) } });
  }

  if (path === "/auth/github/callback") {
    const gh = await githubApp(env, registry);
    if (!gh) return page("GitHub sign-in isn't set up yet", `<p><a class="button" href="/auth/setup">Set it up</a></p>`);
    const state = await verified<{ nonce: string; to: string; grant?: boolean }>(env, cookie(req, STATE));
    const code = url.searchParams.get("code");
    if (!state || !code || url.searchParams.get("state") !== state.nonce) return Response.json({ error: "sign-in expired or was tampered with; try again" }, { status: 400 });
    const tok = await exchangeCode(env, gh, code, `${url.origin}/auth/github/callback`);
    if (!tok.access_token) {
      console.log("github code exchange failed", JSON.stringify({ status: tok.status, error: tok.error, description: tok.error_description, message: tok.message, keys: tok.keys }));
      const why = tok.error_description || tok.error || tok.message || `HTTP ${tok.status}, no token`;
      return Response.json({ error: `GitHub refused the sign-in (${why})` }, { status: 400 });
    }
    const profile = await fetch("https://api.github.com/user", {
      headers: { authorization: `Bearer ${tok.access_token}`, accept: "application/vnd.github+json", "user-agent": "loom" },
    }).then((r) => r.json<any>());
    if (!profile.login) return Response.json({ error: "couldn't read your GitHub profile" }, { status: 400 });
    const login = String(profile.login).toLowerCase();
    if (state.grant) {
      // Keep the token only for the person who is signed in, and only for a few minutes.
      const me = await sessionUser(env, req);
      if (!me || me.id !== `github:${login}`) return Response.json({ error: `you're signed in to Mergery as ${me?.login ?? "nobody"} but to GitHub as ${profile.login}` }, { status: 400 });
      const headers = new Headers({ location: state.to });
      headers.append("set-cookie", await grantCookie(env, req, me, tok.access_token));
      headers.append("set-cookie", setCookie(req, STATE, "", 0));
      return new Response(null, { status: 302, headers });
    }
    return startSession(env, req, { id: `github:${login}`, login: profile.login, name: profile.name || profile.login, avatar: profile.avatar_url ?? "" }, state.to, registry);
  }

  return Response.json({ error: "not found" }, { status: 404 });
}
