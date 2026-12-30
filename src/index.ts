import { handleMcp, type Account } from "./mcp";
import { agentNameOf, handleOAuth, mcpGrant, signInFirst } from "./oauth";
import { USER_HEADER, forgetSessionChecks, githubGrant, handleAuth, isAdmin, personalToken, sessionId, sessionUser, tokenUser, type User } from "./auth";
import type { Env } from "./env";
import { parseJurisdiction, parsePlacement, projectNamespace, type Jurisdiction } from "./residency";
import { eventsEnabled, projectOfWorkspace, pushOf } from "./events";
import { MAX_ATTACHMENT_BYTES, tooBig } from "./attachments";

import { AGENT_HEADER, ASKS_HEADER, DIRECTIVES_HEADER, PERSON_AGENT_HEADER } from "./coordinator";
import { ORIGIN_HEADER, TOOL_HEADER } from "./toolusage";
import { formatCredential, parseCredentialRequest, projectCandidates, repoOf } from "./gitlogin";
import { aliasPath, upstreamRequest } from "./gitalias";
import { PAID_PLANS, PLANS, billingOn, forSale, priceId, testMode, checkoutSession, planUpdate, portalSession, serverLimits, switchPlan, verifyStripe, type PaidPlan, type PlanRow, type ProjectPlan } from "./billing";
import { EMAIL, ORG_SLUG, orgAccount, type OrgPeople, type OrgRole } from "./orgs";
import { optOutAddress, optOutPage, sendInvite, type InviteMail, type MailResult } from "./invites";
import { HELP_LIMITS, HELP_WORKERS_AI_MODEL, askHelp, parseHelpInput, projectDigest, type HelpModel } from "./helpdesk";
import { MERGERY_SKILL } from "./askskill";
import { adminReport, pool, type ProjectUsage, type RegistryDump } from "./admin";
import { READ_ONLY, SAMPLE_PROJECT, handleSample, sampleListing } from "./sample";
import { VERSION_PREFIX, assetVersion, serveVersioned } from "./assets";
import { type EffectMessage, type EffectReport, consumeDeadEffects, consumeEffects } from "./effects";
import { INBOX_REFRESH_MS, inboxView, type InboxDigest } from "./inboxes";
export { ProjectCoordinator } from "./coordinator";
export { CheckRunner } from "./checks";
export { MergeFlow } from "./mergeflow";
export { GitService } from "./gitservice";

const PROJECT_NAME = /^[a-z0-9][a-z0-9-]{1,40}$/;

/** An account's plan and the projects under it: a person's (their login) or an org's (org:<slug>). */
async function planOf(env: Env, account: string) {
  return registry(env).fetch(`https://do/registry/plan?login=${encodeURIComponent(account.toLowerCase())}`).then((r) => r.json<PlanRow & { owned: { name: string; jurisdiction: Jurisdiction | null }[] }>());
}

/** The plan an account's projects run on. The server's owners, and orgs they own, have no limits. */
async function accountPlan(env: Env, account: string): Promise<ProjectPlan> {
  const owners = logins(env.LOOM_OWNERS);
  if (account.startsWith("org:")) {
    const o = await registry(env).fetch(`https://do/registry/org?slug=${encodeURIComponent(account.slice(4))}`).then((r) => r.json<OrgPeople>());
    if (o.members?.some((m) => m.role === "owner" && owners.includes(m.login))) return "unlimited";
  } else if (owners.includes(account)) return "unlimited";
  return (await planOf(env, account)).plan;
}

/** A plan changed: record it, then tell each project under the account, so its limits follow. */
async function applyPlan(env: Env, u: PlanRow & { at: number }) {
  const r = await registry(env).fetch("https://do/registry/plan", { method: "POST", body: JSON.stringify(u) }).then((r) => r.json<{ applied: boolean; owned?: { name: string }[] }>());
  if (!r.applied) return;
  const plan = await accountPlan(env, u.login);
  for (const p of r.owned ?? []) await (await coordinator(env, p.name)).fetch("https://do/plan", { method: "POST", body: JSON.stringify({ plan }) });
}

/** Copy an org's people into each of its projects (or, with no org, take them out of one). */
async function syncProjects(env: Env, org: string | null, members: { login: string; role: OrgRole }[], projects: { name: string }[]) {
  for (const p of projects) {
    await (await coordinator(env, p.name)).fetch("https://do/org-sync", { method: "POST", body: JSON.stringify({ org, members }) });
  }
}

/** Ask the registry about orgs, as the signed-in person. Its refusals come back as they are. */
async function orgCall(env: Env, method: string, what: string, body: Record<string, unknown>, query = "") {
  // The registry reads a body only on POST and PUT, so a DELETE says it all in the query.
  if (method === "DELETE") query = new URLSearchParams(Object.entries(body).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString();
  return registry(env).fetch(`https://do/registry/${what}${query ? `?${query}` : ""}`, { method, body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body) });
}

function registry(env: Env) {
  return env.PROJECT.get(env.PROJECT.idFromName("__registry"));
}

/** Email an invite (src/invites.ts), within the registry's limits and opt-outs. */
function mailInvite(env: Env, origin: string, to: string, m: InviteMail): Promise<MailResult> {
  return sendInvite(env, (what, body) => orgCall(env, "POST", what, body), origin, to, m);
}

/**
 * The link in a "you were added" email: a one-time join link made for the login the owner added, so the
 * person reading it gets in under the GitHub account they really sign in with, even if that login was
 * mistyped. Falls back to plain `fallback` (the project or org page) if the link can't be made.
 */
async function addedLink(env: Env, origin: string, where: { project: string } | { slug: string }, role: OrgRole, email: string, forLogin: string, by: string, fallback: string): Promise<string> {
  const res = await orgCall(env, "POST", "email-invites", { ...where, email, role, by, for_login: forLogin, ...("project" in where ? { by_project_owner: true } : {}) }).catch(() => null);
  if (!res?.ok) return fallback;
  const i = await res.json<{ code?: string }>().catch(() => ({} as { code?: string }));
  return i.code ? `${origin}/?invite=${i.code}` : fallback;
}

/** An address the inviter typed, if any: undefined when none, null when it isn't one. */
function typedEmail(v: unknown): string | null | undefined {
  const e = String(v ?? "").trim().toLowerCase();
  if (!e) return undefined;
  return e.length <= 254 && EMAIL.test(e) ? e : null;
}

/** The signed-in person, if they own the project; otherwise the response that says why not. */
async function projectOwner(env: Env, req: Request, name: string, what = "invite people"): Promise<User | Response> {
  const user = await sessionUser(env, req);
  if (!user) return Response.json({ error: "sign in with GitHub first" }, { status: 401 });
  if (!(await locate(env, name)).exists) return Response.json({ error: "no such project" }, { status: 404 });
  const me = await (await coordinator(env, name)).fetch("https://do/me", { headers: { [USER_HEADER]: JSON.stringify(user) } }).then((r) => r.json<{ agent?: { owner?: boolean } }>()).catch(() => ({} as { agent?: { owner?: boolean } }));
  if (!me.agent?.owner) return Response.json({ error: `only owners of ${name} can ${what}` }, { status: 403 });
  return user;
}

/**
 * A preview is unlisted: whoever has the link can open it, but search engines
 * shouldn't keep it, and its link (which carries the token) shouldn't leak to
 * the sites it links to. robots.txt doesn't block /preview/: a crawler that
 * isn't allowed to fetch a page never sees its noindex, and can still list the
 * bare link.
 */
function unlisted(res: Response): Response {
  const r = new Response(res.body, res);
  r.headers.set("x-robots-tag", "noindex, nofollow, noarchive, nosnippet");
  r.headers.set("referrer-policy", "no-referrer");
  return r;
}

/** Where each project's coordinator lives. A project never moves, so this isolate keeps what it learns. */
const located = new Map<string, Jurisdiction | null>();

async function locate(env: Env, name: string): Promise<{ exists: boolean; jurisdiction: Jurisdiction | null }> {
  if (located.has(name)) return { exists: true, jurisdiction: located.get(name)! };
  const r = await registry(env).fetch(`https://do/registry/where?name=${encodeURIComponent(name)}`).then((r) => r.json<{ exists: boolean; jurisdiction: Jurisdiction | null }>());
  if (r.exists) located.set(name, r.jurisdiction ?? null);
  return r;
}

