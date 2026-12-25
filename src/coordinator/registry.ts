// The registry: the "__registry" instance of ProjectCoordinator, which holds
// what spans projects: the projects list, who may create them and the waitlist,
// plans and accounts' monthly pools, sign-ins, the site's admin page, people's
// tokens and sessions, orgs, inbox digests, and Mergery's own GitHub app.
// Its routes, moved out of route() as a plain function over the coordinator
// (see ./context.ts). The Worker decides who may call each one.

import type { Coord } from "./context";
import { HttpError, json } from "./shared";
import { type PlanRow, monthOf } from "../billing";
import { type InboxDigest, dropDigest, inboxOf, putDigest } from "../inboxes";
import { OrgError, orgRegistry } from "../orgs";
import { PersonalError, personalRegistry } from "../personal";
import { seal, unseal } from "../secrets";

/** The registry's projects under an account: a person's own (outside any org), or an org's (org:<slug>). */
export function ownedBy(co: Coord, account: string) {
  return account.startsWith("org:")
    ? co.sql.exec("SELECT name, jurisdiction, private, archived FROM projects WHERE org = ?", account.slice(4)).toArray()
    : co.sql.exec("SELECT name, jurisdiction, private, archived FROM projects WHERE owner = ? AND org IS NULL", account.toLowerCase()).toArray();
}

