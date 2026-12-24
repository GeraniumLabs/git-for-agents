// The git service (native git in a container, git-service/server.ts) must give the same answers as the in-Worker
// Workspace (isomorphic-git): same file lists, same merged trees, same conflicts, same blame. Both run here against
// repositories served over smart HTTP the way Artifacts serves them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createServer, type Server } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

// src/gitservice.ts extends DurableObject from cloudflare:workers, which isn't available under Node.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject {}", shortCircuit: true };
    return next(specifier, context);
  },
});

const { Workspace, DivergedError } = await import("../src/gitops.ts");
const { RemoteWorkspace, httpCaller } = await import("../src/gitservice.ts");
const { GitService, serve } = await import("../git-service/server.ts");

let root = "", http: Server, base = "", svcServer: any, svcUrl = "", svcDir = "";
const env = { ...process.env, GIT_AUTHOR_NAME: "ada", GIT_AUTHOR_EMAIL: "a@x", GIT_COMMITTER_NAME: "ada", GIT_COMMITTER_EMAIL: "a@x" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
const ada = { name: "ada", email: "ada@agents.mergery.dev" };

/** Smart HTTP over `git http-backend`, pushes allowed, the way Artifacts serves a repository. */
function serveGit(dir: string): Promise<string> {
  http = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    const child = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x", PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "", GIT_PROTOCOL: String(req.headers["git-protocol"] ?? "") } });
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
  return new Promise((ok) => http.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(http.address() as any).port}`)));
}

const remote = (name: string) => ({ url: `${base}/${name}.git`, token: "t?expires=9999999999" });
const caller = () => httpCaller((body) => fetch(`${svcUrl}/call`, { method: "POST", headers: { "content-type": "application/json" }, body }));
const both = async (repo = "main") => ({ w: await Workspace.open(remote(repo)), r: await RemoteWorkspace.open(caller(), remote(repo)) });

function write(dir: string, files: Record<string, string>) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
}
function commit(dir: string, msg: string, files: Record<string, string>) {
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
}
/** A bare repository on the HTTP server whose main is `branch` of the work tree. */
function publish(work: string, branch: string, name: string) {
  const bare = join(root, `${name}.git`);
  rmSync(bare, { recursive: true, force: true });
  git(root, "clone", "-q", "--bare", "--single-branch", "-b", branch, work, bare);
  if (branch !== "main") git(bare, "branch", "-m", branch, "main");
  git(bare, "symbolic-ref", "HEAD", "refs/heads/main");
  git(bare, "config", "http.receivepack", "true");
}

let work = "";
before(async () => {
  root = mkdtempSync(join(tmpdir(), "mergery-gitsvc-"));
  work = join(root, "work");
  git(root, "init", "-q", "-b", "main", work);
  commit(work, "start", { "README.md": "hello\n", "src/a.ts": "one\ntwo\nthree\nfour\nfive\n", "src/deep/b.ts": "b\n", "bin.dat": "x\u0000y" });
  commit(work, "second", { "src/a.ts": "one\ntwo\nthree\nfour\nfive\nsix\n" });
  // Three branches off main: one merges cleanly, one conflicts, one deletes what the other edits.
  git(work, "branch", "clean"); git(work, "branch", "clash"); git(work, "branch", "gone");
  commit(work, "main moves", { "src/a.ts": "ONE\ntwo\nthree\nfour\nfive\nsix\n", "new/main.txt": "m\n" });
  git(work, "checkout", "-q", "clean");
  commit(work, "clean", { "src/a.ts": "one\ntwo\nthree\nfour\nfive\nSIX\n", "src/deep/c.ts": "c\n" });
  git(work, "checkout", "-q", "clash");
  commit(work, "clash", { "src/a.ts": "uno\ntwo\nthree\nfour\nfive\nsix\n", "bin.dat": "x\u0000z" });
  git(work, "checkout", "-q", "gone");
  git(work, "rm", "-q", "README.md");
  git(work, "commit", "-q", "-m", "gone");
  git(work, "checkout", "-q", "main");
  commit(work, "readme", { "README.md": "hello there\n" });
  publish(work, "main", "main");
  for (const b of ["clean", "clash", "gone"]) publish(work, b, b);
  base = await serveGit(root);
  svcDir = join(root, "svc", "repo.git");
  svcServer = await serve(new GitService(svcDir), 0, "127.0.0.1");
  svcUrl = `http://127.0.0.1:${svcServer.address().port}`;
});

