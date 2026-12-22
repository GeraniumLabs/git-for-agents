import { test } from "node:test";
import assert from "node:assert/strict";
import { MERGE_PATHS_MAX, TrustLink, currentFirst, markFor, sourcesFor, titleFor, type TrustStore } from "../src/trust.ts";

// A stand-in for Trust's HTTP API: just enough to check what the add-on sends.
function fakeTrust() {
  const calls: { method: string; path: string; auth: string; body: any }[] = [];
  let n = 0;
  const revoked = new Set<string>();
  const state = { down: false, full: false };
  const f = (async (url: string, init: any) => {
    if (state.down) throw new Error("connect ECONNREFUSED");
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    const auth = ((init.headers.authorization as string) ?? "").replace("Bearer ", "");
    calls.push({ method: init.method, path, auth, body });
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (path === "/api/spaces") return state.full ? new Response('{"error":"as many spaces as one visitor can today"}', { status: 429 }) : ok({ space: "sp1", adminToken: "adm" });
    if (path.endsWith("/sessions")) { n++; return ok({ id: `s${n}`, token: `agt${n}`, token_expires_at: Date.now() + 3_600_000 }); }
    if (revoked.has(auth)) return new Response('{"error":"expired"}', { status: 401 });
    if (path.endsWith("/remember")) return ok({ id: `e${calls.length}` });
    if (path.endsWith("/retract")) return ok({ retracted: [body.entry] });
    if (path.endsWith("/changes")) return ok({ id: "ch-1" });
    if (path.endsWith("/source-changed")) return ok({ flagged: body.uri === "src/a.ts" ? ["e9"] : [] });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls, revoked, state };
}

function memoryStore(): TrustStore & { saved: number } {
  let space: { id: string; adminToken: string } | null = null;
  const links = new Map<string, string>();
  return {
    saved: 0,
    async space() { return space; },
    async saveSpace(id, adminToken) { space = { id, adminToken }; this.saved++; },
    entryFor: (l) => links.get(l) ?? null,
    link: (l, e) => void links.set(l, e),
  };
}

test("creates the project's space once and keeps its admin token", async () => {
  const t = fakeTrust(), store = memoryStore();
  const link = new TrustLink({ url: "http://trust.test", canCreate: true, project: "demo", store, fetch: t.f });
  await link.remember("note:1", "agent-a", { title: "x", body: "x", kind: "fact", sources: [], derivation: "observed" });
  await link.remember("note:2", "agent-a", { title: "y", body: "y", kind: "fact", sources: [], derivation: "observed" });
  assert.equal(store.saved, 1);
  const create = t.calls.filter((c) => c.path === "/api/spaces");
  assert.equal(create.length, 1);
  assert.equal(create[0].auth, "", "creating a space needs no key");
  assert.deepEqual(create[0].body.scopes, [{ id: "project", label: "demo", kind: "project" }]);
  // One session per agent, reused; sessions are started with the admin token, writes use the agent's.
  assert.equal(t.calls.filter((c) => c.path.endsWith("/sessions")).length, 1);
  assert.ok(t.calls.filter((c) => c.path.endsWith("/remember")).every((c) => c.auth === "agt1" && c.body.session === "s1"));
});

test("a note is mirrored once, and retiring it retracts the same entry", async () => {
  const t = fakeTrust(), store = memoryStore();
  const link = new TrustLink({ url: "http://trust.test", canCreate: true, project: "demo", store, fetch: t.f });
  await link.remember("note:7", "agent-a", { title: "t", body: "b", kind: "fact", sources: sourcesFor(["src/a.ts"], "abc123"), derivation: "observed" });
  assert.equal(await link.remember("note:7", "agent-a", { title: "t", body: "b", kind: "fact", sources: [], derivation: "observed" }), null);
  const sent = t.calls.find((c) => c.path.endsWith("/remember"))!;
  assert.deepEqual(sent.body.sources, [{ uri: "src/a.ts", kind: "file", hash: "abc123" }]);
  const entry = store.entryFor("note:7");
  await link.retract("note:7", "person", "retired");
  assert.equal(t.calls.at(-1)!.body.entry, entry);
  // A note Trust never saw (written before the add-on was on) is nothing to retract.
  const before = t.calls.length;
  assert.equal(await link.retract("note:99", "person", "retired"), null);
  assert.equal(t.calls.length, before);
});

test("a refused agent token gets one fresh session and a retry", async () => {
  const t = fakeTrust(), store = memoryStore();
  const link = new TrustLink({ url: "http://trust.test", canCreate: true, project: "demo", store, fetch: t.f });
  await link.remember("note:1", "agent-a", { title: "a", body: "a", kind: "fact", sources: [], derivation: "observed" });
  t.revoked.add("agt1");
  await link.remember("note:2", "agent-a", { title: "b", body: "b", kind: "fact", sources: [], derivation: "observed" });
  assert.equal(t.calls.at(-1)!.auth, "agt2");
  assert.ok(store.entryFor("note:2"));
});

test("a merge records the change and flags memories on each changed file", async () => {
  const t = fakeTrust(), store = memoryStore();
  const link = new TrustLink({ url: "http://trust.test", canCreate: true, project: "demo", store, fetch: t.f });
  const out = await link.merged("agent-a", "def456", "#3 Fix rounding", ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(out.flagged, ["e9"]);
  const change = t.calls.find((c) => c.path.endsWith("/changes"))!;
  assert.equal(change.auth, "adm");
  assert.deepEqual(change.body, { session: "s1", ref: "def456", title: "#3 Fix rounding" });
  const watched = t.calls.filter((c) => c.path.endsWith("/source-changed")).map((c) => c.body);
  assert.deepEqual(watched, [{ scope: "project", uri: "src/a.ts", hash: "def456" }, { scope: "project", uri: "src/b.ts", hash: "def456" }]);
});

test("failures surface as errors for the caller to log, never as partial state", async () => {
  const t = fakeTrust(), store = memoryStore();
  t.state.full = true;
  const bad = new TrustLink({ url: "http://trust.test", canCreate: true, project: "demo", store, fetch: t.f });
  await assert.rejects(bad.remember("note:1", "a", { title: "a", body: "a", kind: "fact", sources: [], derivation: "observed" }), /didn't create a space \(HTTP 429/);
  const own = new TrustLink({ url: "http://trust.test", project: "demo", store, fetch: t.f });
  await assert.rejects(own.remember("note:1", "a", { title: "a", body: "a", kind: "fact", sources: [], derivation: "observed" }), /no Trust space is connected/);
  t.state.full = false;
  assert.equal(await store.space(), null);
  t.state.down = true;
  const link = new TrustLink({ url: "http://trust.test", canCreate: true, project: "demo", store, fetch: t.f });
  await assert.rejects(link.remember("note:1", "a", { title: "a", body: "a", kind: "fact", sources: [], derivation: "observed" }), /ECONNREFUSED/);
  assert.equal(store.entryFor("note:1"), null);
});

test("titles are the first sentence, cut short", () => {
  assert.equal(titleFor("Totals round half-even. Not half-up."), "Totals round half-even.");
  assert.equal(titleFor("x".repeat(150)).length, 98);
  assert.deepEqual(sourcesFor(["a"], null), [{ uri: "a", kind: "file" }]);
});

test("a pasted space URL is split into its server and space", async () => {
  const { parseSpaceUrl } = await import("../src/trust.ts");
  assert.deepEqual(parseSpaceUrl(" https://trust.example.dev/api/spaces/ab12cd34ef56/ "), { base: "https://trust.example.dev/api", space: "ab12cd34ef56" });
  assert.deepEqual(parseSpaceUrl("https://api-staging.trusthq.dev/v1/spaces/028c4fa98bb0"), { base: "https://api-staging.trusthq.dev/v1", space: "028c4fa98bb0" });
  assert.equal(parseSpaceUrl("https://trust.example.dev/demo/ab12"), null);
  assert.equal(parseSpaceUrl("trust.example.dev/api/spaces/x"), null);
});

test("the API root keeps a named /api or /v1 and adds /api to a bare server", async () => {
  const { apiRoot } = await import("../src/trust.ts");
  assert.equal(apiRoot("https://trust.example.dev"), "https://trust.example.dev/api");
  assert.equal(apiRoot("https://trust.example.dev/"), "https://trust.example.dev/api");
  assert.equal(apiRoot("https://trust.example.dev/api"), "https://trust.example.dev/api");
  assert.equal(apiRoot("https://api-staging.trusthq.dev/v1/"), "https://api-staging.trusthq.dev/v1");
});

test("checking a space refuses a wrong key and adds the project scope when it's missing", async () => {
  const { checkSpace } = await import("../src/trust.ts");
  const seen: string[] = [];
  const f = (async (url: string, init: any = {}) => {
    seen.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
    if (init.headers.authorization !== "Bearer good") return new Response('{"error":"no"}', { status: 401 });
    if ((init.method ?? "GET") === "GET") return new Response(JSON.stringify({ name: "x", persistent: true, scopes: [{ id: "other" }] }));
    return new Response("{}");
  }) as unknown as typeof fetch;
  await assert.rejects(checkSpace("https://t", "s1", "bad", "demo", f), /refused that key/);
  assert.deepEqual(await checkSpace("https://t", "s1", "good", "demo", f), { name: "x", persistent: true });
  assert.equal(seen.at(-1), "POST /api/spaces/s1/scopes");
  await checkSpace("https://t/v1", "s1", "good", "demo", f);
  assert.equal(seen.at(-1), "POST /v1/spaces/s1/scopes");
});

test("a slow Trust is named in the error, and a merge waits longer than a note", async () => {
  const t = fakeTrust(), store = memoryStore();
  // Answers after `delay` ms, or gives up when the caller aborts, like fetch does.
  let delay = 0;
  const slow = (async (url: string, init: any) => {
    await new Promise<void>((ok, no) => {
      const timer = setTimeout(ok, delay);
      init.signal?.addEventListener("abort", () => { clearTimeout(timer); no(new DOMException("The operation was aborted", "AbortError")); });
    });
    return t.f(url, init);
  }) as unknown as typeof fetch;
  const link = new TrustLink({ url: "http://trust.test", canCreate: true, project: "demo", store, fetch: slow, timeoutMs: 100, mergeTimeoutMs: 3000 });
  await link.remember("note:1", "agent-a", { title: "a", body: "a", kind: "fact", sources: [], derivation: "observed" });
  delay = 400;
  await assert.rejects(link.remember("note:2", "agent-b", { title: "b", body: "b", kind: "fact", sources: [], derivation: "observed" }), /Trust didn't answer POST \/sessions within 0 s/);
  const out = await link.merged("agent-a", "def456", "#3", ["src/a.ts"]);
  assert.deepEqual(out.flagged, ["e9"], "400 ms is inside the merge's limit");
});

test("a merge reports at most MERGE_PATHS_MAX files", async () => {
  const t = fakeTrust(), store = memoryStore();
  const link = new TrustLink({ url: "http://trust.test", canCreate: true, project: "demo", store, fetch: t.f });
  await link.merged("agent-a", "abc", "#9 Big", Array.from({ length: MERGE_PATHS_MAX + 5 }, (_, i) => `f${i}.ts`));
  assert.equal(t.calls.filter((c) => c.path.endsWith("/source-changed")).length, MERGE_PATHS_MAX);
});

// ── reading statuses back (task #58) ─────────────────────────────────────

test("statuses reads the project scope's graph with the admin token, a page at a time", async () => {
  const calls: { path: string; search: string; auth: string; method: string }[] = [];
  const f = (async (url: string, init: any) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, search: u.search, auth: (init.headers.authorization ?? "").replace("Bearer ", ""), method: init.method });
    const after = u.searchParams.get("after");
    const page = !after
      ? { entries: [{ id: "e1", status: "active" }, { id: "e2", status: "stale", updated_at: 5 }], next: "c1" }
      : { entries: [{ id: "e3", status: "contested", conflict: { id: "c-1", with: "e1", reason: "says the opposite" } }, { id: "e4", status: "superseded", superseded_by: "e3" }], next: null };
    return new Response(JSON.stringify({ sessions: [], graphs: { project: page } }), { status: 200 });
  }) as unknown as typeof fetch;
  const store = memoryStore();
  await store.saveSpace("sp1", "adm");
  const link = new TrustLink({ url: "http://trust.test", project: "demo", store, fetch: f });
  const m = await link.statuses();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.method === "GET" && c.path === "/api/spaces/sp1/graph" && c.auth === "adm"));
  assert.match(calls[0].search, /scope=project/);
  assert.match(calls[1].search, /after=c1/);
  assert.equal(m.get("e1")!.status, "active");
  assert.equal(m.get("e2")!.status, "stale");
  assert.deepEqual([m.get("e3")!.conflictWith, m.get("e3")!.conflictReason], ["e1", "says the opposite"]);
  assert.equal(m.get("e4")!.supersededBy, "e3");
});

