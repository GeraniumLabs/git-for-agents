// The merge queue as a Workflow (src/mergeflow.ts, src/coordinator/mergeflow.ts): each step is its own call, the
// object may be reset between them, and a step may run twice. These run the real steps against git over HTTP,
// with a stand-in coordinator whose SQL is SQLite, and drop the coordinator's memory (mainSeed) between steps.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";

// src/checks.ts and src/mergeflow.ts extend classes from cloudflare:workers, which isn't available under Node.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject {} export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
    return next(specifier, context);
  },
});

const { endFlow, flowFold, flowChecks, flowLand, flowState, startFlow, watchFlow } = await import("../src/coordinator/mergeflow.ts");
const { checkMerge, foldMerge, landMerge, reconcileMerging, startMerge } = await import("../src/coordinator/merge.ts");
const { MergeFlow } = await import("../src/mergeflow.ts");

let root = "", server: Server, base = "";
const env = { ...process.env, GIT_AUTHOR_NAME: "ada", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "ada", GIT_COMMITTER_EMAIL: "a@x" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();

/** Smart HTTP over `git http-backend`, the way Artifacts serves a repository (pushes too). */
function serve(dir: string): Promise<string> {
  server = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    const child = spawn("git", ["-c", "http.receivepack=true", "http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x", PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "", GIT_PROTOCOL: String(req.headers["git-protocol"] ?? "") } });
    req.pipe(child.stdin);
    let head = true, buf = Buffer.alloc(0);
    child.stdout.on("data", (d: Buffer) => {
      if (!head) return void res.write(d);
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) return;
      head = false;
      for (const line of buf.subarray(0, i).toString().split("\r\n")) {
        const [k, ...v] = line.split(":");
        if (k.toLowerCase() === "status") res.statusCode = parseInt(v.join(":"));
        else res.setHeader(k, v.join(":").trim());
      }
      res.write(buf.subarray(i + 4));
    });
    child.stdout.on("end", () => res.end());
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(server.address() as any).port}`)));
}

/** main.git with one commit, and two workspaces that each add a file on top of it. */
function repos() {
  rmSync(join(root, "repos"), { recursive: true, force: true });
  const dir = join(root, "repos"), work = join(root, "work");
  rmSync(work, { recursive: true, force: true });
  git(root, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "start");
  execFileSync("mkdir", ["-p", dir]);
  git(dir, "clone", "-q", "--bare", work, "main.git");
  git(join(dir, "main.git"), "config", "http.receivepack", "true");
  const heads: Record<string, string> = {};
  for (const ws of ["ws1", "ws2"]) {
    git(work, "checkout", "-q", "-B", ws, "main");
    writeFileSync(join(work, `${ws}.txt`), `${ws}\n`);
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", ws);
    heads[ws] = git(work, "rev-parse", "HEAD");
    git(dir, "clone", "-q", "--bare", "--single-branch", "-b", ws, work, `${ws}.git`);
    git(join(dir, `${ws}.git`), "branch", "-m", ws, "main");
    git(join(dir, `${ws}.git`), "symbolic-ref", "HEAD", "refs/heads/main");
  }
  return { dir, heads };
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "mergery-flow-"));
  execFileSync("mkdir", ["-p", join(root, "repos")]);
  base = await serve(join(root, "repos"));
});

after(() => {
  server?.closeAllConnections();
  server?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

type Created = { id: string; params: any };

/** Just enough of ProjectCoordinator for the merge steps, over a real SQLite database. */
function coordinator(heads: Record<string, string>) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, status TEXT, winner INTEGER, waits_for INTEGER, depends_on TEXT DEFAULT '[]', updated_at INTEGER);
    CREATE TABLE changes (id INTEGER PRIMARY KEY, task_id INTEGER, agent_id TEXT, workspace TEXT, title TEXT, summary TEXT, head TEXT,
      status TEXT, files TEXT DEFAULT '[]', base_version INTEGER, updated_at INTEGER, merged_commit TEXT, merged_version INTEGER, merged_before TEXT);
    CREATE TABLE teams (id INTEGER PRIMARY KEY, goal_task INTEGER, status TEXT);
    CREATE TABLE intents (id INTEGER PRIMARY KEY, task_id INTEGER, released_at INTEGER);
    CREATE TABLE workspaces (name TEXT PRIMARY KEY, status TEXT, done_at INTEGER);
    CREATE TABLE review_requests (change_id INTEGER, status TEXT, done_at INTEGER);
  `);
  const rows = (q: string, args: any[]) => {
    const st = db.prepare(q);
    return /^\s*(SELECT|WITH)/i.test(q) ? (st.all(...args) as any[]) : (st.run(...args), []);
  };
  const sql = { exec: (q: string, ...args: any[]) => { const r = rows(q, args); return { toArray: () => r, one: () => r[0] }; } };
  const events: { kind: string; data: any }[] = [];
  const pending: Promise<unknown>[] = [];
  const created: Created[] = [];
  let status = "running";
  const co: any = {
    sql,
    project: "proj",
    jurisdiction: null,
    mainRepo: "main",
    tokens: new Map(),
    store: { token: async () => "t?expires=9999999999" },
    mainSeed: null,
    checks: null,
    mergeDeadline: null,
    mergingSince: null,
    alarms: [] as number[],
    meta: (k: string) => (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as any)?.value ?? null,
    setMeta: (k: string, v: string | null) => (v === null ? db.prepare("DELETE FROM meta WHERE key = ?").run(k) : db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(k, v)),
    get mainVersion() { return Number(co.meta("main_version") ?? 0); },
    emit: (kind: string, e: any) => events.push({ kind, data: e }),
    change: (id: number) => { const c = db.prepare("SELECT * FROM changes WHERE id = ?").get(id) as any; return { ...c, files: JSON.parse(c.files) }; },
    agentName: (id: string) => id,
    armAlarm: async (at: number) => { co.alarms.push(at); },
    setAlarm: async (at: number) => { co.alarms.push(at); },
    waitUntil: (p: Promise<unknown>) => { pending.push(p); },
    requestReview: () => {},
    withdraw: () => {},
    readCache: { mainMoved: () => {}, drop: () => {} },
    env: {
      MERGE_FLOW: {
        create: async (o: Created) => { created.push(o); return { id: o.id }; },
        get: async () => ({ status: async () => ({ status }) }),
      },
    },
  };
  for (const r of ["main", "ws1", "ws2"]) co.setMeta(`remote:${r}`, `${base}/${r}.git`);
  [1, 2].forEach((n) => {
    db.prepare("INSERT INTO tasks (id, title, status) VALUES (?, ?, 'in_review')").run(n, `task ${n}`);
    db.prepare("INSERT INTO changes (id, task_id, agent_id, workspace, title, head, status, updated_at) VALUES (?, ?, 'ada', ?, ?, ?, 'queued', 0)").run(n, n, `ws${n}`, `change ${n}`, heads[`ws${n}`]);
    db.prepare("INSERT INTO workspaces (name, status) VALUES (?, 'active')").run(`ws${n}`);
  });
  return { co, events, created, settle: () => Promise.all(pending.splice(0)), setStatus: (s: string) => { status = s; } };
}