after(() => {
  http?.close();
  svcServer?.close();
  rmSync(root, { recursive: true, force: true });
});

test("the same head, files and blobs from both engines", async () => {
  const { w, r } = await both();
  const head = (await w.head())!;
  assert.equal(await r.head(), head);
  assert.deepEqual([...(await r.flatten(head))], [...(await w.flatten(head))]);
  const flat = await w.flatten(head);
  assert.equal(await r.readText(flat.get("src/a.ts")!.oid), await w.readText(flat.get("src/a.ts")!.oid));
  assert.deepEqual(await r.readBytes(flat.get("bin.dat")!.oid), await w.readBytes(flat.get("bin.dat")!.oid));
  assert.equal(await r.treeOf(head), await w.treeOf(head));
  assert.equal(await r.blobAt(head, "src/deep/b.ts"), await w.blobAt(head, "src/deep/b.ts"));
  assert.equal(await r.blobAt(head, "src/nope.ts"), null);
  assert.equal(await r.blobAt(head, "src"), null);
});

test("log, changes and ancestry agree", async () => {
  const { w, r } = await both();
  const head = (await w.head())!;
  const [lw, lr] = [await w.log(head, 10), await r.log(head, 10)];
  assert.deepEqual(lr.map((c) => [c.oid, c.parents, c.author, c.message.trim()]), lw.map((c) => [c.oid, c.parents, c.author, c.message.trim()]));
  const first = lw.at(-1)!.oid;
  assert.deepEqual(await r.changes(first, head), await w.changes(first, head));
  assert.deepEqual(await r.changes(null, first), await w.changes(null, first));
  assert.equal(await r.isAncestor(first, head), true);
  assert.equal(await r.isAncestor(head, first), false);
  assert.deepEqual(await r.parents(head), await w.parents(head));
});

test("a clean merge makes the very same tree", async () => {
  const { w, r } = await both();
  const tip = (await w.head())!;
  const theirsW = await w.fetchFrom("ws", remote("clean"));
  const theirsR = await r.fetchFrom("ws", remote("clean"));
  assert.equal(theirsR, theirsW);
  assert.equal(await r.mergeBase(tip, theirsR), await w.mergeBase(tip, theirsW));
  const mw = await w.merge(tip, theirsW), mr = await r.merge(tip, theirsR);
  assert.ok(mw.tree && mr.tree);
  assert.equal(mr.tree, mw.tree);
  assert.equal(mr.base, mw.base);
  const merged = await r.flattenTree(mr.tree!);
  assert.equal(await r.readText(merged.get("src/a.ts")!.oid), "ONE\ntwo\nthree\nfour\nfive\nSIX\n");
  assert.ok(merged.has("src/deep/c.ts") && merged.has("new/main.txt"));
});

test("conflicts come back the same: content, binary, modify-delete", async () => {
  const { w, r } = await both();
  const tip = (await w.head())!;
  for (const branch of ["clash", "gone"]) {
    const t = await w.fetchFrom(branch, remote(branch));
    await r.fetchFrom(branch, remote(branch));
    const mw = await w.merge(tip, t), mr = await r.merge(tip, t);
    assert.equal(mr.tree, null);
    assert.deepEqual(mr.conflicts, mw.conflicts);
  }
  // Resolutions settle a conflict the same way too.
  const t = await r.fetchFrom("clash", remote("clash"));
  const res = { "src/a.ts": "uno\ntwo\n", "bin.dat": null };
  await w.fetchFrom("clash", remote("clash"));
  assert.equal((await r.merge(tip, t, res)).tree, (await w.merge(tip, t, res)).tree);
  assert.ok((await r.merge(tip, t, res)).tree);
});

test("blame gives every line the same commit", async () => {
  const { w, r } = await both();
  const head = (await w.head())!;
  assert.deepEqual(await r.blame(head, "src/a.ts"), await w.blame(head, "src/a.ts"));
  assert.equal(await r.blame(head, "missing.txt"), null);
});