async function coordinator(env: Env, name: string) {
  const ns = projectNamespace(env, (await locate(env, name)).jurisdiction);
  return ns.get(ns.idFromName(name));
}

/** The side-effect queues' names, as wrangler.toml declares them. */
const EFFECTS_QUEUE = "loom-effects";
const EFFECTS_DLQ = "loom-effects-dlq";

/** The project's object, straight from the jurisdiction the message carries (no registry lookup). */
function effectsObject(env: Env, m: EffectMessage) {
  const ns = projectNamespace(env, m.jurisdiction);
  return ns.get(ns.idFromName(m.project));
}

/** Tell the project how one of its side effects went. A 5xx means it didn't hear, so the queue tries again. */
async function reportEffect(env: Env, m: EffectMessage, r: EffectReport) {
  const res = await effectsObject(env, m).fetch(`https://do/effects/${m.id}`, { method: "POST", body: JSON.stringify(r) });
  if (res.status >= 500) throw new Error(`report of ${m.kind} ${m.id} to ${m.project}: ${res.status} ${await res.text()}`);
}

async function trustEntryOf(env: Env, m: EffectMessage, local: string) {
  const res = await effectsObject(env, m).fetch(`https://do/effects/trust-entry?local=${encodeURIComponent(local)}`);
  return res.ok ? await res.json<{ entry: string | null; pending: boolean }>() : { entry: null, pending: true };
}

/** Hand Artifacts events to the coordinator of the project whose workspace they are about. */
async function deliverEvent(env: Env, msg: unknown) {
  const push = pushOf(msg);
  const project = push && projectOfWorkspace(push.repo);
  if (!push || !project || !(await locate(env, project)).exists) return;
  const res = await (await coordinator(env, project)).fetch("https://do/artifacts-event", { method: "POST", body: JSON.stringify(push) });
  if (res.status >= 500) throw new Error(`push to ${push.repo}: ${res.status} ${await res.text()}`);
}

/**
 * Forward to a project's coordinator, rewriting the path to what follows the
 * project name. The signed-in person, if any, rides along in x-loom-user; a
 * client can never set that header itself.
 */
/**
 * Answer git's credential helper. The body is git's own request (key=value
 * lines); the repository's name says which project, and the coordinator
 * decides read or write. Errors are plain text: the helper prints them.
 */