let setup: ReturnType<typeof repos>;
beforeEach(() => { setup = repos(); });

const branches = () => git(join(setup.dir, "main.git"), "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n").filter(Boolean);
const mainHead = () => git(join(setup.dir, "main.git"), "rev-parse", "main");

test("a merge runs step by step, each from a fresh checkout, and its staged tip waits on a branch", async () => {
  const { co, created, settle } = coordinator(setup.heads);
  assert.equal(await startFlow(co, [1, 2]), true);
  const run = flowState(co)!.run;
  assert.equal(created[0].id, run);
  assert.deepEqual(created[0].params.ids, [1, 2]);
  assert.equal(co.change(1).status, "merging");

  const folded = (await flowFold(co, run, [1, 2]))!;
  assert.equal(folded.landed.length, 2);
  assert.ok(folded.branch && branches().includes(folded.branch), "the tip is staged on a branch of main's repository");
  assert.equal(mainHead(), folded.main, "main hasn't moved yet");

  co.mainSeed = null; // the object was reset between steps
  const checked = (await flowChecks(co, structuredClone(folded)))!;
  assert.deepEqual(checked, folded, "no checks: passes straight through");

  co.mainSeed = null;
  const landed = (await flowLand(co, structuredClone(checked)))!;
  assert.equal(mainHead(), folded.tip, "main moved to the staged tip");
  assert.deepEqual(landed.map((l) => [l.id, l.version]), [[1, 1], [2, 2]]);
  assert.deepEqual(landed[1].files.map((f) => f.path), ["ws2.txt"]);
  assert.equal(co.change(2).status, "merged");
  assert.equal(co.change(2).merged_commit, folded.tip);
  await settle();
  assert.ok(!branches().includes(folded.branch!), "the staged branch is gone once main has the tip");

  // The land step's answer was lost and the Workflow runs it again: same records, no second push.
  co.mainSeed = null;
  const again = (await flowLand(co, structuredClone(checked)))!;
  assert.deepEqual(again.map((l) => [l.id, l.version, l.commit]), landed.map((l) => [l.id, l.version, l.commit]));
  assert.equal(co.mainVersion, 2);

  assert.deepEqual(flowState(co)!.branches, [folded.branch]);
  await endFlow(co, run);
  await settle();
  assert.equal(flowState(co), null);
  assert.deepEqual(branches(), ["main"], "no staged branch is left behind");
  assert.ok(co.alarms.at(-1) <= Date.now(), "the alarm comes straight back for the next batch");
});