test("commit files and push to a workspace; push is refused unless it fast-forwards", async () => {
  publish(work, "main", "ws1");
  const r = await RemoteWorkspace.open(caller(), remote("ws1"));
  const parent = (await r.head())!;
  const c = await r.commitFiles(parent, { "src/a.ts": "changed\n", "README.md": null, "added/x.txt": "x\n" }, "edit", ada);
  const w = await Workspace.open(remote("main"));
  const cw = await w.commitFiles(parent, { "src/a.ts": "changed\n", "README.md": null, "added/x.txt": "x\n" }, "edit", ada);
  // Commits differ by their timestamps; the trees they point at must not.
  assert.equal(await r.treeOf(c), await w.treeOf(cw));
  await r.push(remote("ws1"), c);
  assert.equal(git(join(root, "ws1.git"), "rev-parse", "main"), c);
  // Not a fast-forward from c: refused.
  const other = await r.commit(await r.treeOf(parent), [parent], "sideways", ada);
  await assert.rejects(r.push(remote("ws1"), other));
  assert.equal(git(join(root, "ws1.git"), "rev-parse", "main"), c);
  // A branch for a check run, then gone again.
  await r.pushBranch(remote("ws1"), other, "check-1", parent);
  assert.equal(git(join(root, "ws1.git"), "rev-parse", "check-1"), other);
  await r.deleteBranch(remote("ws1"), "check-1");
  assert.throws(() => git(join(root, "ws1.git"), "rev-parse", "--verify", "-q", "check-1"));
});

test("pushOut copies main to a mirror, refuses a diverged copy unless forced", async () => {
  const mirror = join(root, "mirror.git");
  git(root, "init", "-q", "--bare", "-b", "main", mirror);
  git(mirror, "config", "http.receivepack", "true");
  const r = await RemoteWorkspace.open(caller(), remote("main"));
  const head = (await r.head())!;
  const url = `${base}/mirror.git`;
  assert.equal(await RemoteWorkspace.remoteHead(caller(), url, "tok", "main"), null);
  assert.deepEqual(await r.pushOut(url, "tok", head), { before: null, pushed: true, forced: false });
  assert.equal(git(mirror, "rev-parse", "main"), head);
  assert.deepEqual(await r.pushOut(url, "tok", head), { before: head, pushed: false, forced: false });
  // Someone pushes to the copy directly.
  const stray = git(mirror, "commit-tree", git(mirror, "rev-parse", `${head}^{tree}`), "-p", head, "-m", "stray");
  git(mirror, "update-ref", "refs/heads/main", stray);
  const next = await r.commit(await r.treeOf(head), [head], "next", ada);
  await assert.rejects(r.pushOut(url, "tok", next), (e: unknown) => e instanceof DivergedError);
  assert.deepEqual(await r.pushOut(url, "tok", next, "main", true), { before: stray, pushed: true, forced: true });
  assert.equal(git(mirror, "rev-parse", "main"), next);
});

test("notes are added to what the remote already has, text kept exactly", async () => {
  publish(work, "main", "notes");
  const r = await RemoteWorkspace.open(caller(), remote("notes"));
  const head = (await r.head())!;
  const [first] = await r.log(head, 2).then((l) => l.slice(1));
  await r.addNotes(remote("notes"), [{ oid: head, text: "why: #1\n\n  indented\n" }], ada);
  await r.addNotes(remote("notes"), [{ oid: first.oid, text: "why: #0" }], ada);
  const bare = join(root, "notes.git");
  assert.equal(execFileSync("git", ["notes", "--ref=loom", "show", head], { cwd: bare, encoding: "utf8" }), "why: #1\n\n  indented\n");
  assert.equal(execFileSync("git", ["notes", "--ref=loom", "show", first.oid], { cwd: bare, encoding: "utf8" }), "why: #0");
});

test("revert undoes a commit on top of a later one", async () => {
  const { w, r } = await both();
  const head = (await w.head())!;
  const [, prev, prev2] = await w.log(head, 3);
  const rw = await w.revert(prev.oid, prev2.oid, head), rr = await r.revert(prev.oid, prev2.oid, head);
  assert.deepEqual(rr, rw);
});

