// The merge queue checks out main shallow and deepens a step at a time (a cold checkout of Mergery's own main at
// depth 200 ran the Durable Object out of memory on every first merge try, Dec 21-22 2026).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MERGE_HISTORY, Workspace } from "../src/gitops.ts";

let root = "", server: Server, base = "";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "ada", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "ada", GIT_COMMITTER_EMAIL: "a@x" } }).trim();

/** Smart HTTP over `git http-backend`, the way Artifacts serves a repository. */
function serve(dir: string): Promise<string> {
  server = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    const child = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "", GIT_PROTOCOL: String(req.headers["git-protocol"] ?? "") } });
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

const remote = (name: string) => ({ url: `${base}/${name}.git`, token: "t?expires=9999999999" }) as any;

before(async () => {
  root = mkdtempSync(join(tmpdir(), "mergery-shallow-"));
  const work = join(root, "work");
  git(root, "init", "-q", "-b", "main", work);
  // 30 commits on main, then a branch from commit 30, then 30 more on main: the branch's base is 31 commits back.
  for (let i = 1; i <= 60; i++) {
    if (i === 31) git(work, "branch", "feature");
    writeFileSync(join(work, "main.txt"), `main ${i}\n`);
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", `main ${i}`);
  }
  git(work, "checkout", "-q", "feature");
  writeFileSync(join(work, "feature.txt"), "feature\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "feature");
  git(root, "clone", "-q", "--bare", "--single-branch", "-b", "main", work, "main.git");
  git(root, "clone", "-q", "--bare", "--single-branch", "-b", "feature", work, "ws.git");
  git(join(root, "ws.git"), "symbolic-ref", "HEAD", "refs/heads/feature");
  git(join(root, "ws.git"), "branch", "-m", "feature", "main");
  base = await serve(root);
});

after(() => {
  server?.closeAllConnections();
  server?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

const depthOf = (w: Workspace) => (w as any).depth as number;

test("a merge checkout of main is shallow, and a base further back deepens a step, not to all of history", async () => {
  const w = await Workspace.open(remote("main"), "main", null, MERGE_HISTORY);
  assert.equal(depthOf(w), MERGE_HISTORY);
  assert.equal((await w.log((await w.head())!, 1000)).length, MERGE_HISTORY, "only the last few commits came over");
  const tip = (await w.head())!;
  const head = await w.fetchFrom("ws", remote("ws"), "main", 2);
  const merged = await w.merge(tip, head);
  assert.ok(merged.tree, "merges cleanly");
  assert.equal(depthOf(w), 50, "deepened to the first step, which reaches the base 31 commits back");
  const files = await w.flattenTree(merged.tree!);
  assert.deepEqual([...files.keys()].sort(), ["feature.txt", "main.txt"]);
  assert.equal(await w.readText(files.get("main.txt")!.oid), "main 60\n", "main's side wins where only main changed");
});

test("isAncestor with a limit stops deepening there, so a 'no' doesn't fetch all of history", async () => {
  const w = await Workspace.open(remote("main"), "main", null, MERGE_HISTORY);
  const tip = (await w.head())!;
  const head = await w.fetchFrom("ws", remote("ws"), "main", 2);
  assert.equal(await w.isAncestor(head, tip, 50), false);
  assert.equal(depthOf(w), 50, "stopped at the limit");
  const w2 = await Workspace.open(remote("main"), "main", null, MERGE_HISTORY);
  const first = (await w2.log((await w2.head())!, 1000)).at(-1)!.oid;
  assert.equal(await w2.isAncestor(first, (await w2.head())!, 50), true, "a recent ancestor is found without deepening");
  assert.equal(depthOf(w2), MERGE_HISTORY);
});

test("ensure deepens until an old commit is here", async () => {
  const w = await Workspace.open(remote("main"), "main", null, MERGE_HISTORY);
  const oldest = git(join(root, "main.git"), "rev-list", "--max-parents=0", "main");
  await w.ensure(oldest);
  assert.ok(depthOf(w) > 50, "went past the first step to reach the root commit");
  assert.deepEqual(await w.parents(oldest), []);
});

test("reading the files of a commit older than a shallow checkout deepens to it", async () => {
  const w = await Workspace.open(remote("main"), "main", null, MERGE_HISTORY);
  const old = git(join(root, "main.git"), "rev-parse", "main~40");
  const files = await w.flatten(old);
  assert.equal(await w.readText(files.get("main.txt")!.oid), "main 20\n");
  assert.equal(depthOf(w), 50, "one step was enough");
});

test("a push from a shallow workspace fetch sends the commits past the edge (branchy history, family-calendar #20)", async () => {
  // Main, then a workspace that merges a short branch (2 deep) and a long one (6 deep): the short one reaches
  // main inside the fetch depth, so nothing deepens before the push, and the long one's oldest commits lie past
  // the shallow edge.
  const work = join(root, "branchy");
  git(root, "init", "-q", "-b", "main", work);
  const commit = (name: string) => { writeFileSync(join(work, `${name}.txt`), `${name}\n`); git(work, "add", "."); git(work, "commit", "-q", "-m", name); };
  for (let i = 1; i <= 12; i++) commit(`main-${i}`);
  git(root, "clone", "-q", "--bare", "--single-branch", "-b", "main", work, "branchy-main.git");
  git(work, "checkout", "-q", "-b", "long");
  for (let i = 1; i <= 6; i++) commit(`long-${i}`);
  git(work, "checkout", "-q", "-b", "short", "main");
  commit("short-1");
  commit("short-2");
  git(work, "checkout", "-q", "long");
  git(work, "merge", "-q", "--no-edit", "short");
  commit("fixes");
  git(root, "clone", "-q", "--bare", "--single-branch", "-b", "long", work, "branchy-ws.git");
  git(join(root, "branchy-ws.git"), "symbolic-ref", "HEAD", "refs/heads/long");
  git(join(root, "branchy-ws.git"), "branch", "-m", "long", "main");
  git(join(root, "branchy-main.git"), "config", "http.receivepack", "true");

  const w = await Workspace.open(remote("branchy-main"), "main", null, MERGE_HISTORY);
  const tip = (await w.head())!;
  const head = await w.fetchFrom("ws", remote("branchy-ws"), "main", 5);
  assert.ok(await w.isAncestor(tip, head), "main is reachable inside the fetch, so the merge queue fast-forwards");
  await w.pushBranch(remote("branchy-main"), head, "mergery-merge/test-fold", tip);
  assert.equal(git(join(root, "branchy-main.git"), "rev-parse", "mergery-merge/test-fold"), head);
  assert.equal(git(join(root, "branchy-main.git"), "rev-list", "--count", "mergery-merge/test-fold", "^main"), "10", "every commit of the workspace arrived");
});
