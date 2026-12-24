// Mergery's git service: native git for one project, in a container its
// GitService Durable Object owns (../src/gitservice.ts). The project's object
// used to do every merge, file list and push with isomorphic-git inside its
// 128 MB; here git has a real disk and a gigabyte, keeps one bare repository
// warm between calls, and fetches only what's new.
//
// The API is the Workspace's (../src/gitops.ts), one POST per method:
// POST /call {op, sid?, args} -> {result} or {error, code}. `open` starts a
// session: its own refs (refs/s/<sid>/…) over the shared objects, the way a
// Workspace is its own refs over a seed's objects. Sessions end after
// SESSION_IDLE_MS without a call. The merge and blame logic is ../src/gitcore.ts,
// the same code the Workspace runs, so both give the same trees and conflicts.
//
// Remotes come with a ready Authorization header (`auth`), so no token logic
// lives here and nothing is written to disk but objects and refs.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FlatTree, type Identity, applyWrites, blameLines, diffFlat, threeWay } from "../src/gitcore.ts";

/** A session's refs go after this long without a call. */
export const SESSION_IDLE_MS = 15 * 60_000;

export interface WireRemote {
  url: string;
  /** The whole Authorization header value, e.g. "Basic eDp0b2tlbg==". Empty for none. */
  auth: string;
}

export class GitError extends Error {
  constructor(message: string, public code = "git", public status = 500) {
    super(message);
  }
}

// ── running git ──────────────────────────────────────────────────────────────

interface RunOpts { input?: string | Buffer; env?: Record<string, string>; auth?: string; ok?: number[] }

export class Repo {
  private cat: CatFile | null = null;
  /** Network and ref writes, one at a time: git's lockfiles turn concurrent ones away. */
  private chain: Promise<unknown> = Promise.resolve();
  /** Flattened trees by tree oid: immutable, and merges read the same ones again and again. */
  private flats = new Map<string, FlatTree>();

  constructor(readonly dir: string) {}

  async init() {
    if (!existsSync(join(this.dir, "HEAD"))) {
      mkdirSync(this.dir, { recursive: true });
      await this.git(["init", "-q", "--bare", "-b", "main"]);
    }
    // A merge's own objects stay loose until git packs them; nothing here needs reflogs.
    for (const [k, v] of [["core.logAllRefUpdates", "false"], ["fetch.writeCommitGraph", "true"], ["gc.autoDetach", "false"], ["protocol.version", "2"], ["credential.helper", ""], ["advice.graftFileDeprecated", "false"]]) {
      await this.git(["config", k, v]);
    }
  }