test("an empty repository opens with no head", async () => {
  git(root, "init", "-q", "--bare", "-b", "main", join(root, "empty.git"));
  const r = await RemoteWorkspace.open(caller(), remote("empty"));
  assert.equal(await r.head(), null);
  const c = await r.commitFiles(null, { "a.txt": "a\n" }, "first", ada);
  await r.push(remote("empty"), c);
  assert.equal(git(join(root, "empty.git"), "rev-parse", "main"), c);
});

test("after a restart the workspace opens again and replays its fetches", async () => {
  const r = await RemoteWorkspace.open(caller(), remote("main"));
  const t = await r.fetchFrom("ws", remote("clean"));
  // The service restarts: a new process on the same disk, with no sessions.
  svcServer.close();
  svcServer = await serve(new GitService(svcDir), 0, "127.0.0.1");
  svcUrl = `http://127.0.0.1:${svcServer.address().port}`;
  (r as any).call = caller();
  const head = (await r.head())!;
  assert.ok((await r.merge(head, t)).tree);
});

test("idle sessions are swept and their refs dropped", async () => {
  const svc = new GitService(join(root, "sweep", "repo.git"));
  const { sid } = (await svc.call("open", undefined, { remote: { url: `${base}/main.git`, auth: "" }, branch: "main" })) as any;
  assert.ok((await svc.repo.refsUnder(`refs/s/${sid}/`)).length);
  await svc.sweep(Date.now() + 16 * 60_000);
  assert.deepEqual(await svc.repo.refsUnder(`refs/s/${sid}/`), []);
  await assert.rejects(svc.call("head", sid, {}), /no session/);
  svc.repo.close();
});

test("a remote that is itself shallow (an import) still opens", async () => {
  const bare = join(root, "shallow.git");
  git(root, "clone", "-q", "--bare", "--depth", "2", `file://${join(root, "main.git")}`, bare);
  const r = await RemoteWorkspace.open(caller(), remote("shallow"));
  const head = git(bare, "rev-parse", "main");
  assert.equal(await r.head(), head);
  assert.deepEqual([...(await r.flatten(head))], [...(await (await Workspace.open(remote("shallow"))).flatten(head))]);
});

test("openRepo picks the engine by the project's gitService mode, and falls back when the service is down", async () => {
  const { openRepo, openMain, gitServiceMode, setGitServiceMode } = await import("../src/coordinator/git.ts");
  const meta = new Map<string, string>();
  const co: any = {
    project: "p", mainSeed: null, mainRepo: "main",
    env: { GIT_SERVICE_URL: svcUrl },
    meta: (k: string) => meta.get(k) ?? null,
    setMeta: (k: string, v: string | null) => (v === null ? meta.delete(k) : meta.set(k, v)),
  };
  const origin = remote("main");
  assert.equal(gitServiceMode(co), "off");
  assert.ok((await openRepo(co, origin, "read")) instanceof Workspace);
  setGitServiceMode(co, "reads");
  assert.ok((await openRepo(co, origin, "read")) instanceof RemoteWorkspace);
  assert.ok((await openRepo(co, origin, "write")) instanceof Workspace);
  setGitServiceMode(co, "all");
  for (const p of ["read", "write", "mirror"] as const) assert.ok((await openRepo(co, origin, p)) instanceof RemoteWorkspace);
  // openMain keeps a seed only for the in-Worker engine.
  assert.ok((await openMain(co, "write", origin)) instanceof RemoteWorkspace);
  assert.equal(co.mainSeed, null);
  assert.throws(() => setGitServiceMode(co, "sometimes"), /off, reads or all/);
  // The service is unreachable: isomorphic-git does the job, and the fallback is on record.
  co.env.GIT_SERVICE_URL = "http://127.0.0.1:9";
  assert.ok((await openRepo(co, origin, "read")) instanceof Workspace);
  assert.equal(JSON.parse(meta.get("git_service_fallback")!).purpose, "read");
  // No service at all: it can't be turned on.
  co.env = {};
  assert.throws(() => setGitServiceMode(co, "all"), /no git service/);
  setGitServiceMode(co, "off");
  assert.equal(gitServiceMode(co), "off");
});
