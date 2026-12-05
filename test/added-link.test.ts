// A "you were added" email carries a one-time join link made for the login the owner typed.
// If that login was a typo, whoever reads the email still gets in under the account they really use.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ORG_TABLES, orgRegistry } from "../src/orgs";
import { inviteEmail } from "../src/invites";

/** Enough of a Durable Object's SqlStorage for the registry, over node:sqlite. */
function fakeSql() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, org TEXT, owner TEXT, jurisdiction TEXT);");
  db.exec(ORG_TABLES);
  return {
    exec(q: string, ...args: unknown[]) {
      const st = db.prepare(q);
      const rows = st.all(...(args as any[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
}

const call = (sql: SqlStorage, method: string, what: string, body: Record<string, unknown> = {}, query = "") =>
  orgRegistry(sql, method, what, new URL(`https://do/registry/${what}?${query}`), body) as any;

test("a join link made for a login: the mistyped login stays, and the real account joins through it", () => {
  const sql = fakeSql();
  call(sql, "POST", "orgs", { slug: "acme", name: "Acme", by: "alice" });
  call(sql, "POST", "members", { slug: "acme", login: "virenshah", by: "alice" });
  const inv = call(sql, "POST", "email-invites", { slug: "acme", email: "viren@example.com", role: "member", by: "alice", for_login: "virenshah" });
  // It isn't listed as waiting: the login it was made for is already in.
  assert.deepEqual(call(sql, "GET", "email-invites", { slug: "acme", by: "alice" }), []);
  const seen = call(sql, "GET", "invite", {}, `code=${inv.code}`);
  assert.equal(seen.forLogin, "virenshah");
  assert.equal(seen.org, "acme");
  // Opened by the account he really signs in with.
  const took = call(sql, "POST", "invite", { code: inv.code, login: "virenrshah" });
  assert.equal(took.joined, true);
  const members = call(sql, "GET", "org", {}, "slug=acme&login=alice").members.map((m: any) => m.login).sort();
  assert.deepEqual(members, ["alice", "virenrshah", "virenshah"]);
  // Used once; nobody else gets in with it.
  assert.throws(() => call(sql, "POST", "invite", { code: inv.code, login: "mallory" }), /already used/);
});

test("a join link doesn't replace an ordinary emailed invite to the same address, or show up beside it", () => {
  const sql = fakeSql();
  call(sql, "POST", "orgs", { slug: "acme", name: "Acme", by: "alice" });
  const plain = call(sql, "POST", "email-invites", { slug: "acme", email: "bob@example.com", role: "member", by: "alice" });
  call(sql, "POST", "email-invites", { slug: "acme", email: "bob@example.com", role: "member", by: "alice", for_login: "bob" });
  assert.deepEqual(call(sql, "GET", "email-invites", { slug: "acme", by: "alice" }).map((i: any) => i.code), [plain.code]);
  assert.throws(() => call(sql, "POST", "email-invites", { slug: "acme", email: "bob@example.com", by: "alice", for_login: "not a login!" }), /GitHub login/);
});

test("a project's join link is for its owners to make, and names the project", () => {
  const sql = fakeSql();
  assert.throws(() => call(sql, "POST", "email-invites", { project: "platelet", email: "v@example.com", by: "alice", for_login: "virenshah" }), /only owners/);
  const inv = call(sql, "POST", "email-invites", { project: "platelet", email: "v@example.com", by: "alice", for_login: "virenshah", by_project_owner: true });
  const took = call(sql, "POST", "invite", { code: inv.code, login: "virenrshah" });
  assert.equal(took.project, "platelet");
});

test("the 'you were added' email with a join link says a different GitHub account still works", () => {
  const m = inviteEmail({ by: "alice", kind: "project", name: "platelet", role: "member", added: true, login: "virenshah", link: "https://m.dev/?invite=abc123" }, "u");
  assert.equal(m.subject, "alice added you to platelet on Mergery");
  assert.match(m.text, /If your GitHub account isn't virenshah, the link adds the account you sign in with instead/);
  assert.match(m.text, /Open platelet: https:\/\/m\.dev\/\?invite=abc123/);
  // Without a join link (it couldn't be made), it says which login to use, as before.
  const old = inviteEmail({ by: "alice", kind: "project", name: "platelet", role: "member", added: true, login: "virenshah", link: "https://m.dev/?project=platelet" }, "u");
  assert.match(old.text, /Sign in with GitHub as virenshah to open it\./);
});
