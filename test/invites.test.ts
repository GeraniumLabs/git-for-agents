import { test } from "node:test";
import assert from "node:assert/strict";
import { inviteEmail, optOutAddress, optOutLink, sendInvite } from "../src/invites";

const base = { by: "alice", kind: "project" as const, name: "todo-swarm", role: "member" as const, link: "https://m.dev/?invite=abc123", added: false };

test("an emailed invite names who invited, to what, and links to accept; the link works once", () => {
  const m = inviteEmail(base, "https://m.dev/api/invites/unsubscribe?t=x");
  assert.equal(m.subject, "alice invited you to todo-swarm on Mergery");
  assert.match(m.text, /alice invited you to join the project todo-swarm on Mergery as a member\./);
  assert.match(m.text, /Accept the invite: https:\/\/m\.dev\/\?invite=abc123/);
  assert.match(m.text, /works once/);
  assert.match(m.text, /unsubscribe\?t=x/);
  assert.match(m.html, /href="https:\/\/m\.dev\/\?invite=abc123"/);
});

test("a 'you were added' note for an org says which login and that every project follows", () => {
  const m = inviteEmail({ ...base, kind: "org", name: "Acme <b>", role: "owner", added: true, login: "bob", link: "https://m.dev/#org/acme" }, "u");
  assert.equal(m.subject, "alice added you to Acme <b> on Mergery");
  assert.match(m.text, /added you \(GitHub: bob\) to the organization Acme <b> on Mergery as an owner\. You'll be an owner of every project it owns\./);
  assert.match(m.text, /Sign in with GitHub as bob/);
  assert.ok(!m.html.includes("<b>"), "names are escaped in the html");
});

test("an opt-out link carries the address signed, and a forged one is refused", async () => {
  const env = { LOOM_SECRET_KEY: "s" } as any;
  const link = await optOutLink(env, "https://m.dev", "Bob@Example.com");
  const t = new URL(link).searchParams.get("t")!;
  assert.equal(await optOutAddress(env, t), "bob@example.com");
  assert.equal(await optOutAddress({ LOOM_SECRET_KEY: "other" } as any, t), null);
  assert.equal(await optOutAddress(env, "junk"), null);
});

test("sending: no binding, a refusal and a failure each come back as a reason, never a throw", async () => {
  const allow = (ok: boolean, reason?: string) => async () => Response.json({ ok, reason });
  assert.match((await sendInvite({} as any, allow(true), "https://m.dev", "a@b.co", base)).reason!, /can't send email yet/);
  const sent: any[] = [];
  const env = { LOOM_SECRET_KEY: "s", LOOM_EMAIL_FROM: "hi@m.dev", EMAIL: { send: async (m: any) => { sent.push(m); return {}; } } } as any;
  assert.deepEqual(await sendInvite(env, allow(false, "that address asked Mergery not to send it invites"), "https://m.dev", "a@b.co", base), { sent: false, reason: "that address asked Mergery not to send it invites" });
  assert.equal(sent.length, 0);
  assert.deepEqual(await sendInvite(env, allow(true), "https://m.dev", "a@b.co", base), { sent: true, to: "a@b.co" });
  assert.equal(sent[0].to, "a@b.co");
  assert.match(sent[0].headers["List-Unsubscribe"], /^<https:\/\/m\.dev\/api\/invites\/unsubscribe\?t=/);
  const broken = { ...env, EMAIL: { send: async () => { throw new Error("E_SENDER_NOT_VERIFIED"); } } };
  assert.match((await sendInvite(broken, allow(true), "https://m.dev", "a@b.co", base)).reason!, /didn't go through/);
});