async function gitCredential(env: Env, req: Request): Promise<Response> {
  const text = (msg: string, status: number) => new Response(msg + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  const auth = req.headers.get("authorization") ?? "";
  if (!/^Bearer \S+/.test(auth)) return text("no agent key: set MERGERY_KEY, or run git config --global mergery.key <key> (make a key in Connect an agent)", 401);
  const repo = repoOf(parseCredentialRequest(await req.text()));
  if (!repo) return text("git didn't send a repository path; run git config --global credential.useHttpPath true for this host", 400);
  let last: Response | null = null;
  for (const project of projectCandidates(repo)) {
    if (!PROJECT_NAME.test(project) || !(await locate(env, project)).exists) continue;
    const headers: Record<string, string> = { authorization: auth, "content-type": "application/json" };
    const agent = req.headers.get(AGENT_HEADER);
    if (agent) headers[AGENT_HEADER] = agent;
    const res = await (await coordinator(env, project)).fetch("https://do/git-credential", { method: "POST", headers, body: JSON.stringify({ repo }) });
    const data = await res.json<any>().catch(() => ({}));
    if (res.ok) return new Response(formatCredential(data), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    last = text(data?.error ?? `HTTP ${res.status}`, res.status);
    if (res.status !== 404) break;
  }
  return last ?? text(`no repository ${repo} on this Mergery`, 404);
}

/** Pass a git request through to the repository's Artifacts remote; the token git sends is what Artifacts checks. */
async function gitAlias(env: Env, req: Request, repo: string, rest: string): Promise<Response> {
  for (const project of projectCandidates(repo)) {
    if (!PROJECT_NAME.test(project) || !(await locate(env, project)).exists) continue;
    const r = await (await coordinator(env, project)).fetch(`https://do/git-remote?repo=${encodeURIComponent(repo)}`);
    const remote = r.ok ? (await r.json<{ remote: string | null }>()).remote : null;
    if (!remote) continue;
    const res = await fetch(upstreamRequest(req, remote, rest));
    return new Response(res.body, { status: res.status, headers: res.headers });
  }
  return new Response(`no repository ${repo} on this Mergery\n`, { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
}

async function forward(env: Env, req: Request, project: string, rest: string): Promise<Response> {
  const url = new URL(req.url);
  url.pathname = "/" + rest;
  const out = new Request(url, req);
  out.headers.delete(USER_HEADER);
  out.headers.delete(PERSON_AGENT_HEADER);
  // A personal token acts as its person, exactly as their browser would; the project never sees the token.
  const pat = personalToken(req);
  if (pat) {
    const owner = await tokenUser(env, pat);
    if (!owner) return Response.json({ error: "this personal token was revoked, has expired, or never existed; make a new one on your account page" }, { status: 401 });
    out.headers.delete("authorization");
    out.headers.set(USER_HEADER, JSON.stringify(owner));
    return (await coordinator(env, project)).fetch(out);
  }
  const user = await sessionUser(env, req);
  if (user) out.headers.set(USER_HEADER, JSON.stringify(user));
  return (await coordinator(env, project)).fetch(out);
}

const logins = (v: string | undefined) => (v ?? "").split(",").map((l) => l.trim().toLowerCase()).filter(Boolean);

/**
 * Whether a person may create a project, and if not, why. LOOM_CREATORS
 * (unset or "*": anyone) lists who may; the admin can let more people in from
 * the waitlist, which everyone else joins by trying. Past the owners of the
 * server, each person owns at most LOOM_PROJECTS_PER_PERSON projects.
 */
async function mayCreate(env: Env, user: User, org: string | null = null, wantsPrivate = false, joinWaitlist = true): Promise<{ ok: true; plan: ProjectPlan } | { ok: false; error: string }> {
  const login = user.login.toLowerCase();
  if (org) {
    const o = await registry(env).fetch(`https://do/registry/org?slug=${encodeURIComponent(org)}&login=${encodeURIComponent(login)}`).then((r) => r.json<{ role: OrgRole | null; error?: string }>());
    if (o.error) return { ok: false, error: o.error };
    if (o.role !== "owner") return { ok: false, error: `Only owners of ${org} can create projects in it.` };
  }
  const account = org ? orgAccount(org) : login;
  const unlimited = (await accountPlan(env, account)) === "unlimited";
  if (logins(env.LOOM_OWNERS).includes(login) && (!org || unlimited)) return { ok: true, plan: "unlimited" };
  const list = logins(env.LOOM_CREATORS ?? "*");
  const r = await registry(env).fetch(`https://do/registry/creator?login=${encodeURIComponent(login)}&account=${encodeURIComponent(account)}`).then((r) => r.json<{ approved: boolean; owns: number; ownsPrivate: number }>());
  if (!list.includes("*") && !list.includes(login) && !r.approved) {
    if (!joinWaitlist) return { ok: false, error: `${user.login} can't own projects on this server yet: Mergery is invite-only for now.` };
    await registry(env).fetch("https://do/registry/waitlist", { method: "POST", body: JSON.stringify({ login, name: user.name }) });
    return { ok: false, error: `Mergery is invite-only for now. You're on the waitlist as ${user.login}, and you'll be able to create projects once you're let in. You can still join projects you're added to.` };
  }
  if (!billingOn(env)) {
    const cap = serverLimits(env).projects;
    if (cap > 0 && r.owns >= cap) return { ok: false, error: `You own ${r.owns} projects, the most this server allows each person. Delete one in its Settings to make room.` };
    return { ok: true, plan: "free" };
  }
  if (unlimited) return { ok: true, plan: "unlimited" };
  const plan = (await planOf(env, account)).plan;
  const cap = PLANS[plan].projects;
  const whose = org ? `${org} has` : "you have";
  const privateCap = PLANS[plan].privateProjects;
  if (wantsPrivate && privateCap > 0 && r.ownsPrivate >= privateCap) return { ok: false, error: `The ${PLANS[plan].name === "Free" ? "free plan" : PLANS[plan].name} has ${privateCap} private project${privateCap === 1 ? "" : "s"}, and ${whose} ${r.ownsPrivate}. Make this one public, or upgrade to ${PLANS.pro.name} (${PLANS.pro.price}) for as many private projects as you like.` };
  if (r.owns >= cap) return { ok: false, error: plan === "free"
    ? `The free plan has ${cap} project${cap === 1 ? "" : "s"}, and ${whose} ${r.owns}. Mergery Pro (${PLANS.pro.price}) gives ${PLANS.pro.projects}: upgrade on ${org ? `${org}'s page` : "your account page"}, or delete one in its Settings.`
    : plan === "pro"
      ? `${org ? `${org} owns` : "You own"} ${r.owns} projects, the most Mergery Pro allows. ${PLANS.swarm.name} (${PLANS.swarm.price}) gives ${PLANS.swarm.projects}, or delete one in its Settings to make room.`
      : `${org ? `${org} owns` : "You own"} ${r.owns} projects, the most ${PLANS[plan].name} allows. Delete one in its Settings to make room.` };
  return { ok: true, plan };
}

/** Create a project: for a signed-in person, who owns it (within their plan), or for the admin (user null). */
async function createProject(env: Env, user: User | null, body: any): Promise<Response> {
  const org = body.org ? String(body.org).toLowerCase() : null;
  if (org && !ORG_SLUG.test(org)) return Response.json({ error: "no such organization" }, { status: 404 });
  let plan: ProjectPlan = "unlimited";
  if (user) {
    const may = await mayCreate(env, user, org, body.visibility === "private");
    if (!may.ok) return Response.json({ error: may.error }, { status: 403 });
    plan = may.plan;
  }
  if (!PROJECT_NAME.test(body.name ?? "")) return Response.json({ error: "name must be lowercase letters, digits and dashes" }, { status: 400 });
  if (body.name === SAMPLE_PROJECT) return Response.json({ error: `${SAMPLE_PROJECT} is the sample project's name; pick another` }, { status: 409 });
  const jurisdiction = parseJurisdiction(env, body.jurisdiction);
  if (jurisdiction && typeof jurisdiction === "object") return Response.json({ error: jurisdiction.error }, { status: jurisdiction.status });
  const placement = parsePlacement(body.placement);
  if (placement && typeof placement === "object") return Response.json({ error: placement.error }, { status: placement.status });
  // Names are unique across jurisdictions: a project in the EU and one elsewhere can't share one.
  if ((await locate(env, body.name)).exists) return Response.json({ error: "project already exists" }, { status: 409 });
  const ns = projectNamespace(env, jurisdiction);
  // A location hint counts only on the coordinator's first request, which is this one.
  const res = await ns.get(ns.idFromName(body.name), placement ? { locationHint: placement } : undefined).fetch("https://do/init", { method: "POST", body: JSON.stringify({ ...body, jurisdiction, placement, owner: user ?? undefined, plan }) });
  if (res.ok) {
    await registry(env).fetch("https://do/registry", { method: "POST", body: JSON.stringify({ name: body.name, description: body.description, private: body.visibility === "private", jurisdiction, owner: user?.login ?? null, org: user ? org : null }) });
    located.set(body.name, jurisdiction);
    if (user && org) {
      const o = await orgCall(env, "GET", "org", {}, `slug=${org}`).then((r) => r.json<OrgPeople>());
      await syncProjects(env, org, o.members, [{ name: body.name }]);
    }
  }
  return res;
}

/** What a signed-in MCP client can do outside any one project: list the person's projects, and create one. */
function mcpAccount(env: Env, user: User): Account {
  return {
    async projects() {
      const listed = await registry(env).fetch("https://do/registry").then((r) => r.json<{ name: string; description?: string | null; private: boolean; jurisdiction: Jurisdiction | null }[]>());
      const headers = { [USER_HEADER]: JSON.stringify(user) };
      const mine = await Promise.all(listed.map(async (p) => {
        located.set(p.name, p.jurisdiction ?? null);
        const me = await (await coordinator(env, p.name)).fetch("https://do/me", { headers }).then((r) => (r.ok ? r.json<{ agent?: { owner?: boolean } }>() : null)).catch(() => null);
        return me?.agent ? { name: p.name, description: p.description ?? null, private: !!p.private, owner: !!me.agent.owner } : null;
      }));
      return mine.filter((p) => p !== null);
    },
    async create(a) {
      const body = {
        name: String(a.name ?? "").toLowerCase(), description: a.description ?? "", requiredApprovals: 1,
        visibility: a.private ? "private" : "public",
        ...(a.check ? { checks: { command: a.check } } : {}),
        ...(a.importUrl ? { import: { url: a.importUrl, branch: a.branch, token: a.token } } : {}),
      };
      const res = await createProject(env, user, body);
      const data = await res.json<any>();
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      return { ...data, next: `Pass project "${body.name}" to the other tools: mergery_status, then create_task or claim_task.` };
    },
  };
}


/** Ask Mergery's model: Claude Haiku with the server's Anthropic key, else Workers AI; both through AI Gateway. Never a project's own key. */
async function helpModel(env: Env): Promise<HelpModel | null> {
  const gateway = env.LOOM_AI_GATEWAY || "default";
  const key = env.LOOM_ASK_ANTHROPIC_KEY || env.ANTHROPIC_API_KEY;
  if (env.LOOM_REVIEW_MODEL_URL) return { kind: "claude", apiKey: key ?? "dev", baseURL: env.LOOM_REVIEW_MODEL_URL };
  if (key) return { kind: "claude", apiKey: key, baseURL: env.AI ? await env.AI.gateway(gateway).getUrl("anthropic") : undefined };
  if (env.AI) return { kind: "workers-ai", ai: env.AI, model: env.LOOM_ASK_MODEL || HELP_WORKERS_AI_MODEL, gateway };
  return null;
}

const limit = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

/** POST /api/ask: a person's question about how Mergery works, answered with what they're looking at. */
async function helpAsk(env: Env, req: Request): Promise<Response> {
  // The admin token asks too, so a deploy can be smoke-tested from a script; it reads projects as the admin.
  const admin = await isAdmin(env, req);
  const user = admin ? ({ login: "admin" } as User) : await sessionUser(env, req);
  if (!user) return Response.json({ error: "sign in with GitHub to ask Mergery" }, { status: 401 });
  const parsed = parseHelpInput(await req.json<any>().catch(() => ({})));
  if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });
  const model = await helpModel(env);
  if (!model) return Response.json({ error: "Ask Mergery has no model on this server: bind Workers AI or set ANTHROPIC_API_KEY" }, { status: 503 });
  const quota = await registry(env).fetch("https://do/registry/help-quota", { method: "POST", body: JSON.stringify({
    login: user.login,
    perDay: limit(env.LOOM_ASK_PER_DAY, HELP_LIMITS.perPersonPerDay),
    perMinute: limit(env.LOOM_ASK_PER_MINUTE, HELP_LIMITS.perPersonPerMinute),
    serverPerDay: limit(env.LOOM_ASK_SERVER_PER_DAY, HELP_LIMITS.serverPerDay),
  }) }).then((r) => r.json<{ ok: boolean; reason?: string; left: number | null }>());
  if (!quota.ok) return Response.json({ error: quota.reason }, { status: 429 });
  // What the person is looking at, read as them: a private project they can't see tells the model nothing.
  if (parsed.project && (await locate(env, parsed.project)).exists) {
    const headers: Record<string, string> = admin ? { authorization: req.headers.get("authorization") ?? "" } : { [USER_HEADER]: JSON.stringify(user) };
    const stub = await coordinator(env, parsed.project);
    const get = (p: string) => stub.fetch(`https://do/${p}`, { headers }).then((r) => (r.ok ? r.json<any>() : null)).catch(() => null);
    const [overview, state, me] = await Promise.all([get("overview"), get("state"), get("me")]);
    if (overview) {
      const role = me?.agent ? (me.agent.owner ? "an owner" : "a member") : "a visitor (not a member)";
      parsed.digest = projectDigest(overview, state, parsed.view, role);
    }
  }
  let r = await askHelp(model, parsed);
  // A catalog model (Claude through AI Gateway) needs Unified Billing credits; without them, answer with Workers AI.
  if (!r.ok && model.kind === "workers-ai" && model.model !== HELP_WORKERS_AI_MODEL) {
    console.warn("ask: falling back to Workers AI", r.reason);
    r = await askHelp({ ...model, model: HELP_WORKERS_AI_MODEL }, parsed);
  }
  if (!r.ok) return Response.json({ error: `Ask Mergery couldn't answer: ${r.reason}` }, { status: 502 });
  return Response.json({ answer: r.answer, model: r.model, grounded: !!parsed.digest, left: quota.left });
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    // Search engines found the site over plain HTTP. The public hosts only answer on HTTPS.
    if (url.protocol === "http:" && /(^|\.)mergery\.(dev|link)$/.test(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    // The app's scripts and styles under this deploy's version, cached for a year (src/assets.ts).
    if (path.startsWith(VERSION_PREFIX) && (req.method === "GET" || req.method === "HEAD")) {
      return (await serveVersioned(env.ASSETS, req, url, assetVersion(env.CF_VERSION_METADATA))) ?? env.ASSETS.fetch(req);
    }

    const oauth = await handleOAuth(env, req);
    if (oauth) return oauth;

    // For `npm run doctor`: what this server has set up. Booleans only, and only for the admin.
    if (path === "/api/health" && req.method === "GET") {
      if (!(await isAdmin(env, req))) return Response.json({ ok: true });
      return Response.json({
        ok: true,
        secretKey: !!env.LOOM_SECRET_KEY,
        artifacts: !!(env.ARTIFACTS || env.ARTIFACTS_SHIM_URL),
        checks: !!(env.CHECKS || env.ARTIFACTS_SHIM_URL),
        workersAi: !!env.AI,
        email: !!(env.EMAIL && env.LOOM_EMAIL_FROM),
        pushEvents: eventsEnabled(env),
        payments: billingOn(env),
        eu: !!(env.ARTIFACTS_EU && env.CONTEXT_EU),
        fedramp: !!(env.ARTIFACTS_FEDRAMP && env.CONTEXT_FEDRAMP),
        owners: logins(env.LOOM_OWNERS).length,
        creators: logins(env.LOOM_CREATORS ?? "*").includes("*") ? "anyone signed in" : `${logins(env.LOOM_CREATORS).length} listed`,
      }, { headers: { "cache-control": "no-store" } });
    }

    if (path === "/api/projects" && req.method === "GET") {
      // Private projects are listed only to people (or keys) who can read them.
      const listed = await registry(env).fetch("https://do/registry").then((r) => r.json<{ name: string; private: boolean; hidden: boolean; jurisdiction: Jurisdiction | null }[]>());
      for (const p of listed) located.set(p.name, p.jurisdiction ?? null);
      // Hidden projects (tests, demos) still open by name; they just aren't listed, except to the admin.
      const admin = await isAdmin(env, req);
      const all = listed.filter((p) => admin || !p.hidden).map(({ hidden, ...p }) => (admin ? { ...p, hidden } : p));
      const user = await sessionUser(env, req);
      const headers: Record<string, string> = {};
      if (req.headers.get("authorization")) headers.authorization = req.headers.get("authorization")!;
      if (user) headers[USER_HEADER] = JSON.stringify(user);
      const seen = await Promise.all(all.map(async (p) => !p.private || (await (await coordinator(env, p.name)).fetch("https://do/visible", { headers }).then((r) => r.json<{ visible: boolean }>()).catch(() => ({ visible: false }))).visible));
      const shown = all.filter((_, i) => seen[i]);
      // ?mine=1: mark the projects the signed-in person belongs to, so the app opens one of theirs, not a stranger's.
      const mine = user && url.searchParams.get("mine") ? await Promise.all(shown.map((p) => coordinator(env, p.name).then((c) => c.fetch("https://do/member", { headers })).then((r) => r.json<{ member: boolean }>()).then((r) => r.member).catch(() => false))) : null;
      const out: Record<string, unknown>[] = shown.map((p, i) => ({ ...p, jurisdiction: p.jurisdiction ?? null, ...(mine ? { mine: mine[i] } : {}) }));
      // The sample project (src/sample.ts) has no coordinator, so the registry doesn't know it.
      if (!shown.some((p) => p.name === SAMPLE_PROJECT)) out.unshift(sampleListing());
      return Response.json(out);
    }

    // A person's inbox across every project they belong to: what needs them in each, and a line about each project.
    // The registry holds each project's digest (src/inboxes.ts), so this asks only the projects it has none of.
    if (path === "/api/inbox" && req.method === "GET") {
      const user = await sessionUser(env, req);
      if (!user) return Response.json({ error: "sign in to see your inbox" }, { status: 401 });
      const known = await registry(env).fetch(`https://do/registry/inbox?identity=${encodeURIComponent(user.id)}`)
        .then((r) => r.json<{ digests: { name: string; owner: boolean; at: number; jurisdiction: Jurisdiction | null; digest: InboxDigest }[]; missing: { name: string; jurisdiction: Jurisdiction | null }[] }>());
      const now = Date.now();
      const fromDigests = known.digests.map((p) => {
        located.set(p.name, p.jurisdiction ?? null);
        return { name: p.name, ...inboxView(p.digest, p.owner, url.origin) };
      });
      // An old digest is shown as it is; its project pushes a fresh one for next time (agents go quiet without events).
      const old = known.digests.filter((p) => now - p.at > INBOX_REFRESH_MS);
      if (old.length) {
        const refresh = Promise.all(old.map(async (p) => (await coordinator(env, p.name)).fetch("https://do/inbox-digest").catch(() => null)));
        if (ctx) ctx.waitUntil(refresh); else await refresh;
      }
      const headers = { [USER_HEADER]: JSON.stringify(user) };
      const asked = await Promise.all(known.missing.map(async (p) => {
        located.set(p.name, p.jurisdiction ?? null);
        const r = await (await coordinator(env, p.name)).fetch(`https://do/inbox?origin=${encodeURIComponent(url.origin)}`, { headers })
          .then((x) => (x.ok ? x.json<Record<string, unknown> & { member?: boolean }>() : null)).catch(() => null);
        if (!r?.member) return null;
        const { member, ...rest } = r;
        return { name: p.name, ...rest };
      }));
      const projects = [...fromDigests, ...asked.filter((p) => p !== null)];
      return Response.json({ projects, needsYou: projects.reduce((n, p) => n + (((p as any).summary?.needsYou as number) ?? 0), 0) }, { headers: { "cache-control": "no-store" } });
    }

    // Billing: a person's plan, Checkout to upgrade, Stripe's portal to manage it, and Stripe's webhook.
    if (path === "/api/stripe/webhook" && req.method === "POST") {
      if (!billingOn(env)) return Response.json({ error: "billing is off" }, { status: 404 });
      const raw = await req.text();
      if (!(await verifyStripe(env.STRIPE_WEBHOOK_SECRET!, req.headers.get("stripe-signature"), raw))) return Response.json({ error: "bad signature" }, { status: 400 });
      const u = planUpdate(JSON.parse(raw));
      if (u) await applyPlan(env, u);
      return Response.json({ received: true });
    }
    if (path.startsWith("/api/billing")) {
      const user = await sessionUser(env, req);
      const body = req.method === "POST" ? await req.json<{ back?: string; org?: string; plan?: string }>().catch(() => ({} as { back?: string; org?: string; plan?: string })) : {};
      // Whose plan: the person's own, or an org's (?org= or {org}), which its owners manage and its members may see.
      const org = String(url.searchParams.get("org") ?? body.org ?? "").toLowerCase() || null;
      const forSaleNow = Object.fromEntries(PAID_PLANS.map((p) => [p, forSale(env, p)]));
      if (path === "/api/billing" && req.method === "GET" && (!billingOn(env) || !user)) return Response.json(billingOn(env) ? { enabled: true, plans: PLANS, forSale: forSaleNow } : { enabled: false });
      if (!billingOn(env)) return Response.json({ error: "this server takes no payments" }, { status: 404 });
      if (!user) return Response.json({ error: "sign in with GitHub first" }, { status: 401 });
      let role: OrgRole | null = null;
      if (org) {
        const o = await registry(env).fetch(`https://do/registry/org?slug=${encodeURIComponent(org)}&login=${encodeURIComponent(user.login.toLowerCase())}`).then((r) => r.json<{ role: OrgRole | null; error?: string }>());
        if (o.error || !o.role) return Response.json({ error: o.error ?? `you aren't in ${org}` }, { status: o.error ? 404 : 403 });
        role = o.role;
      }
      const account = org ? orgAccount(org) : user.login.toLowerCase();
      const p = await planOf(env, account);
      const effective = await accountPlan(env, account);
      if (path === "/api/billing" && req.method === "GET") {
        // What the account used this month from its pools, shared by all its projects.
        const usage = effective === "unlimited" ? null : await registry(env).fetch(`https://do/registry/usage?login=${encodeURIComponent(account)}`).then((r) => r.json<{ month: string; resets: number; used: Record<string, number> }>()).catch(() => null);
        return Response.json({ enabled: true, test: testMode(env), plans: PLANS, forSale: forSaleNow, canSwitch: !!p.subscription && p.plan === "pro" && !!priceId(env, "swarm"), org, role, plan: effective, paid: p.plan, status: p.status, renews: p.renews, projects: p.owned.length, usage, manage: !!p.customer && (!org || role === "owner") });
      }
      if (org && role !== "owner") return Response.json({ error: `only owners of ${org} manage its plan` }, { status: 403 });
      const ret = typeof body.back === "string" && body.back.startsWith("/") && !body.back.startsWith("//") ? body.back : "/";
      try {
        const want = (body.plan ?? "pro") as PaidPlan;
        if (!PAID_PLANS.includes(want)) return Response.json({ error: `plan is one of ${PAID_PLANS.join(", ")}` }, { status: 400 });
        if (path === "/api/billing/checkout" && req.method === "POST") {
          if (p.plan === want) return Response.json({ error: `${org ?? "you"} ${org ? "is" : "are"} already on ${PLANS[want].name}` }, { status: 409 });
          if (p.plan !== "free") return Response.json({ error: `${org ?? "you"} ${org ? "is" : "are"} on ${PLANS[p.plan].name}; switch plans from the account page instead of subscribing twice` }, { status: 409 });
          if (effective === "unlimited" && !testMode(env)) return Response.json({ error: "the server's owners have no limits, so there's nothing to buy" }, { status: 409 });
          if (!forSale(env, want)) return Response.json({ error: `${PLANS[want].name} isn't on sale yet. Write to the site's owners to get on it.` }, { status: 409 });
          return Response.json({ url: await checkoutSession(env, user.login.toLowerCase(), account, p.customer, url.origin, ret, want) });
        }
        // Pro to Swarm (or back) on the same subscription, prorated; the webhook that follows sets the plan.
        if (path === "/api/billing/switch" && req.method === "POST") {
          if (p.plan === "free" || !p.subscription) return Response.json({ error: "subscribe first: there's no plan to switch" }, { status: 409 });
          if (p.plan === want) return Response.json({ error: `${org ?? "you"} ${org ? "is" : "are"} already on ${PLANS[want].name}` }, { status: 409 });
          if (!priceId(env, want)) return Response.json({ error: `${PLANS[want].name} isn't on sale yet. Write to the site's owners to get on it.` }, { status: 409 });
          await switchPlan(env, p.subscription, want);
          return Response.json({ switched: want, url: `${url.origin}${ret}${ret.includes("?") ? "&" : "?"}billing=done` });
        }
        if (path === "/api/billing/portal" && req.method === "POST") {
          if (!p.customer) return Response.json({ error: "no billing account yet" }, { status: 404 });
          return Response.json({ url: await portalSession(env, p.customer, `${url.origin}${ret}`) });
        }
      } catch (e: any) {
        return Response.json({ error: String(e?.message ?? e) }, { status: 502 });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }

    // Clear an account's plan (a login, or org:<slug>): back to Free, forgetting its Stripe customer.
    // For rows left over from a Stripe sandbox, whose customer the live account doesn't have.
    if (path.startsWith("/api/admin/plans/") && req.method === "DELETE") {
      const user = await sessionUser(env, req);
      const allowed = (await isAdmin(env, req)) || (!!user && logins(env.LOOM_OWNERS).includes(user.login.toLowerCase()));
      if (!allowed) return Response.json({ error: user ? "only the site's owners can do this" : "sign in first" }, { status: user ? 403 : 401 });
      const account = decodeURIComponent(path.slice("/api/admin/plans/".length)).toLowerCase();
      if (!account) return Response.json({ error: "name an account" }, { status: 400 });
      const r = await registry(env).fetch(`https://do/registry/plan?login=${encodeURIComponent(account)}`, { method: "DELETE" }).then((r) => r.json<{ cleared: boolean; owned: { name: string }[] }>());
      const plan = await accountPlan(env, account);
      for (const p of r.owned ?? []) await (await coordinator(env, p.name)).fetch("https://do/plan", { method: "POST", body: JSON.stringify({ plan }) });
      return Response.json({ account, cleared: r.cleared, plan, projects: (r.owned ?? []).length });
    }

    // The admin page's report: signups and usage, for the server's owners (LOOM_OWNERS) or the admin token.
    if (path === "/api/admin/overview" && req.method === "GET") {
      const user = await sessionUser(env, req);
      const allowed = (await isAdmin(env, req)) || (!!user && logins(env.LOOM_OWNERS).includes(user.login.toLowerCase()));
      if (!allowed) return Response.json({ error: user ? "only the site's owners can see this" : "sign in first" }, { status: user ? 403 : 401 });
      const reg = await registry(env).fetch("https://do/registry/admin").then((r) => r.json<RegistryDump>());
      const usage = new Map<string, ProjectUsage | { error: string }>();
      await pool(reg.projects, 8, async (p) => {
        try {
          const ns = projectNamespace(env, p.jurisdiction as Jurisdiction | null);
          const r = await ns.get(ns.idFromName(p.name)).fetch("https://do/admin-usage");
          usage.set(p.name, r.ok ? await r.json<ProjectUsage>() : { error: `HTTP ${r.status}` });
        } catch (e: any) {
          usage.set(p.name, { error: String(e?.message ?? e) });
        }
      });
      return Response.json(adminReport(reg, usage), { headers: { "cache-control": "no-store" } });
    }

    // The admin: who may create projects, who's waiting, and which projects are listed.
    const adm = path.match(/^\/api\/admin\/(waitlist|creators|projects)(?:\/([a-z0-9-]+))?$/);
    if (adm) {
      if (!(await isAdmin(env, req))) return Response.json({ error: "admin token required" }, { status: 401 });
      const [, what, name] = adm;
      if (what === "waitlist" && req.method === "GET") return registry(env).fetch("https://do/registry/waitlist");
      if (what === "creators") {
        if (req.method === "GET") return registry(env).fetch("https://do/registry/creators");
        if (req.method === "POST" || req.method === "DELETE") {
          const body = req.method === "POST" ? await req.json<{ login?: string }>() : { login: name };
          return registry(env).fetch(`https://do/registry/creators?login=${encodeURIComponent(body.login ?? "")}`, { method: req.method, body: JSON.stringify({ login: body.login, by: "admin" }) });
        }
      }
      if (what === "projects" && name && req.method === "PUT") {
        const body = await req.json<{ hidden?: boolean }>();
        if (!(await locate(env, name)).exists) return Response.json({ error: "no such project" }, { status: 404 });
        return registry(env).fetch("https://do/registry/hidden", { method: "PUT", body: JSON.stringify({ name, hidden: !!body.hidden }) });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }

    // Ask Mergery: the help assistant, and the skill it answers from.
    if (path === "/api/ask/skill" && req.method === "GET") return new Response(MERGERY_SKILL, { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=300" } });
    if (path === "/api/ask" && req.method === "POST") return helpAsk(env, req);

    const auth = await handleAuth(env, req, (p, init) => registry(env).fetch(`https://do${p}`, init));
    if (auth) return auth;

    // A person's account, their orgs, and invites to join one.
    if (path === "/api/account" || path.startsWith("/api/account/") || path.startsWith("/api/orgs") || path.startsWith("/api/invites/")) {
      // Opting an address out of invite emails: the link opens a page, and only its button opts out.
      if (path === "/api/invites/unsubscribe") {
        const token = req.method === "POST" ? String((await req.formData().catch(() => null))?.get("t") ?? url.searchParams.get("t") ?? "") : url.searchParams.get("t") ?? "";
        const email = await optOutAddress(env, token);
        if (req.method === "POST" && email) await orgCall(env, "POST", "mail-optout", { email });
        return optOutPage(email, token, req.method === "POST");
      }
      const user = await sessionUser(env, req);
      const body = req.method === "POST" || req.method === "PUT" || req.method === "DELETE" ? await req.json<any>().catch(() => ({})) : {};
      const inv = path.match(/^\/api\/invites\/([a-f0-9]{8,64})(\/accept)?$/);
      // Anyone with the link may see what it's for; taking it needs a sign-in.
      if (inv && req.method === "GET") return orgCall(env, "GET", "invite", {}, `code=${inv[1]}`);
      if (!user) return Response.json({ error: "sign in with GitHub first" }, { status: 401 });
      const login = user.login.toLowerCase();
      if (inv && inv[2] && req.method === "POST") {
        const res = await orgCall(env, "POST", "invite", { code: inv[1], login });
        if (!res.ok) return res;
        const o = await res.json<OrgPeople & { name: string; role: OrgRole; joined: boolean; project?: string }>();
        // An emailed invite to a project: the project adds them itself.
        if (o.project) {
          if (!(await locate(env, o.project)).exists) return Response.json({ error: "that project is gone" }, { status: 404 });
          const r = await (await coordinator(env, o.project)).fetch("https://do/invite-join", { method: "POST", body: JSON.stringify({ login, owner: o.role === "owner" }) });
          if (!r.ok) return r;
          const j = await r.json<{ joined: boolean }>();
          return Response.json({ project: o.project, name: o.name, role: o.role, joined: j.joined });
        }
        await syncProjects(env, o.org, o.members, o.projects);
        return Response.json({ org: o.org, name: o.name, role: o.role, joined: o.joined });
      }
      if (path === "/api/account" && req.method === "GET") {
        const [person, orgs, own] = await Promise.all([
          orgCall(env, "GET", "person", {}, `login=${login}`).then((r) => r.json<{ email: string | null }>()),
          orgCall(env, "GET", "orgs", {}, `login=${login}`).then((r) => r.json<unknown[]>()),
          planOf(env, login),
        ]);
        return Response.json({ login: user.login, name: user.name ?? null, avatar: (user as any).avatar ?? null, email: person.email, orgs, projects: own.owned.map((p) => p.name), owner: logins(env.LOOM_OWNERS).includes(login) });
      }
      // Personal tokens and signed-in sessions: managed from a browser session only, never with a token.
      if (path === "/api/account/tokens" && req.method === "GET") return orgCall(env, "GET", "tokens", {}, `login=${encodeURIComponent(login)}`);
      if (path === "/api/account/tokens" && req.method === "POST") return orgCall(env, "POST", "tokens", { login, name: body.name, days: body.days });
      const tk = path.match(/^\/api\/account\/tokens\/(pat_[A-Za-z0-9]+)$/);
      if (tk && req.method === "DELETE") return orgCall(env, "DELETE", "tokens", { login, id: tk[1] });
      if (path === "/api/account/sessions" && req.method === "GET") {
        const [list, current] = await Promise.all([orgCall(env, "GET", "sessions", {}, `login=${encodeURIComponent(login)}`).then((r) => r.json<{ sid: string }[]>()), sessionId(env, req)]);
        return Response.json(list.map(({ sid, ...r }) => ({ ...r, id: sid, current: sid === current })));
      }
      if (path === "/api/account/sessions/others" && req.method === "POST") {
        const res = await orgCall(env, "POST", "sessions/others", { login, keep: await sessionId(env, req) });
        forgetSessionChecks();
        return res;
      }
      const sm = path.match(/^\/api\/account\/sessions\/([A-Za-z0-9_-]{16,64})$/);
      if (sm && req.method === "DELETE") {
        const res = await orgCall(env, "DELETE", "sessions", { login, sid: sm[1] });
        forgetSessionChecks();
        return res;
      }
      if (path === "/api/account/email" && req.method === "POST") return orgCall(env, "POST", "person", { login, email: body.email ?? null });
      if (path === "/api/orgs" && req.method === "POST") return orgCall(env, "POST", "orgs", { slug: body.slug, name: body.name, by: login });
      const om = path.match(/^\/api\/orgs\/([a-z0-9-]+)(?:\/(members|invites)(?:\/([a-z0-9-]+))?)?$/);
      if (!om || !ORG_SLUG.test(om[1])) return Response.json({ error: "not found" }, { status: 404 });
      const [, slug, sub, item] = om;
      if (!sub) {
        if (req.method === "GET") {
          // Who's in an org and what it owns is for its people; anyone else learns only that it exists.
          const res = await orgCall(env, "GET", "org", {}, `slug=${slug}&login=${login}`);
          if (!res.ok) return res;
          const o = await res.json<{ slug: string; name: string; role: OrgRole | null }>();
          return Response.json(o.role ? o : { slug: o.slug, name: o.name, role: null });
        }
        return orgCall(env, req.method, "org", { slug, name: body.name, by: login });
      }
      if (sub === "invites") {
        // An invite by email: a link for one person, emailed to them.
        if (req.method === "POST" && body.email != null && String(body.email).trim()) {
          const email = typedEmail(body.email);
          if (!email) return Response.json({ error: "give an email address, e.g. you@example.com" }, { status: 400 });
          const res = await orgCall(env, "POST", "email-invites", { slug, email, role: body.role, by: login });
          if (!res.ok) return res;
          const i = await res.json<{ code: string; role: OrgRole; email: string; expires_at: number; name: string }>();
          const link = `${url.origin}/?invite=${i.code}`;
          const mail = await mailInvite(env, url.origin, email, { by: user.login, kind: "org", name: i.name, role: i.role, link, added: false });
          return Response.json({ code: i.code, role: i.role, email, expires_at: i.expires_at, url: link, mail });
        }
        // Withdrawing takes back a link or an emailed invite, whichever the code is.
        if (req.method === "DELETE") await orgCall(env, "DELETE", "email-invites", { slug, code: item ?? body.code, by: login });
        const res = await orgCall(env, req.method, "invites", { slug, role: body.role, code: item ?? body.code, by: login });
        if (!res.ok || req.method !== "POST") return res;
        const i = await res.json<{ code: string; role: OrgRole; expires_at: number }>();
        return Response.json({ ...i, url: `${url.origin}/?invite=${i.code}` });
      }
      // Members: an owner adds or removes someone, or someone leaves. Every project of the org follows.
      const typed = req.method === "DELETE" ? undefined : typedEmail(body.email);
      if (typed === null) return Response.json({ error: "give an email address, e.g. you@example.com, or leave it empty" }, { status: 400 });
      const res = await orgCall(env, req.method === "DELETE" ? "DELETE" : "POST", "members", { slug, login: item ?? body.login, role: body.role, by: login });
      if (!res.ok) return res;
      const { added, email: saved, name: orgName, ...o } = await res.json<OrgPeople & { added?: boolean; email?: string | null; name?: string }>();
      await syncProjects(env, slug, o.members, o.projects);
      // Someone new hears about it, at the address the owner typed or the one they saved on their account (never shown here).
      const to = added ? typed ?? saved ?? null : null;
      const who = String(item ?? body.login ?? "").replace(/^@/, "");
      const role: OrgRole = body.role === "owner" ? "owner" : "member";
      const link = to ? await addedLink(env, url.origin, { slug }, role, to, who, login, `${url.origin}/#org/${slug}`) : "";
      const mail = to ? await mailInvite(env, url.origin, to, { by: user.login, kind: "org", name: orgName ?? slug, role, link, added: true, login: who }) : undefined;
      return Response.json(mail ? { ...o, mail: { sent: mail.sent, reason: mail.reason, to: typed && mail.sent ? typed : undefined } } : o);
    }

    // The sample project: recorded, served read-only, never stale (src/sample.ts).
    const sm = path.match(/^\/api\/projects\/([a-z0-9-]+)(?:\/(.*))?$/);
    if (sm && sm[1] === SAMPLE_PROJECT) return sm[2] === undefined ? Response.json({ error: READ_ONLY }, { status: 403 }) : handleSample(req, sm[2]);

    // Moving a project into an org, or out of one to be its mover's own. Its people and plan follow.
    const mv = req.method === "POST" && path.match(/^\/api\/projects\/([a-z0-9-]+)\/org$/);
    if (mv) {
      const user = await sessionUser(env, req);
      if (!user) return Response.json({ error: "sign in with GitHub first" }, { status: 401 });
      if (!(await locate(env, mv[1])).exists) return Response.json({ error: "no such project" }, { status: 404 });
      const me = await (await coordinator(env, mv[1])).fetch("https://do/me", { headers: { [USER_HEADER]: JSON.stringify(user) } }).then((r) => r.json<{ agent?: { owner?: boolean } }>()).catch(() => ({} as { agent?: { owner?: boolean } }));
      if (!me.agent?.owner) return Response.json({ error: `only owners of ${mv[1]} can move it` }, { status: 403 });
      const body = await req.json<{ org?: string | null }>().catch(() => ({} as { org?: string | null }));
      const to = body.org ? String(body.org).toLowerCase() : null;
      const res = await orgCall(env, "POST", "project-org", { name: mv[1], org: to, by: user.login.toLowerCase() });
      if (!res.ok) return res;
      const members = to ? (await orgCall(env, "GET", "org", {}, `slug=${to}`).then((r) => r.json<OrgPeople>())).members : [];
      await syncProjects(env, to, members, [{ name: mv[1] }]);
      const plan = await accountPlan(env, to ? orgAccount(to) : user.login.toLowerCase());
      await (await coordinator(env, mv[1])).fetch("https://do/plan", { method: "POST", body: JSON.stringify({ plan }) });
      return Response.json({ name: mv[1], org: to, plan });
    }

    // Archiving (read-only, kept, not counted against the plan) and handing a project to another person.
    // The project checks its own owners; the registry keeps which account the project counts against.
    const life = req.method === "POST" && path.match(/^\/api\/projects\/([a-z0-9-]+)\/(archive|transfer)$/);
    if (life) {
      const [, name, what] = life;
      const owner = await projectOwner(env, req, name, what === "archive" ? "archive or unarchive it" : "hand it to someone else");
      if (owner instanceof Response) return owner;
      const body = await req.json<{ archived?: boolean; login?: string }>().catch(() => ({} as { archived?: boolean; login?: string }));
      const acct = await orgCall(env, "GET", "project-account", {}, `name=${name}`).then((r) => r.json<{ owner: string | null; org: string | null; archived: boolean; private: boolean; error?: string }>());
      if (acct.error) return Response.json({ error: acct.error }, { status: 404 });
      // Coming back from the archive, or to a new person, it counts against their plan again: there must be room for it.
      const roomFor = async (login: string) => {
        if (acct.org) return null;
        const r = await mayCreate(env, { id: `github:${login}`, login, name: login, avatar: "" }, null, acct.private, false);
        return r.ok ? null : r.error;
      };
      if (what === "archive") {
        const on = body.archived !== false;
        if (!on && acct.archived && acct.owner) { const no = await roomFor(acct.owner); if (no) return Response.json({ error: `can't unarchive ${name}: ${no}` }, { status: 409 }); }
        const res = await forward(env, new Request(req, { body: JSON.stringify({ archived: on }) }), name, "archive");
        if (!res.ok) return res;
        await orgCall(env, "POST", "project-account", { name, archived: on });
        return res;
      }
      const to = String(body.login ?? "").trim().replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(to)) return Response.json({ error: "give the GitHub login of the person to hand it to" }, { status: 400 });
      if (acct.org) return Response.json({ error: `${name} belongs to ${acct.org}; its owners own it. Move it out of the organization first` }, { status: 409 });
      if (to === acct.owner) return Response.json({ error: `${to} already owns ${name}` }, { status: 409 });
      const people = await (await coordinator(env, name)).fetch("https://do/members", { headers: { [USER_HEADER]: JSON.stringify(owner) } }).then((r) => r.json<{ login: string }[]>()).catch(() => []);
      if (!people.some((p) => p.login.toLowerCase() === to)) return Response.json({ error: `${to} isn't in ${name}; add them under People first, then hand it over` }, { status: 404 });
      if (!acct.archived) { const no = await roomFor(to); if (no) return Response.json({ error: `can't hand ${name} to ${to}: ${no}` }, { status: 409 }); }
      const res = await forward(env, new Request(req, { body: JSON.stringify({ login: to }) }), name, "transfer");
      if (!res.ok) return res;
      await orgCall(env, "POST", "project-account", { name, owner: to });
      const plan = await accountPlan(env, to);
      await (await coordinator(env, name)).fetch("https://do/plan", { method: "POST", body: JSON.stringify({ plan }) });
      return Response.json({ ...(await res.json<object>()), owner: to, plan });
    }

    // Invites by email to a project: a link for one person, emailed to them. Owners make, list and withdraw them.
    const pi = path.match(/^\/api\/projects\/([a-z0-9-]+)\/invites(?:\/([a-f0-9]{8,64}))?$/);
    if (pi) {
      const owner = await projectOwner(env, req, pi[1]);
      if (owner instanceof Response) return owner;
      const by = owner.login.toLowerCase();
      if (req.method === "GET" && !pi[2]) return orgCall(env, "GET", "email-invites", {}, `project=${pi[1]}&by_project_owner=1`);
      if (req.method === "DELETE" && pi[2]) return orgCall(env, "DELETE", "email-invites", { project: pi[1], code: pi[2], by, by_project_owner: 1 });
      if (req.method !== "POST" || pi[2]) return Response.json({ error: "not found" }, { status: 404 });
      const body = await req.json<any>().catch(() => ({}));
      const email = typedEmail(body.email);
      if (!email) return Response.json({ error: "give an email address, e.g. you@example.com" }, { status: 400 });
      const res = await orgCall(env, "POST", "email-invites", { project: pi[1], email, role: body.owner || body.role === "owner" ? "owner" : "member", by, by_project_owner: true });
      if (!res.ok) return res;
      const i = await res.json<{ code: string; role: OrgRole; expires_at: number }>();
      const link = `${url.origin}/?invite=${i.code}`;
      const mail = await mailInvite(env, url.origin, email, { by: owner.login, kind: "project", name: pi[1], role: i.role, link, added: false });
      return Response.json({ code: i.code, role: i.role, email, expires_at: i.expires_at, url: link, mail });
    }

    // Adding a person to a project by login: someone new hears about it by email, if there's an address for them.
    const pm = req.method === "POST" && path.match(/^\/api\/projects\/([a-z0-9-]+)\/members$/);
    if (pm && pm[1] !== SAMPLE_PROJECT) {
      const body = await req.json<any>().catch(() => ({}));
      const typed = typedEmail(body.email);
      if (typed === null) return Response.json({ error: "give an email address, e.g. you@example.com, or leave it empty" }, { status: 400 });
      const { email: _, ...rest } = body;
      const res = await forward(env, new Request(req, { body: JSON.stringify(rest) }), pm[1], "members");
      if (!res.ok || res.headers.get("x-loom-added") !== "1") return res;
      const user = await sessionUser(env, req);
      const who = String(body.login ?? "").trim().replace(/^@/, "").toLowerCase();
      const saved = typed ? null : await orgCall(env, "GET", "person", {}, `login=${encodeURIComponent(who)}`).then((r) => r.json<{ email: string | null }>()).then((p) => p.email).catch(() => null);
      const to = typed ?? saved;
      if (!to || !user) return res;
      const role: OrgRole = body.owner ? "owner" : "member";
      const link = await addedLink(env, url.origin, { project: pm[1] }, role, to, who, user.login.toLowerCase(), `${url.origin}/?project=${pm[1]}`);
      const mail = await mailInvite(env, url.origin, to, { by: user.login, kind: "project", name: pm[1], role, link, added: true, login: who });
      const members = await res.json();
      return Response.json(members, { headers: { "x-loom-mail": encodeURIComponent(JSON.stringify({ sent: mail.sent, reason: mail.reason, to: typed && mail.sent ? typed : undefined })) } });
    }

    if (path === "/api/projects" && req.method === "POST") {
      // People create projects signed in with GitHub and own them; the admin token still works for scripts.
      const admin = await isAdmin(env, req);
      const user = admin ? null : await sessionUser(env, req);
      if (!admin && !user) return Response.json({ error: "sign in with GitHub to create a project" }, { status: 401 });
      const body = await req.json<any>();
      // An import without a token reads the person's repositories with the GitHub access they granted, if any.
      if (body.import && !body.import.token && user) body.import.token = (await githubGrant(env, req, user)) ?? undefined;
      return createProject(env, user, body);
    }

    // Deleting a project: its coordinator removes everything it holds, then this isolate forgets where it lived.
    const del = req.method === "DELETE" && path.match(/^\/api\/projects\/([a-z0-9-]+)$/);
    if (del) {
      if (!(await locate(env, del[1])).exists) return Response.json({ error: "no such project" }, { status: 404 });
      const res = await forward(env, req, del[1], "project");
      if (res.ok) located.delete(del[1]);
      return res;
    }

    // "git login": git's credential helper asks for a token for one repository; the agent key says who.
    if (path === "/api/git/credential" && req.method === "POST") return gitCredential(env, req);
    // Git at Mergery's own address, /git/<repo>.git: the same repository as its Artifacts remote (/git/loom/…).
    const alias = aliasPath(path);
    if (alias && (req.method === "GET" || req.method === "POST")) return gitAlias(env, req, alias.repo, alias.rest);

    let m = path.match(/^\/api\/projects\/([a-z0-9-]+)\/(.*)$/);
    if (m && /^(init|registry|visible|artifacts-event|project|admin-usage)\b/.test(m[2])) return Response.json({ error: "not found" }, { status: 404 });
    // Turn away an oversized attachment before its bytes travel on to the coordinator.
    if (m && m[2] === "attachments" && req.method === "POST" && Number(req.headers.get("content-length") ?? 0) > MAX_ATTACHMENT_BYTES) {
      return Response.json({ error: tooBig(Number(req.headers.get("content-length"))).message }, { status: 413, headers: { connection: "close" } });
    }
    if (m && m[2] === "import/issues" && req.method === "POST") {
      const user = await sessionUser(env, req);
      const body = await req.json<any>().catch(() => ({}));
      if (!body.token && user) body.token = (await githubGrant(env, req, user)) ?? undefined;
      return forward(env, new Request(req, { body: JSON.stringify(body) }), m[1], m[2]);
    }
    if (m) return forward(env, req, m[1], m[2]);

    m = path.match(/^\/mcp(?:\/([a-z0-9-]+))?$/);
    if (m) {
      const fixed = m[1] ?? null;
      const auth = req.headers.get("authorization") ?? "";
      // Signed in through OAuth: the person's own agent, named after the client unless it says otherwise.
      const grant = await mcpGrant(env, req);
      // /mcp is for signed-in clients; a project's own URL also takes an agent key. Without either, the 401 starts sign-in.
      if (!grant && (!fixed || !auth)) return signInFirst(req);
      // Which agent under the key: per tool call (as), else per connection (header or ?as=).
      const named = req.headers.get(AGENT_HEADER) ?? url.searchParams.get("as");
      const tools = url.searchParams.get("tools") === "all" ? "all" : url.searchParams.get("tools") === "core" || (!fixed && grant) ? "core" : "all";
      return handleMcp(req, (as, chosen) => {
        // The last response's unacknowledged directives, shown with the tool's result.
        let directives: { seq: number; from: string; body: string }[] = [];
        let asks: { thread: number; kind: string; from: string; title: string; next: string }[] = [];
        const project = fixed ?? chosen!;
        const call: ((method: string, p: string, body?: unknown) => Promise<any>) & { tool?: string } = async (method: string, p: string, body?: unknown) => {
          const who = as ?? named;
          if (!PROJECT_NAME.test(project) || !(await locate(env, project)).exists) throw new Error(`no project ${project}${grant ? "; list_projects shows yours" : ""}`);
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (grant) {
            headers[USER_HEADER] = JSON.stringify(grant.user);
            headers[PERSON_AGENT_HEADER] = who ?? agentNameOf(grant.client);
          } else {
            headers.authorization = auth;
            if (who) headers[AGENT_HEADER] = who;
          }
          if (call.tool) headers[TOOL_HEADER] = call.tool;
          headers[ORIGIN_HEADER] = url.origin;
          const res = await (await coordinator(env, project)).fetch(`https://do${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
          const pending = res.headers.get(DIRECTIVES_HEADER);
          directives = pending ? JSON.parse(decodeURIComponent(pending)) : [];
          const waiting = res.headers.get(ASKS_HEADER);
          asks = waiting ? JSON.parse(decodeURIComponent(waiting)) : [];
          const data = await res.json<any>();
          if (!res.ok) throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { status: res.status });
          return data;
        };
        return Object.assign(call, { directives: () => directives, asks: () => asks });
      }, { tools, account: grant && !fixed ? mcpAccount(env, grant.user) : undefined, defaultProject: url.searchParams.get("project") });
    }

    // Local development: the Artifacts shim posts push events here, shaped like the queue's messages.
    // A change's preview: /preview/<project>/<change>/<token>/<path>. The token is the access; no sign-in.
    const pv = /^\/preview\/([a-z0-9][a-z0-9-]{1,40})\/(\d+)\/([0-9a-f]{20})(\/.*)?$/.exec(path);
    if (pv && req.method === "GET") {
      if (!pv[4]) return unlisted(Response.redirect(`${url.origin}${path}/`, 301));
      if (!(await locate(env, pv[1])).exists) return unlisted(new Response("no such preview", { status: 404 }));
      return unlisted(await (await coordinator(env, pv[1])).fetch(`https://do/preview-serve/${pv[2]}/${pv[3]}${pv[4]}`));
    }
    if (path === "/api/dev/artifacts-events" && req.method === "POST" && env.LOOM_DEV_LOGIN === "1") {
      for (const msg of await req.json<unknown[]>()) await deliverEvent(env, msg);
      return Response.json({ ok: true });
    }

    // The storefront: a signed-out visitor at the bare root gets the landing page, with the app a click away.
    // Anything with a query (?project=, ?import=, ?invite=) is a link into the app, so it opens the app.
    if (path === "/" && (req.method === "GET" || req.method === "HEAD") && !url.search && !(await sessionUser(env, req))) {
      return env.ASSETS.fetch(new Request(new URL("/welcome", url), req));
    }
    // Unknown API paths answer in JSON; everything else falls to the static files (and their 404 page).
    if (path.startsWith("/api/")) return Response.json({ error: "not found" }, { status: 404 });
    // The app page names its script and stylesheet under this deploy's version.
    if (path === "/" && (req.method === "GET" || req.method === "HEAD")) {
      const page = await serveVersioned(env.ASSETS, req, url, assetVersion(env.CF_VERSION_METADATA));
      if (page) return page;
    }
    return env.ASSETS.fetch(req);
  },

  /** Artifacts event subscriptions arrive on a Queue (see events.ts); side effects on their own (see effects.ts). */
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    if (batch.queue === EFFECTS_QUEUE) return consumeEffects(env, batch, (m, r) => reportEffect(env, m, r), (m) => ({ trustEntry: (local) => trustEntryOf(env, m, local) }));
    if (batch.queue === EFFECTS_DLQ) return consumeDeadEffects(batch, (m, r) => reportEffect(env, m, r));
    for (const msg of batch.messages) {
      try {
        await deliverEvent(env, msg.body);
        msg.ack();
      } catch (e) {
        console.error("artifacts event", e);
        msg.retry();
      }
    }
  },
} satisfies ExportedHandler<Env>;