  git(args: string[], o: RunOpts = {}): Promise<Buffer> {
    const pre = o.auth ? ["-c", `http.extraHeader=Authorization: ${o.auth}`] : [];
    return new Promise((resolve, reject) => {
      const p = spawn("git", [...pre, ...args], { cwd: this.dir, env: { ...process.env, GIT_DIR: this.dir, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true", ...o.env } });
      const out: Buffer[] = [], err: Buffer[] = [];
      p.stdout.on("data", (d) => out.push(d));
      p.stderr.on("data", (d) => err.push(d));
      p.on("error", reject);
      p.on("close", (code) => {
        if (code === 0 || o.ok?.includes(code ?? -1)) return resolve(Object.assign(Buffer.concat(out), { code }));
        const msg = Buffer.concat(err).toString().trim() || `git ${args[0]} exited ${code}`;
        reject(new GitError(o.auth ? msg.replaceAll(o.auth, "***") : msg));
      });
      if (o.input !== undefined) p.stdin.end(o.input); else p.stdin.end();
    });
  }

  /** Run network and ref-writing steps one at a time. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  objects(): CatFile {
    if (!this.cat || this.cat.dead) this.cat = new CatFile(this.dir);
    return this.cat;
  }

  async exists(oid: string): Promise<boolean> {
    return (await this.git(["cat-file", "-e", oid], { ok: [1, 128] }) as any).code === 0;
  }

  async readCommit(oid: string): Promise<{ tree: string; parents: string[]; author: { name: string; email: string; at: number }; message: string }> {
    const o = await this.objects().read(oid);
    if (!o || o.type !== "commit") throw new GitError(`commit ${oid} not found`, "missing", 404);
    return parseCommit(o.data.toString("utf8"));
  }

  async flattenTree(tree: string): Promise<FlatTree> {
    const hit = this.flats.get(tree);
    if (hit) return new Map(hit);
    const out: FlatTree = new Map();
    const raw = (await this.git(["ls-tree", "-r", "-z", "--full-tree", tree])).toString("utf8");
    for (const line of raw.split("\0")) {
      if (!line) continue;
      const tab = line.indexOf("\t");
      const [mode, , oid] = line.slice(0, tab).split(" ");
      out.set(line.slice(tab + 1), { oid, mode });
    }
    if (this.flats.size > 64) this.flats.delete(this.flats.keys().next().value!);
    this.flats.set(tree, out);
    return new Map(out);
  }

  async flatten(commit: string | null): Promise<FlatTree> {
    if (!commit) return new Map();
    return this.flattenTree((await this.readCommit(commit)).tree);
  }

  async readBytes(oid: string): Promise<Buffer> {
    const o = await this.objects().read(oid);
    if (!o) throw new GitError(`object ${oid} not found`, "missing", 404);
    return o.data;
  }

  async readText(oid: string): Promise<string> {
    return (await this.readBytes(oid)).toString("utf8");
  }

  async writeText(text: string): Promise<string> {
    return (await this.git(["hash-object", "-w", "--stdin"], { input: text })).toString().trim();
  }

  /** Nested trees from a flat map, through a scratch index: two processes, however many folders. */
  async writeFlat(flat: FlatTree): Promise<string> {
    const scratch = mkdtempSync(join(tmpdir(), "idx-"));
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    try {
      const lines = [...flat].map(([path, e]) => `${e.mode} ${e.oid}\t${path}`).join("\0");
      await this.git(["update-index", "-z", "--index-info"], { env, input: lines ? lines + "\0" : "" });
      return (await this.git(["write-tree", "--missing-ok"], { env })).toString().trim();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async commit(tree: string, parents: string[], message: string, author: Identity): Promise<string> {
    const date = `${Math.floor(Date.now() / 1000)} +0000`;
    const env = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email, GIT_COMMITTER_DATE: date };
    return (await this.git(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { env, input: message })).toString().trim();
  }

  async isAncestor(a: string, d: string): Promise<boolean> {
    if (a === d) return true;
    const r = (await this.git(["merge-base", "--is-ancestor", a, d], { ok: [1] })) as any;
    return r.code === 0;
  }

  async mergeBase(a: string, b: string): Promise<string | null> {
    const r = await this.git(["merge-base", a, b], { ok: [1] });
    return r.toString().trim() || null;
  }

  async blobAt(commit: string, path: string): Promise<string | null> {
    const o = await this.objects().info(`${commit}:${path}`);
    return o && o.type === "blob" ? o.oid : null;
  }

  async lsRemote(r: WireRemote, ref: string): Promise<string | null> {
    const out = (await this.git(["ls-remote", r.url, ref], { auth: r.auth })).toString();
    for (const line of out.split("\n")) {
      const [oid, name] = line.split("\t");
      if (name === ref) return oid;
    }
    return null;
  }

  async defaultBranch(r: WireRemote): Promise<string> {
    const out = (await this.git(["ls-remote", "--symref", r.url, "HEAD"], { auth: r.auth })).toString();
    return /^ref: refs\/heads\/(\S+)\tHEAD/m.exec(out)?.[1] ?? "main";
  }

  /** Fetch `branch` of a remote into `ref`; null when the remote has no such branch (an empty repository). */
  fetch(r: WireRemote, branch: string, ref: string, missingOk = false): Promise<string | null> {
    return this.serial(async () => {
      try {
        // --update-shallow: a remote that is itself shallow (an import keeps only recent history) is otherwise
        // turned away silently, ref not written, exit 0.
        await this.git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--update-shallow", r.url, `+refs/heads/${branch}:${ref}`], { auth: r.auth });
      } catch (e: any) {
        if (missingOk && /couldn't find remote ref|not found|does not appear|empty/i.test(String(e.message))) return null;
        throw e;
      }
      return (await this.git(["rev-parse", ref])).toString().trim();
    });
  }

  updateRef(ref: string, oid: string | null): Promise<void> {
    return this.serial(async () => {
      if (oid) await this.git(["update-ref", "--no-deref", ref, oid]);
      else await this.git(["update-ref", "-d", ref], { ok: [1] });
    });
  }

  /** Push `oid` (or delete with null) to `branch` on a remote. Rejected unless it fast-forwards, unless `force`. */
  push(r: WireRemote, oid: string | null, ref: string, force = false): Promise<void> {
    return this.serial(async () => {
      await this.git(["push", "-q", "--no-verify", r.url, `${force ? "+" : ""}${oid ?? ""}:${ref}`], { auth: r.auth });
    });
  }

  async refsUnder(prefix: string): Promise<string[]> {
    return (await this.git(["for-each-ref", "--format=%(refname)", prefix])).toString().split("\n").filter(Boolean);
  }

  deleteRefs(refs: string[]): Promise<void> {
    if (!refs.length) return Promise.resolve();
    return this.serial(async () => { await this.git(["update-ref", "--stdin"], { input: refs.map((r) => `delete ${r}\n`).join("") }); });
  }

  close() { this.cat?.close(); }
}

/** One long-running `git cat-file --batch`: an object read is a line written, not a process started. */
export class CatFile {
  private p;
  private buf = Buffer.alloc(0);
  private waiting: { resolve: (v: { oid: string; type: string; data: Buffer } | null) => void; reject: (e: Error) => void }[] = [];
  dead = false;

  constructor(dir: string) {
    this.p = spawn("git", ["cat-file", "--batch"], { cwd: dir, env: { ...process.env, GIT_DIR: dir } });
    this.p.stdout.on("data", (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.drain(); });
    const die = (e: Error) => { this.dead = true; for (const w of this.waiting.splice(0)) w.reject(e); };
    this.p.on("close", () => die(new GitError("git cat-file stopped")));
    this.p.on("error", die);
    this.p.stdin.on("error", die);
  }

  private drain() {
    while (this.waiting.length) {
      const nl = this.buf.indexOf(10);
      if (nl < 0) return;
      const header = this.buf.subarray(0, nl).toString();
      if (header.endsWith(" missing") || header.endsWith(" ambiguous")) {
        this.buf = this.buf.subarray(nl + 1);
        this.waiting.shift()!.resolve(null);
        continue;
      }
      const [oid, type, size] = header.split(" ");
      const n = Number(size);
      if (this.buf.length < nl + 1 + n + 1) return;
      const data = Buffer.from(this.buf.subarray(nl + 1, nl + 1 + n));
      this.buf = this.buf.subarray(nl + 2 + n);
      this.waiting.shift()!.resolve({ oid, type, data });
    }
  }

  read(name: string): Promise<{ oid: string; type: string; data: Buffer } | null> {
    if (this.dead) return Promise.reject(new GitError("git cat-file stopped"));
    if (/[\n\r]/.test(name)) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.p.stdin.write(`${name}\n`);
    });
  }

  async info(name: string) {
    return this.read(name);
  }

  close() { this.p.kill(); }
}

export function parseCommit(text: string) {
  const end = text.indexOf("\n\n");
  const head = end < 0 ? text : text.slice(0, end);
  const message = end < 0 ? "" : text.slice(end + 2);
  let tree = "", author = { name: "", email: "", at: 0 };
  const parents: string[] = [];
  for (const line of head.split("\n")) {
    if (line.startsWith("tree ")) tree = line.slice(5);
    else if (line.startsWith("parent ")) parents.push(line.slice(7));
    else if (line.startsWith("author ")) {
      const m = /^author (.*) <([^>]*)> (\d+) [+-]\d{4}$/.exec(line);
      if (m) author = { name: m[1], email: m[2], at: Number(m[3]) * 1000 };
    }
  }
  return { tree, parents, author, message };
}

// ── sessions: a Workspace's worth of refs ─────────────────────────────────────

interface Session {
  id: string;
  last: number;
  branch: string;
}

export class GitService {
  readonly repo: Repo;
  private sessions = new Map<string, Session>();
  private ready: Promise<void>;
  /** Calls served, for /health. */
  served = 0;

  constructor(dir: string) {
    this.repo = new Repo(dir);
    this.ready = this.repo.init();
  }

  private ref(s: Session, kind: "heads" | "remotes" | "notes", name: string) {
    return `refs/s/${s.id}/${kind}/${name}`;
  }

  private session(sid: string | undefined): Session {
    const s = sid ? this.sessions.get(sid) : undefined;
    if (!s) throw new GitError(`no session ${sid ?? ""}: it ended (idle, or the service restarted); open again`, "session", 410);
    s.last = Date.now();
    return s;
  }

  /** End idle sessions and drop their refs; objects stay for the next one. */
  async sweep(now = Date.now()) {
    for (const s of [...this.sessions.values()]) {
      if (now - s.last < SESSION_IDLE_MS) continue;
      this.sessions.delete(s.id);
      await this.repo.deleteRefs(await this.repo.refsUnder(`refs/s/${s.id}/`)).catch(() => {});
    }
  }

  async call(op: string, sid: string | undefined, a: any): Promise<unknown> {
    await this.ready;
    this.served++;
    const repo = this.repo;
    if (op === "open") {
      const s: Session = { id: crypto.randomUUID().replace(/-/g, "").slice(0, 16), last: Date.now(), branch: a.branch ?? "main" };
      this.sessions.set(s.id, s);
      const head = await repo.fetch(a.remote, s.branch, this.ref(s, "remotes", `origin/${s.branch}`), true);
      if (head) await repo.updateRef(this.ref(s, "heads", s.branch), head);
      return { sid: s.id, head };
    }
    if (op === "remoteHead") return repo.lsRemote(a.remote, `refs/heads/${a.branch ?? "main"}`);
    if (op === "health") return { sessions: this.sessions.size, served: this.served };
    if (op === "close") {
      const s = this.sessions.get(sid ?? "");
      if (s) { this.sessions.delete(s.id); await repo.deleteRefs(await repo.refsUnder(`refs/s/${s.id}/`)); }
      return null;
    }
    const s = this.session(sid);
    switch (op) {
      case "head": {
        const r = (await repo.git(["rev-parse", "--verify", "-q", this.ref(s, "heads", a.branch ?? "main")], { ok: [1] })).toString().trim();
        return r || null;
      }
      case "fetchFrom": return repo.fetch(a.remote, a.branch ?? "main", this.ref(s, "remotes", `${a.name}/${a.branch ?? "main"}`));
      case "fetchSource": {
        const branch = a.branch || (await repo.defaultBranch(a.remote));
        const head = await repo.fetch(a.remote, branch, this.ref(s, "remotes", `source/${branch}`));
        return { branch, head };
      }
      case "isAncestor": return repo.isAncestor(a.ancestor, a.descendant);
      case "mergeBase": return repo.mergeBase(a.a, a.b);
      case "treeOf": return (await repo.readCommit(a.commit)).tree;
      case "flatten": return [...(await repo.flatten(a.commit))].map(([p, e]) => [p, e.oid, e.mode]);
      case "flattenTree": return [...(await repo.flattenTree(a.tree))].map(([p, e]) => [p, e.oid, e.mode]);
      case "readBytes": return (await repo.readBytes(a.oid)).toString("base64");
      case "readText": return repo.readText(a.oid);
      case "readTexts": return Promise.all((a.oids as string[]).map((o) => repo.readText(o)));
      case "writeText": return repo.writeText(a.text);
      case "writeFlat": return repo.writeFlat(new Map((a.entries as [string, string, string][]).map(([p, oid, mode]) => [p, { oid, mode }])));
      case "commit": return repo.commit(a.tree, a.parents, a.message, a.author);
      case "commitFiles": {
        const tree = await repo.writeFlat(await applyWrites(repo, await repo.flatten(a.parent), a.files));
        return repo.commit(tree, a.parent ? [a.parent] : [], a.message, a.author);
      }
      case "push": {
        await repo.push(a.remote, a.commit, `refs/heads/${a.branch ?? "main"}`);
        return null;
      }
      case "pushBranch": {
        // Native git sends only what the remote lacks, so there's no need to go by way of `base`.
        await repo.push(a.remote, a.commit, `refs/heads/${a.branch}`);
        return null;
      }
      case "deleteBranch": {
        await repo.push(a.remote, null, `refs/heads/${a.branch}`);
        return null;
      }
      case "pushOut": return this.pushOut(a.remote, a.commit, a.branch ?? "main", !!a.force);
      case "addNotes": return this.addNotes(s, a.remote, a.notes, a.author, a.name ?? "loom");
      case "log": return this.log(a.ref, a.depth ?? 50, s);
      case "blobAt": return repo.blobAt(a.commit, a.path);
      case "blame": return blameLines({ blobAt: (c, p) => repo.blobAt(c, p), firstParent: async (c) => (await repo.readCommit(c)).parents[0] ?? null, readText: (o) => repo.readText(o) }, a.head, a.path, a.depth ?? 300);
      case "changes": return diffFlat(await repo.flatten(a.from), await repo.flatten(a.to));
      case "merge": {
        const base = await repo.mergeBase(a.ours, a.theirs);
        return threeWay(repo, base, a.ours, a.theirs, a.resolutions ?? {});
      }
      case "revert": {
        await this.ensure(a.commit);
        if (a.before) await this.ensure(a.before);
        return threeWay(repo, a.commit, a.ours, a.before, {});
      }
      case "ensure": await this.ensure(a.oid); return null;
      case "parents": return (await repo.readCommit(a.oid)).parents;
      default: throw new GitError(`unknown operation ${op}`, "op", 400);
    }
  }

  private async ensure(oid: string) {
    if (!(await this.repo.exists(oid))) throw new GitError(`commit ${oid} not found`, "missing", 404);
  }

  private resolve(s: Session, ref: string): string {
    if (/^[0-9a-f]{40}$/.test(ref)) return ref;
    // A branch name as a Workspace knows it: its local heads.
    return this.ref(s, "heads", ref.replace(/^refs\/heads\//, ""));
  }

  private async log(ref: string, depth: number, s: Session) {
    const out = (await this.repo.git(["log", "-z", `--max-count=${depth}`, "--format=%H%x01%P%x01%an%x01%ae%x01%at%x01%B", this.resolve(s, ref), "--"])).toString("utf8");
    return out.split("\0").filter(Boolean).map((rec) => {
      const [oid, parents, name, email, at, ...msg] = rec.split("\x01");
      return { oid, message: msg.join("\x01"), parents: parents ? parents.split(" ") : [], author: { name, email, at: Number(at) * 1000 } };
    });
  }

  private async pushOut(r: WireRemote, commit: string, branch: string, force: boolean) {
    const ref = `refs/heads/${branch}`;
    const before = await this.repo.lsRemote(r, ref);
    if (before === commit) return { before, pushed: false, forced: false };
    let forced = false;
    if (before && !(await this.repo.exists(before).then((ok) => ok && this.repo.isAncestor(before, commit)).catch(() => false))) {
      if (!force) return { diverged: { branch, theirs: before } };
      forced = true;
    }
    await this.repo.push(r, commit, ref, forced);
    return { before, pushed: true, forced };
  }

  private async addNotes(s: Session, r: WireRemote, notes: { oid: string; text: string }[], author: Identity, name: string) {
    const remoteRef = `refs/notes/${name}`;
    // git notes wants its ref under refs/notes/: a name of the session's own.
    const local = `refs/notes/s-${s.id}-${name}`;
    const env = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email };
    try {
      await this.repo.serial(() => this.repo.git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--update-shallow", r.url, `+${remoteRef}:${local}`], { auth: r.auth }));
    } catch (e: any) {
      if (!/couldn't find remote ref|not found|empty/i.test(String(e.message))) throw e;
      await this.repo.updateRef(local, null);
    }
    await this.repo.serial(async () => {
      for (const n of notes) {
        // The note's text exactly as given (git notes -m would clean it up): write the blob, then reuse it.
        const blob = await this.repo.writeText(n.text);
        await this.repo.git(["notes", `--ref=${local}`, "add", "-f", "-C", blob, n.oid], { env });
      }
    });
    try {
      await this.repo.push(r, local, remoteRef);
    } finally {
      await this.repo.updateRef(local, null).catch(() => {});
    }
    return null;
  }
}

// ── HTTP ──────────────────────────────────────────────────────────────────────

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function send(res: ServerResponse, status: number, value: unknown) {
  const text = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

export function serve(svc: GitService, port: number, host = "0.0.0.0") {
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") return send(res, 200, await svc.call("health", undefined, {}));
      if (req.method !== "POST" || req.url !== "/call") return send(res, 404, { error: "POST /call", code: "op" });
      const { op, sid, args } = await body(req);
      send(res, 200, { result: (await svc.call(op, sid, args ?? {})) ?? null });
    } catch (e: any) {
      send(res, e instanceof GitError ? e.status : 500, { error: String(e?.message ?? e), code: e instanceof GitError ? e.code : "internal" });
    }
  });
  const sweeper = setInterval(() => svc.sweep().catch(() => {}), 60_000);
  sweeper.unref();
  server.on("close", () => { clearInterval(sweeper); svc.repo.close(); });
  return new Promise<typeof server>((ok) => server.listen(port, host, () => ok(server)));
}

// Started as a program (the container's CMD), not imported by a test.
if (process.argv[1] && /server\.(m?js|ts)$/.test(process.argv[1]) && process.env.MERGERY_GIT_SERVICE !== "import") {
  const dir = process.env.GIT_SERVICE_REPO ?? "/data/repo.git";
  const port = Number(process.env.PORT ?? 8080);
  serve(new GitService(dir), port).then(() => console.log(`git service on :${port}, repository ${dir}`));
}