test("a step from a run that isn't the current merge does nothing", async () => {
  const { co } = coordinator(setup.heads);
  await startFlow(co, [1]);
  assert.equal(await flowFold(co, "someone-else", [1]), null);
  assert.equal(mainHead(), git(join(setup.dir, "main.git"), "rev-parse", "main"));
});

test("a fold step run again after a cut-off folds again, leaving out what it already sent back", async () => {
  const { co } = coordinator(setup.heads);
  await startFlow(co, [1, 2]);
  const run = flowState(co)!.run;
  const first = (await flowFold(co, run, [1, 2]))!;
  // Change 2 was sent back (a conflict, say) before the object was reset; the Workflow runs fold again.
  co.sql.exec("UPDATE changes SET status = 'conflict' WHERE id = 2");
  co.mainSeed = null;
  const second = (await flowFold(co, run, [1, 2]))!;
  assert.deepEqual(second.landed.map((l) => l.id), [1]);
  assert.notEqual(second.branch, first.branch, "a fresh branch: the first try's can't be pushed over");
});

test("a change that left the merge partway sends the rest back to the queue instead of landing them from a tip that holds it", async () => {
  const { co } = coordinator(setup.heads);
  await startFlow(co, [1, 2]);
  const run = flowState(co)!.run;
  const folded = (await flowFold(co, run, [1, 2]))!;
  co.sql.exec("UPDATE changes SET status = 'closed' WHERE id = 1");
  assert.equal(await flowLand(co, folded), null);
  assert.equal(mainHead(), folded.main);
  assert.equal(co.change(2).status, "queued");
});

test("a Workflow that died settles its changes from main: landed if main has them, back in the queue if not", async () => {
  const { co, setStatus } = coordinator(setup.heads);
  await startFlow(co, [1, 2]);
  const run = flowState(co)!.run;
  // Still running: the alarm leaves it alone and looks again later, and reconcile won't touch its changes.
  assert.equal(await watchFlow(co), true);
  co.sql.exec("UPDATE changes SET updated_at = 0");
  const r = await reconcileMerging(co, [1]);
  assert.match(r[0].outcome, /merge is running/);

  setStatus("errored");
  assert.equal(await watchFlow(co), false);
  assert.equal(flowState(co), null);
  assert.equal(co.change(1).status, "queued", "not on main: back in the queue, approval kept");
  assert.equal(co.meta("merge_attempts:1"), "1");
  void run;
});

test("without the binding, or when the Workflow won't start, the alarm merges inline", async () => {
  const { co } = coordinator(setup.heads);
  co.env.MERGE_FLOW.create = async () => { throw new Error("no workflows here"); };
  assert.equal(await startFlow(co, [1]), false);
  assert.equal(flowState(co), null);
  assert.equal(co.change(1).status, "queued");
  delete co.env.MERGE_FLOW;
  assert.equal(await startFlow(co, [1]), false);
});