/** Answer a call to the registry: /registry/<b>/<c>. */
export async function registryRoute(co: Coord, m: string, b: string | undefined, c: string | undefined, url: URL, body: any): Promise<Response> {
  if (b === "github") {
    // The GitHub app Mergery created for itself (sign-in), sealed like project keys.
    if (m === "GET") {
      const row = co.meta("github_app");
      const plain = row ? await unseal(co.env, "__github", JSON.parse(row)) : null;
      return json(plain ? JSON.parse(plain) : null);
    }
    const sealed = await seal(co.env, "__github", JSON.stringify(body));
    co.setMeta("github_app", JSON.stringify({ ct: sealed.ct, iv: sealed.iv, sealed_by: sealed.by }));
    return json({ ok: true });
  }
  if (m === "GET" && b === "where") {
    const r = co.sql.exec("SELECT jurisdiction FROM projects WHERE name = ?", url.searchParams.get("name")).toArray()[0];
    return json({ exists: !!r, jurisdiction: r?.jurisdiction ?? null });
  }
  // Who may create projects beyond LOOM_CREATORS, and who asked to.
  if (b === "creators") {
    if (m === "GET") return json(co.sql.exec("SELECT login, added_by, added_at FROM creators ORDER BY added_at").toArray());
    const login = String(body.login ?? url.searchParams.get("login") ?? "").trim().toLowerCase();
    if (!login) throw new HttpError(400, "give a GitHub login");
    if (m === "DELETE") { co.sql.exec("DELETE FROM creators WHERE login = ?", login); return json({ ok: true }); }
    co.sql.exec("INSERT OR REPLACE INTO creators (login, added_by, added_at) VALUES (?, ?, ?)", login, body.by ?? null, Date.now());
    co.sql.exec("DELETE FROM waitlist WHERE login = ?", login);
    return json({ ok: true });
  }
  if (b === "waitlist") {
    if (m === "GET") return json(co.sql.exec("SELECT login, name, asked_at, asks FROM waitlist ORDER BY asked_at").toArray());
    const login = String(body.login ?? "").trim().toLowerCase();
    co.sql.exec("INSERT INTO waitlist (login, name, asked_at) VALUES (?, ?, ?) ON CONFLICT(login) DO UPDATE SET asks = asks + 1", login, body.name ?? login, Date.now());
    return json({ ok: true });
  }
  // An account's monthly pools (src/billing.ts): check minutes, Mergery's reviews, landed changes, shared by all its projects.
  // A project asks with its name and its plan's cap; gate refuses once the pool is used up, add counts what was used.
  if (b === "meter" && m === "POST") {
    const p = co.sql.exec("SELECT owner, org FROM projects WHERE name = ?", String(body.project ?? "")).toArray()[0];
    const { month, resets } = monthOf();
    if (!p || (!p.org && !p.owner)) return json({ ok: true, account: null, used: 0, cap: 0, month, resets });
    const account = p.org ? `org:${p.org}` : String(p.owner);
    const meter = String(body.meter), cap = Number(body.cap) || 0, add = Number(body.add) || 0;
    co.sql.exec("DELETE FROM account_usage WHERE account = ? AND month < ?", account, month);
    const row = () => co.sql.exec("SELECT used, warned FROM account_usage WHERE account = ? AND month = ? AND meter = ?", account, month, meter).toArray()[0] as { used: number; warned: number } | undefined;
    const before = row()?.used ?? 0;
    if (body.gate && cap > 0 && before >= cap) return json({ ok: false, account, used: before, cap, month, resets });
    let warn = false;
    if (add > 0) {
      co.sql.exec(`INSERT INTO account_usage (account, month, meter, used) VALUES (?, ?, ?, ?)
        ON CONFLICT(account, month, meter) DO UPDATE SET used = used + excluded.used`, account, month, meter, add);
      // Once a month, the first time it crosses 80%: the project that crossed it says so.
      const r = row()!;
      if (cap > 0 && !r.warned && r.used >= cap * 0.8) { warn = true; co.sql.exec("UPDATE account_usage SET warned = 1 WHERE account = ? AND month = ? AND meter = ?", account, month, meter); }
    }
    return json({ ok: true, account, used: before + add, cap, month, resets, warn });
  }
  // What an account used this month, for its plan's page.
  if (b === "usage" && m === "GET") {
    const account = (url.searchParams.get("login") ?? "").toLowerCase();
    const { month, resets } = monthOf();
    const used: Record<string, number> = { checks: 0, reviews: 0, changes: 0 };
    for (const r of co.sql.exec("SELECT meter, used FROM account_usage WHERE account = ? AND month = ?", account, month).toArray()) used[r.meter as string] = Math.round((r.used as number) * 100) / 100;
    return json({ account, month, resets, used });
  }
  // Ask Mergery's allowance (src/helpdesk.ts): questions per person a day and a minute, and for the whole server a day.
  if (b === "help-quota" && m === "POST") {
    const now = Date.now(), day = new Date(now).toISOString().slice(0, 10), minute = Math.floor(now / 60_000);
    const login = String(body.login ?? "").toLowerCase();
    if (!login) throw new HttpError(400, "give a login");
    co.sql.exec("DELETE FROM help_quota WHERE day <> ?", day);
    const row = (who: string) => co.sql.exec("SELECT n, minute, mn FROM help_quota WHERE who = ? AND day = ?", who, day).toArray()[0] as { n: number; minute: number; mn: number } | undefined;
    const server = row("*"), me = row(login);
    const perDay = Number(body.perDay), perMinute = Number(body.perMinute), serverPerDay = Number(body.serverPerDay);
    if (serverPerDay > 0 && (server?.n ?? 0) >= serverPerDay) return json({ ok: false, reason: "Ask Mergery has answered all the questions it can today; try again tomorrow (UTC)" });
    if (perDay > 0 && (me?.n ?? 0) >= perDay) return json({ ok: false, reason: `you've asked ${perDay} questions today, the most a day; try again tomorrow (UTC)` });
    const thisMinute = me && me.minute === minute ? me.mn : 0;
    if (perMinute > 0 && thisMinute >= perMinute) return json({ ok: false, reason: "that's a lot of questions at once; wait a minute and ask again" });
    const bump = (who: string) => co.sql.exec(`INSERT INTO help_quota (who, day, n, minute, mn) VALUES (?, ?, 1, ?, 1)
      ON CONFLICT(who, day) DO UPDATE SET n = n + 1, mn = CASE WHEN minute = excluded.minute THEN mn + 1 ELSE 1 END, minute = excluded.minute`, who, day, minute);
    bump("*"); bump(login);
    return json({ ok: true, left: perDay > 0 ? perDay - (me?.n ?? 0) - 1 : null });
  }
  if (m === "GET" && b === "creator") {
    const login = (url.searchParams.get("login") ?? "").toLowerCase();
    return json({
      approved: !!co.sql.exec("SELECT 1 FROM creators WHERE login = ?", login).toArray().length,
      owns: ownedBy(co, url.searchParams.get("account") ?? login).filter((p) => !p.archived).length,
      ownsPrivate: ownedBy(co, url.searchParams.get("account") ?? login).filter((p) => p.private && !p.archived).length,
    });
  }
  // How many private projects the account that owns this one has, for its plan's limit.
  if (m === "GET" && b === "private-count") {
    const p = co.sql.exec("SELECT owner, org FROM projects WHERE name = ?", url.searchParams.get("name")).toArray()[0];
    return json({ count: p ? ownedBy(co, p.org ? `org:${p.org}` : String(p.owner ?? "")).filter((x) => x.private && !x.archived).length : 0 });
  }
  // Whose a project is, and the Worker's changes to it: archived or not, and handing it to another person.
  if (b === "project-account") {
    const name = String(body.name ?? url.searchParams.get("name") ?? "");
    const p = co.sql.exec("SELECT name, owner, org, archived, private FROM projects WHERE name = ?", name).toArray()[0];
    if (!p) throw new HttpError(404, `no project ${name}`);
    if (m === "POST" && body.archived !== undefined) co.sql.exec("UPDATE projects SET archived = ? WHERE name = ?", body.archived ? 1 : 0, name);
    if (m === "POST" && body.owner) {
      if (p.org) throw new HttpError(409, `${name} belongs to ${p.org}`);
      co.sql.exec("UPDATE projects SET owner = ? WHERE name = ?", String(body.owner).toLowerCase(), name);
    }
    const r = co.sql.exec("SELECT name, owner, org, archived, private FROM projects WHERE name = ?", name).one();
    return json({ name, owner: r.owner ?? null, org: r.org ?? null, archived: !!r.archived, private: !!r.private });
  }
  // People's own tokens and browser sessions (src/personal.ts).
  if (b && ["tokens", "token", "sessions", "session"].includes(b)) {
    try { return json(await personalRegistry(co.sql, m, b, c, url, body)); } catch (e) { if (e instanceof PersonalError) throw new HttpError(e.status, e.message); throw e; }
  }
  // Organizations, their people and invites, and people's own settings (src/orgs.ts).
  if (b && ["orgs", "org", "members", "invites", "invite", "project-org", "person", "email-invites", "invite-mail", "mail-optout"].includes(b)) {
    try { return json(orgRegistry(co.sql, m, b, url, body)); } catch (e) { if (e instanceof OrgError) throw new HttpError(e.status, e.message); throw e; }
  }
  // Plans (src/billing.ts), set from Stripe's webhooks: a person's under their login, an org's as org:<slug>.
  if (b === "plan") {
    if (m === "GET") {
      const login = (url.searchParams.get("login") ?? "").toLowerCase();
      const r = co.sql.exec("SELECT login, plan, status, customer, subscription, renews FROM plans WHERE login = ?", login).toArray()[0];
      const owned = ownedBy(co, login);
      return json({ ...(r ?? { login, plan: "free", status: null, customer: null, subscription: null, renews: null }), owned });
    }
    // An admin clears a plan row (say, one left from a Stripe sandbox), so the account is back on Free with no customer.
    if (m === "DELETE") {
      const login = (url.searchParams.get("login") ?? "").toLowerCase();
      const gone = co.sql.exec("DELETE FROM plans WHERE login = ?", login).rowsWritten > 0;
      return json({ cleared: gone, owned: ownedBy(co, login) });
    }
    const u = body as PlanRow & { at: number };
    const r = co.sql.exec("SELECT event_at FROM plans WHERE login = ?", u.login).toArray()[0];
    // Stripe doesn't promise order: an older event never undoes a newer one.
    if (r && Number(r.event_at ?? 0) > u.at) return json({ applied: false });
    co.sql.exec(`INSERT INTO plans (login, plan, status, customer, subscription, renews, event_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(login) DO UPDATE SET plan = excluded.plan, status = excluded.status, customer = COALESCE(excluded.customer, plans.customer),
      subscription = COALESCE(excluded.subscription, plans.subscription), renews = COALESCE(excluded.renews, plans.renews), event_at = excluded.event_at, updated_at = excluded.updated_at`,
      u.login, u.plan, u.status, u.customer, u.subscription, u.renews, u.at, Date.now());
    return json({ applied: true, owned: ownedBy(co, u.login) });
  }
  // Who signs in, first and last time (src/auth.ts records each GitHub sign-in).
  if (b === "signin" && m === "POST") {
    const login = String(body.login ?? "").trim().toLowerCase();
    if (!login) throw new HttpError(400, "give a login");
    const now = Date.now();
    co.sql.exec(`INSERT INTO signins (login, name, avatar, first_at, last_at, count) VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(login) DO UPDATE SET name = excluded.name, avatar = excluded.avatar, last_at = excluded.last_at, count = signins.count + 1`,
      login, body.name ?? login, body.avatar ?? "", now, now);
    return json({ ok: true });
  }
  // Everything the site's admin page reads from the registry (the Worker checks who's asking).
  if (b === "admin" && m === "GET") {
    const all = (q: string) => co.sql.exec(q).toArray();
    return json({
      signins: all("SELECT login, name, avatar, first_at, last_at, count FROM signins"),
      projects: all("SELECT name, created_at, private, jurisdiction, owner, hidden, org FROM projects ORDER BY created_at").map((p) => ({ ...p, private: !!p.private, hidden: !!p.hidden })),
      plans: all("SELECT login, plan, status, renews, updated_at FROM plans"),
      waitlist: all("SELECT login, name, asked_at, asks FROM waitlist"),
      creators: all("SELECT login, added_at FROM creators"),
      orgs: all("SELECT slug, name, created_by, created_at FROM orgs"),
      orgMembers: all("SELECT org, login, role, added_at FROM org_members"),
      emails: all("SELECT login, email, updated_at FROM people WHERE email IS NOT NULL"),
    });
  }
  // Projects' inbox digests (src/inboxes.ts): a project pushes its own, the Worker reads a person's.
  if (b === "inbox") {
    if (m === "PUT") {
      const name = String(body.name ?? "");
      // A late push from a project deleted meanwhile is dropped.
      if (!co.sql.exec("SELECT 1 FROM projects WHERE name = ?", name).toArray().length) return json({ kept: false });
      return json({ kept: putDigest(co.sql, name, body.digest as InboxDigest) });
    }
    if (m === "GET") return json(inboxOf(co.sql, url.searchParams.get("identity") ?? ""));
  }
  if (b === "hidden") {
    co.sql.exec("UPDATE projects SET hidden = ? WHERE name = ?", body.hidden ? 1 : 0, body.name);
    return json({ ok: true });
  }
  if (m === "GET") return json(co.sql.exec("SELECT name, description, created_at, private, jurisdiction, owner, hidden, org FROM projects ORDER BY created_at").toArray().map((p) => ({ ...p, private: !!p.private, hidden: !!p.hidden })));
  if (b === "visibility") {
    co.sql.exec("UPDATE projects SET private = ? WHERE name = ?", body.private ? 1 : 0, body.name);
    return json({ ok: true });
  }
  if (m === "DELETE") {
    co.sql.exec("DELETE FROM projects WHERE name = ?", url.searchParams.get("name"));
    dropDigest(co.sql, url.searchParams.get("name") ?? "");
    return json({ ok: true });
  }
  co.sql.exec("INSERT OR REPLACE INTO projects (name, description, created_at, private, jurisdiction, owner, org) VALUES (?, ?, ?, ?, ?, ?, ?)", body.name, body.description ?? "", Date.now(), body.private ? 1 : 0, body.jurisdiction ?? null, body.owner ? String(body.owner).toLowerCase() : null, body.org ?? null);
  return json({ ok: true });
}
