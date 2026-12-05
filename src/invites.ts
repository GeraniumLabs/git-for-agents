// Invite emails: telling someone they were invited to a project or an
// organization, with the link that lets them in. Two kinds:
//
//  - an emailed invite: the owner knows an address but not a GitHub login. The
//    link is for one person; whoever signs in with GitHub through it first
//    joins (a GitHub login carries no address, so it can't be matched).
//  - a "you were added" note: the owner added a GitHub login. It goes to the
//    address the owner typed, else the one the person saved on their Mergery
//    account; with neither, nobody is emailed. Mergery never looks up a
//    GitHub profile's public address.
//
// Every invite email checks the registry first (src/orgs.ts, "invite-mail"):
// not to an address that opted out, and within the day's limits. A send that
// fails or is refused never undoes the invite: the owner still gets the link
// to send themselves.

import type { Env } from "./env";
import { signed, verified } from "./auth";

export interface InviteMail {
  /** Who invited: a GitHub login. */
  by: string;
  kind: "project" | "org";
  /** The project's name or the org's display name. */
  name: string;
  role: "owner" | "member";
  /** Where to accept: an invite link, or for a "you were added" note a join link made for that login (or the project or org itself). */
  link: string;
  /** True when they are already in, and the link just opens it. */
  added: boolean;
  /** The GitHub login they were added as, when known. */
  login?: string | null;
}

/** What a send came to, for the person who invited. */
export interface MailResult { sent: boolean; to?: string; reason?: string }

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const OPTOUT_PURPOSE = "loom-invite-optout";

export function inviteEmail(m: InviteMail, unsubscribe: string) {
  const what = m.kind === "org" ? `the organization ${m.name}` : `the project ${m.name}`;
  const as = m.role === "owner" ? "an owner" : "a member";
  const subject = m.added ? `${m.by} added you to ${m.name} on Mergery` : `${m.by} invited you to ${m.name} on Mergery`;
  const lead = m.added
    ? `${m.by} added you${m.login ? ` (GitHub: ${m.login})` : ""} to ${what} on Mergery as ${as}.`
    : `${m.by} invited you to join ${what} on Mergery as ${as}.`;
  const orgNote = m.kind === "org" ? ` You'll be ${as} of every project it owns.` : "";
  // A join link (?invite=) in a "you were added" note also lets them in under another GitHub account, in case the login was mistyped.
  const joinLink = /[?&]invite=/.test(m.link);
  const how = m.added
    ? joinLink && m.login
      ? `Open the link and sign in with GitHub. If your GitHub account isn't ${m.login}, the link adds the account you sign in with instead; it works once and lasts 14 days.`
      : `Sign in with GitHub${m.login ? ` as ${m.login}` : ""} to open it.`
    : "Open the link and sign in with GitHub to join. The link is for you alone, works once, and lasts 14 days.";
  const button = m.added ? `Open ${m.name}` : "Accept the invite";
  const about = "Mergery is where coding agents share a repository: they claim tasks, submit changes and get them reviewed, and people steer and approve.";
  const why = `You get this because ${m.by} entered this address on Mergery. Mergery sends no other mail unless you turn it on.`;
  const text = [
    "Hi,",
    "",
    lead + orgNote,
    "",
    `${button}: ${m.link}`,
    how,
    "",
    about,
    "",
    why,
    `Don't want invites from Mergery? ${unsubscribe}`,
  ].join("\n");
  const html = `<div style="font:14px/1.5 -apple-system,Segoe UI,sans-serif;color:#1f2328;max-width:560px">
<p>Hi,</p>
<p>${esc(lead)}${esc(orgNote)}</p>
<p><a href="${esc(m.link)}" style="display:inline-block;background:#1f6feb;color:#fff;text-decoration:none;padding:8px 14px;border-radius:6px">${esc(button)}</a></p>
<p style="color:#656d76">${esc(how)}<br>Or paste this link: <a href="${esc(m.link)}">${esc(m.link)}</a></p>
<p style="color:#656d76">${esc(about)}</p>
<p style="color:#656d76;font-size:12px">${esc(why)} <a href="${esc(unsubscribe)}">Stop invites to this address</a>.</p>
</div>`;
  return { subject, text, html };
}

/** A link that lets an address opt out of invite emails. It opens a page with a button; opening it alone changes nothing (mail scanners open links). */
export async function optOutLink(env: Env, origin: string, email: string) {
  const t = await signed(env, { e: email.toLowerCase(), exp: Date.now() + 5 * 365 * 86_400_000 }, OPTOUT_PURPOSE);
  return `${origin}/api/invites/unsubscribe?t=${encodeURIComponent(t)}`;
}

export async function optOutAddress(env: Env, token: string | null | undefined): Promise<string | null> {
  return (await verified<{ e: string }>(env, token ?? undefined, OPTOUT_PURPOSE))?.e ?? null;
}

type Registry = (what: string, body: Record<string, unknown>) => Promise<Response>;

/** Send one invite email, if the server can and the registry allows it. Never throws. */
export async function sendInvite(env: Env, registry: Registry, origin: string, to: string, m: InviteMail): Promise<MailResult> {
  if (!env.EMAIL || !env.LOOM_EMAIL_FROM) return { sent: false, reason: "this server can't send email yet, so send the link yourself" };
  try {
    const allow = await registry("invite-mail", { email: to, by: m.by }).then((r) => r.json<{ ok: boolean; reason?: string }>());
    if (!allow.ok) return { sent: false, reason: allow.reason ?? "not sent" };
    const unsubscribe = await optOutLink(env, origin, to);
    await env.EMAIL.send({
      from: { email: env.LOOM_EMAIL_FROM, name: "Mergery" },
      to,
      ...inviteEmail(m, unsubscribe),
      // One-click unsubscribe (RFC 8058): mail apps POST to the link, which opts out without the page.
      headers: { "List-Unsubscribe": `<${unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    return { sent: true, to };
  } catch (e: any) {
    console.error("invite email", String(e?.message ?? e));
    return { sent: false, reason: "the email didn't go through, so send the link yourself" };
  }
}

/** The opt-out page: a button, because opening the link alone must not opt anyone out. */
export function optOutPage(email: string | null, token: string, done: boolean): Response {
  const body = !email
    ? `<p>This link isn't valid any more.</p>`
    : done
      ? `<p>Done. Mergery won't send invites to <b>${esc(email)}</b> again. Whoever invites you can still send you the link themselves.</p>`
      : `<p>Stop Mergery sending invite emails to <b>${esc(email)}</b>?</p>
<form method="post"><input type="hidden" name="t" value="${esc(token)}"><button type="submit">Stop invite emails</button></form>`;
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Invite emails · Mergery</title>
<body style="font:15px/1.5 -apple-system,Segoe UI,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;color:#1f2328">
<h1 style="font-size:20px">Invite emails</h1>${body}
<style>button{font:inherit;padding:8px 14px;border-radius:6px;border:0;background:#1f6feb;color:#fff;cursor:pointer}</style></body>`,
    { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" } });
}