test("inline (no Workflow), the steps share one checkout and stage nothing", async () => {
  const { co } = coordinator(setup.heads);
  await startMerge(co, [1, 2]);
  const carry = { w: null };
  const folded = (await foldMerge(co, "inline", [1, 2], carry))!;
  assert.equal(folded.branch, null);
  const checked = (await checkMerge(co, folded, carry))!;
  const landed = (await landMerge(co, checked, carry))!;
  assert.deepEqual(landed.map((l) => l.id), [1, 2]);
  assert.equal(mainHead(), folded.tip);
  assert.deepEqual(branches(), ["main"]);
});

/** A Workflow step runner like Cloudflare's: a step that throws runs again, up to its retry limit, then the throw goes on. */
function steps(log: string[]) {
  return {
    do: async (name: string, config: any, fn?: any) => {
      const run = fn ?? config;
      const limit = fn ? (config.retries?.limit ?? 5) : 5;
      for (let attempt = 1; ; attempt++) {
        try {
          const out = await run({ attempt });
          log.push(`${name}#${attempt}`);
          return structuredClone(out);
        } catch (e) {
          log.push(`${name}#${attempt}!`);
          if (attempt > limit) throw e;
        }
      }
    },
  };
}

function flowWith(stub: Record<string, (...a: any[]) => any>) {
  const env = { PROJECT: { idFromName: (n: string) => n, get: () => stub } };
  return new (MergeFlow as any)({}, env);
}

const payload = { project: "proj", jurisdiction: null, run: "r1", ids: [1] };
const staged = { run: "r1", main: "m", tip: "t", branch: "b", landed: [{ id: 1, before: "m", commit: "t" }] };

test("MergeFlow runs fold, checks, land, after and end, and a cut-off step runs again with the step before it's result", async () => {
  const log: string[] = [], calls: string[] = [];
  let resets = 1;
  const flow = flowWith({
    mergeFlowFold: async (run: string, ids: number[]) => { calls.push(`fold ${run} ${ids}`); return staged; },
    mergeFlowChecks: async (s: any) => {
      calls.push(`checks ${s.tip}`);
      if (resets-- > 0) throw new Error("Durable Object reset because its code was updated.");
      return s;
    },
    mergeFlowLand: async (s: any) => { calls.push(`land ${s.tip}`); return [{ ...s.landed[0], version: 3, files: [] }]; },
    mergeFlowAfter: async (run: string, landed: any[]) => { calls.push(`after ${run} ${landed[0].version}`); },
    mergeFlowEnd: async (run: string, failed?: string) => { calls.push(`end ${run} ${failed ?? "ok"}`); },
  });
  const out = await flow.run({ payload }, steps(log));
  assert.deepEqual(out, { run: "r1", failed: null });
  assert.deepEqual(calls, ["fold r1 1", "checks t", "checks t", "land t", "after r1 3", "end r1 ok"]);
  assert.deepEqual(log, ["fold#1", "checks#1!", "checks#2", "land#1", "after#1", "end#1"]);
});

test("MergeFlow stops after a step that answers null, and still ends", async () => {
  const calls: string[] = [];
  const flow = flowWith({
    mergeFlowFold: async () => { calls.push("fold"); return null; },
    mergeFlowEnd: async (_run: string, failed?: string) => { calls.push(`end ${failed ?? "ok"}`); },
  });
  await flow.run({ payload }, steps([]));
  assert.deepEqual(calls, ["fold", "end ok"]);
});

test("MergeFlow hands a step that keeps failing to end, which settles the changes from main", async () => {
  const calls: string[] = [];
  const flow = flowWith({
    mergeFlowFold: async () => staged,
    mergeFlowChecks: async () => staged,
    mergeFlowLand: async () => { calls.push("land"); throw new Error("exceeded its memory limit"); },
    mergeFlowEnd: async (_run: string, failed?: string) => { calls.push(`end ${failed ?? "ok"}`); },
  });
  const out = await flow.run({ payload }, steps([]));
  assert.equal(calls.filter((c) => c === "land").length, 4, "tried once and retried three times");
  assert.equal(calls.at(-1), "end exceeded its memory limit");
  assert.equal(out.failed, "exceeded its memory limit");
});