test("statuses stops after the page limit and throws on a refusal, so recall can fail open", async () => {
  let n = 0;
  const f = (async () => { n++; return new Response(JSON.stringify({ graphs: { project: { entries: [{ id: `e${n}`, status: "active" }], next: `c${n}` } } }), { status: 200 }); }) as unknown as typeof fetch;
  const store = memoryStore();
  await store.saveSpace("sp1", "adm");
  const m = await new TrustLink({ url: "http://trust.test", project: "demo", store, fetch: f }).statuses(3);
  assert.equal(n, 3);
  assert.equal(m.size, 3);
  const refused = (async () => new Response('{"error":"admin only"}', { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(new TrustLink({ url: "http://trust.test", project: "demo", store, fetch: refused }).statuses(), /HTTP 403: admin only/);
});

test("markFor says how a recalled note stands, naming the Mergery record it points at", () => {
  const localOf = (e: string) => ({ e1: "decision:4", e2: "note:12" } as Record<string, string>)[e] ?? null;
  const row = (status: string | null, extra: Record<string, string | null> = {}) => ({ entry: "e9", status, note: null, ...extra });
  assert.equal(markFor("note:3", row("active"), "note:3", localOf), null);
  assert.equal(markFor("note:3", row(null), null, localOf), null);
  assert.deepEqual(markFor("note:3", { ...row("stale"), note: "#29" }, "note:3", localOf), { status: "stale", text: "stale since #29" });
  assert.equal(markFor("note:3", row("stale"), "note:3", localOf)!.text, "stale: a file it cites has changed");
  assert.deepEqual(markFor("note:20", row("active"), "note:12", localOf), { status: "duplicate", text: "duplicate of note 12", of: "note:12" });
  assert.deepEqual(markFor("note:3", row("contested", { conflict_with: "e1" }), "note:3", localOf), { status: "contradicts", text: "contradicts decision 4", of: "decision:4" });
  assert.equal(markFor("note:3", row("contested", { conflict_with: "e77" }), "note:3", localOf)!.status, "contested");
  assert.deepEqual(markFor("note:3", row("superseded", { superseded_by: "e2" }), "note:3", localOf), { status: "superseded", text: "superseded by note 12", of: "note:12" });
  assert.equal(markFor("note:3", row("quarantined"), "note:3", localOf)!.status, "quarantined");
  assert.equal(markFor("note:3", row("retracted"), "note:3", localOf)!.status, "retracted");
});

test("currentFirst puts marked notes last and keeps each group's order", () => {
  const rows = [{ id: 1, trust: { status: "stale" as const, text: "stale" } }, { id: 2 }, { id: 3, trust: null }, { id: 4, trust: { status: "duplicate" as const, text: "d" } }];
  assert.deepEqual(currentFirst(rows).map((r) => r.id), [2, 3, 1, 4]);
});
