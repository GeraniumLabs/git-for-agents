// Git operations that run inside the Worker, on an in-memory filesystem.
// Mergery does its own three-way merge (tree walk + diff3 per file) so that
// conflicts come back as structured data an agent can act on, instead of
// conflict markers in a working tree.

import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { diff3Merge, diffIndices } from "node-diff3";
import { MemoryFS } from "./memfs";
import { tokenSecret } from "./store";

const DIR = "/repo";
const enc = new TextEncoder();
const dec = new TextDecoder();

export interface Remote {
  url: string;
  token: string;
}

export interface Identity {
  name: string;
  email: string;
}

/** An outside copy's branch has commits Mergery's main doesn't: pushing would throw them away. */
export class DivergedError extends Error {
  constructor(public branch: string, public theirs: string) {
    super(`${branch} there has commits that aren't on Mergery's main (it's at ${theirs.slice(0, 7)}); someone pushed to the copy`);
  }
}

type Entry = { oid: string; mode: string };
type FlatTree = Map<string, Entry>;

export interface ConflictHunk {
  /** 1-based line in the merge base where the hunk starts. */
  baseLine: number;
  base: string[];
  ours: string[];
  theirs: string[];
}

export interface FileConflict {
  path: string;
  kind: "content" | "modify-delete" | "add-add" | "binary";
  hunks: ConflictHunk[];
  base: string | null;
  ours: string | null;
  theirs: string | null;
}

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted";
}

/**
 * How many generations of history a workspace fetches. An imported
 * repository can bring thousands of commits, and fetching and walking all of
 * them made every commit and merge take seconds. Merges need history only back
 * to the merge base; when that is further back, the workspace deepens.
 */
export const HISTORY = 200;

/**
 * How many generations a workspace fetch into a main checkout takes. Main is
 * already here with its history, so a workspace only needs its own few commits
 * on top; a full HISTORY fetch sent the whole repository again for each one
 * (about 40 MB on Mergery itself), and a batch of them ran a merge out of
 * memory. At 20 it was still 16 MB a fetch (Artifacts sends the snapshot
 * again rather than what main lacks); 5 covers an agent's own few commits.
 * When the merge base is further back, the workspace deepens.
 */
export const WS_DEPTH = 5;

/**
 * How many generations the merge queue's checkout of main takes. A cold
 * checkout of Mergery's own main at HISTORY was a 56 MB pack from Artifacts,
 * and isomorphic-git peaked near 190 MB indexing it: past the 128 MB a
 * Durable Object gets, so the first try of every merge reset the object (Dec
 * 21-22: exceededMemory at each merge.started). A merge needs history only
 * back to the merge base, and deepen() fetches more, a step at a time, when
 * the base is further back.
 */
export const MERGE_HISTORY = 10;

/** The depths deepen() steps through before it fetches everything: each step costs a little more than the last. */
const DEEPEN_STEPS = [50, HISTORY];
const FULL = 2_000_000_000;

function auth(token: string) {
  return () => ({ username: "x", password: tokenSecret(token) });
}

export class Workspace {
  fs = new MemoryFS();
  /**
   * isomorphic-git's object cache, shared by every call on this workspace.
   * Without it each read (every readTree, readBlob, readCommit) parses every
   * pack index again and checksums the whole pack: on a 35 MB main that is a
   * SHA-1 of 35 MB per object read, and analyzing one change does hundreds of
   * reads, which ran submit_change out of memory and CPU. Packs never change
   * under a name, so the cache can't go stale.
   */
  readonly cache: object = {};
  /** What was fetched, shallow, so the workspace can deepen it when a merge base is further back. */
  private fetched: { remote: string; ref: string; token: string }[] = [];
  /** How deep the shallow fetches go now; deepen() raises it. */
  private depth = HISTORY;
  private constructor() {}

  /**
   * Clone the default branch of `origin` without a checkout. With `seed`, an
   * earlier workspace of the same repository, start from the objects it
   * already has and fetch only what's new: on a big repository that's the
   * difference between moving megabytes and moving a few objects.
   */
  static async open(origin: Remote, branch = "main", seed?: Workspace | null, depth = HISTORY): Promise<Workspace> {
    const w = new Workspace();
    w.depth = Math.max(depth, seed?.depth ?? 0);
    await w.fs.mkdir(DIR);
    await git.init({ fs: w.fs, dir: DIR, defaultBranch: branch });
    await git.addRemote({ fs: w.fs, dir: DIR, remote: "origin", url: origin.url });
    const known = seed ? await seed.head(branch) : null;
    if (seed && known) {
      w.fs.adopt(seed.fs, `${DIR}/.git/objects`);
      const shallow = await seed.fs.readFile(`${DIR}/.git/shallow`, "utf8").catch(() => null);
      if (shallow) await w.fs.writeFile(`${DIR}/.git/shallow`, shallow);
      // What we already have, so the fetch asks only for what's newer.
      await git.writeRef({ fs: w.fs, dir: DIR, ref: `refs/remotes/origin/${branch}`, value: known, force: true });
      await git.writeRef({ fs: w.fs, dir: DIR, ref: `refs/heads/${branch}`, value: known, force: true });
    }
    try {
      await git.fetch({ fs: w.fs, cache: w.cache, http, dir: DIR, remote: "origin", ref: branch, singleBranch: true, tags: false, depth, onAuth: auth(origin.token) });
      w.fetched.push({ remote: "origin", ref: branch, token: origin.token });
      const head = await git.resolveRef({ fs: w.fs, dir: DIR, ref: `refs/remotes/origin/${branch}` });
      await git.writeRef({ fs: w.fs, dir: DIR, ref: `refs/heads/${branch}`, value: head, force: true });
    } catch (e: any) {
      // An empty repository has no branch to fetch yet.
      if (!/Could not find|NotFoundError|empty/i.test(String(e?.message ?? e))) throw e;
    }
    return w;
  }

  /** How many pack and loose object files this workspace holds: a cache past a few hundred starts fresh. */
  objectFiles(): number {
    return this.fs.count(`${DIR}/.git/objects`);
  }

  async head(branch = "main"): Promise<string | null> {
    try {
      return await git.resolveRef({ fs: this.fs, dir: DIR, ref: `refs/heads/${branch}` });
    } catch {
      return null;
    }
  }

  /** How many bytes of git objects this workspace holds. */
  objectBytes(): number {
    return this.fs.bytes(`${DIR}/.git/objects`);
  }

  /** Fetch `branch` from another remote; returns the fetched commit. */
  async fetchFrom(name: string, remote: Remote, branch = "main", depth = HISTORY): Promise<string> {
    await git.addRemote({ fs: this.fs, dir: DIR, remote: name, url: remote.url, force: true });
    await git.fetch({ fs: this.fs, cache: this.cache, http, dir: DIR, remote: name, ref: branch, singleBranch: true, tags: false, depth, onAuth: auth(remote.token) });
    this.fetched = this.fetched.filter((f) => f.remote !== name).concat({ remote: name, ref: branch, token: remote.token });
    return git.resolveRef({ fs: this.fs, dir: DIR, ref: `refs/remotes/${name}/${branch}` });
  }

  /**
   * Fetch more history of everything fetched so far: the next step of
   * DEEPEN_STEPS, or all of it with `full` (or once the steps are used up).
   * Returns false when there was nothing more to get. A step at a time keeps
   * a merge whose base is a few dozen commits back from pulling the whole
   * repository into memory.
   */
  private async deepen(full = false): Promise<boolean> {
    const shallow = await this.fs.readFile(`${DIR}/.git/shallow`, "utf8").catch(() => "");
    if (!String(shallow).trim() || this.depth >= FULL) return false;
    const depth = full ? FULL : (DEEPEN_STEPS.find((d) => d > this.depth) ?? FULL);
    for (const f of this.fetched) {
      await git.fetch({ fs: this.fs, cache: this.cache, http, dir: DIR, remote: f.remote, ref: f.ref, singleBranch: true, tags: false, depth, onAuth: auth(f.token) });
    }
    this.depth = depth;
    return true;
  }

  /**
   * Fetch one branch of an outside repository, with its history, for an
   * import. Without `branch` it takes the remote's default branch. `token`
   * is only for private repositories and is used for this fetch alone.
   */
  async fetchSource(url: string, branch?: string, token?: string): Promise<{ branch: string; head: string }> {
    const onAuth = token ? () => ({ username: "x-access-token", password: token }) : undefined;
    if (!branch) {
      const refs = await git.listServerRefs({ http, url, onAuth, prefix: "HEAD", symrefs: true });
      branch = (refs.find((r) => r.ref === "HEAD")?.target ?? "").replace(/^refs\/heads\//, "") || "main";
    }
    await git.addRemote({ fs: this.fs, dir: DIR, remote: "source", url, force: true });
    await git.fetch({ fs: this.fs, cache: this.cache, http, dir: DIR, remote: "source", ref: branch, remoteRef: branch, singleBranch: true, tags: false, onAuth });
    return { branch, head: await git.resolveRef({ fs: this.fs, dir: DIR, ref: `refs/remotes/source/${branch}` }) };
  }

  /**
   * Whether `ancestor` is in `descendant`'s history. With `deep`, a miss
   * fetches more history, a step at a time, and asks again: all of it for
   * `true`, or until the fetches are `deep` generations deep for a number.
   * A miss costs the most when the answer is no, so give a limit where the
   * ancestor, if it is there at all, is recent.
   */
  async isAncestor(ancestor: string, descendant: string, deep: boolean | number = false): Promise<boolean> {
    if (ancestor === descendant) return true;
    const check = () => git.isDescendent({ fs: this.fs, cache: this.cache, dir: DIR, oid: descendant, ancestor, depth: -1 });
    if (!deep) return check();
    const limit = deep === true ? FULL : deep;
    for (;;) {
      if (await check().catch(() => false)) return true;
      if (this.depth >= limit || !(await this.deepen())) return false;
    }
  }

  async mergeBase(a: string, b: string): Promise<string | null> {
    const bases = await git.findMergeBase({ fs: this.fs, cache: this.cache, dir: DIR, oids: [a, b] });
    if (bases[0]) return bases[0];
    // The base may be older than what was fetched: fetch more, a step at a time.
    while (await this.deepen()) {
      const found = (await git.findMergeBase({ fs: this.fs, cache: this.cache, dir: DIR, oids: [a, b] }))[0];
      if (found) return found;
    }
    return null;
  }

  /** The tree a commit points at: equal trees are the same files, whatever the history. */
  async treeOf(commit: string): Promise<string> {
    return (await git.readCommit({ fs: this.fs, cache: this.cache, dir: DIR, oid: commit })).commit.tree;
  }

  async flatten(commit: string | null): Promise<FlatTree> {
    if (!commit) return new Map();
    // An older commit than a shallow checkout fetched (a landed change's files, say): deepen until it's here.
    await this.ensure(commit);
    const { commit: c } = await git.readCommit({ fs: this.fs, cache: this.cache, dir: DIR, oid: commit });
    return this.flattenTree(c.tree);
  }

  /** Trees never change for an oid, and history walks read the same ones again and again. */
  private trees = new Map<string, { path: string; oid: string; type: string; mode: string }[]>();

  async flattenTree(tree: string): Promise<FlatTree> {
    const out: FlatTree = new Map();
    const walk = async (treeOid: string, prefix: string) => {
      let tree = this.trees.get(treeOid);
      if (!tree) this.trees.set(treeOid, (tree = (await git.readTree({ fs: this.fs, cache: this.cache, dir: DIR, oid: treeOid })).tree));
      for (const e of tree) {
        const p = prefix + e.path;
        if (e.type === "tree") await walk(e.oid, p + "/");
        else out.set(p, { oid: e.oid, mode: e.mode });
      }
    };
    await walk(tree, "");
    return out;
  }

  async readText(oid: string): Promise<string> {
    const { blob } = await git.readBlob({ fs: this.fs, cache: this.cache, dir: DIR, oid });
    return dec.decode(blob);
  }

  async readBytes(oid: string): Promise<Uint8Array> {
    return (await git.readBlob({ fs: this.fs, cache: this.cache, dir: DIR, oid })).blob;
  }

  async writeText(text: string): Promise<string> {
    return git.writeBlob({ fs: this.fs, dir: DIR, blob: enc.encode(text) });
  }

  /** Build nested git trees from a flat path map; returns the root tree oid. */
  async writeFlat(flat: FlatTree): Promise<string> {
    type Dir = { files: Map<string, Entry>; dirs: Map<string, Dir> };
    const root: Dir = { files: new Map(), dirs: new Map() };
    for (const [path, entry] of flat) {
      const parts = path.split("/");
      let d = root;
      for (const part of parts.slice(0, -1)) {
        if (!d.dirs.has(part)) d.dirs.set(part, { files: new Map(), dirs: new Map() });
        d = d.dirs.get(part)!;
      }
      d.files.set(parts[parts.length - 1], entry);
    }
    const write = async (d: Dir): Promise<string> => {
      const tree: { mode: string; path: string; oid: string; type: "blob" | "tree" | "commit" }[] = [];
      for (const [name, sub] of d.dirs) tree.push({ mode: "040000", path: name, oid: await write(sub), type: "tree" });
      for (const [name, e] of d.files) tree.push({ mode: e.mode, path: name, oid: e.oid, type: e.mode === "160000" ? "commit" : "blob" });
      return git.writeTree({ fs: this.fs, dir: DIR, tree });
    };
    return write(root);
  }

  async commit(tree: string, parents: string[], message: string, author: Identity): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const who = { name: author.name, email: author.email, timestamp: now, timezoneOffset: 0 };
    return git.writeCommit({ fs: this.fs, dir: DIR, commit: { tree, parent: parents, author: who, committer: who, message } });
  }

  /** Push `commit` to `branch` on a remote. Rejected unless it fast-forwards. */
  async push(remote: Remote, commit: string, branch = "main"): Promise<void> {
    await git.writeRef({ fs: this.fs, dir: DIR, ref: `refs/heads/loom-push`, value: commit, force: true });
    const res = await git.push({
      fs: this.fs,
      cache: this.cache,
      http,
      dir: DIR,
      url: remote.url,
      ref: "loom-push",
      remoteRef: branch,
      onAuth: auth(remote.token),
    });
    if (!res.ok) throw new Error(`push rejected: ${JSON.stringify(res.refs)}`);
  }

  /**
   * Put `commit` on a new branch of `remote`, for something outside the
   * Worker to fetch (a check run). The branch starts at `base`, which the
   * remote already has, so the push sends only what `commit` adds; a new
   * branch pushed straight to `commit` sent every object in its tree.
   */
  async pushBranch(remote: Remote, commit: string, branch: string, base: string): Promise<void> {
    if (base !== commit) await this.push(remote, base, branch);
    await this.push(remote, commit, branch);
  }

  /** Delete `branch` on a remote. */
  async deleteBranch(remote: Remote, branch: string): Promise<void> {
    const res = await git.push({ fs: this.fs, cache: this.cache, http, dir: DIR, url: remote.url, remoteRef: branch, delete: true, onAuth: auth(remote.token) });
    if (!res.ok) throw new Error(`delete rejected: ${JSON.stringify(res.refs)}`);
  }

  /**
   * Where `branch` of an outside repository points (null when it doesn't
   * exist yet), asked the way a push asks: so it also proves the token may
   * push there, without sending anything.
   */
  static async remoteHead(url: string, token: string, branch = "main"): Promise<string | null> {
    const onAuth = () => ({ username: "x-access-token", password: tokenSecret(token) });
    const full = `refs/heads/${branch}`;
    const refs = await git.listServerRefs({ http, url, onAuth, forPush: true, protocolVersion: 1, prefix: full });
    return refs.find((r) => r.ref === full)?.oid ?? null;
  }

  /**
   * Push `commit` to `branch` of an outside repository (GitHub, say): a
   * one-off export, or a mirror keeping up with main. When the branch there
   * is new, or Mergery doesn't have what it points at, the whole history goes.
   * Refuses with a DivergedError, unless `force`, when the branch there has
   * commits that aren't in `commit`'s history: someone pushed to the copy.
   */
  async pushOut(url: string, token: string, commit: string, branch = "main", force = false): Promise<{ before: string | null; pushed: boolean; forced: boolean }> {
    const onAuth = () => ({ username: "x-access-token", password: tokenSecret(token) });
    const before = await Workspace.remoteHead(url, token, branch);
    if (before === commit) return { before, pushed: false, forced: false };
    let forced = false;
    if (before && !(await this.isAncestor(before, commit, true).catch(() => false))) {
      if (!force) throw new DivergedError(branch, before);
      forced = true;
    }
    // The remote has none of this history: walking to a shallow edge would leave it short.
    if (!before || forced) await this.deepen(true);
    // Its own remote name, so push never mistakes what origin (Mergery's own repository) has for what the copy has.
    await git.addRemote({ fs: this.fs, dir: DIR, remote: "mirror", url, force: true });
    await git.writeRef({ fs: this.fs, dir: DIR, ref: "refs/heads/loom-mirror", value: commit, force: true });
    const go = async () => {
      const res = await git.push({ fs: this.fs, cache: this.cache, http, dir: DIR, remote: "mirror", url, ref: "loom-mirror", remoteRef: branch, force: forced, onAuth });
      if (!res.ok) throw new Error(`push rejected: ${[res.error, ...Object.values(res.refs ?? {}).map((r: any) => r.error)].filter(Boolean).join("; ") || "no reason given"}`);
    };
    try {
      await go();
    } catch (e: any) {
      // A merge in the new commits can reach past the shallow edge, and the copy turns a short pack away:
      // fetch everything once and send again.
      if (/401|403|auth|not-fast-forward|protected|GH006|declined/i.test(String(e?.message ?? e)) || !(await this.deepen(true))) throw e;
      await go();
    }
    return { before, pushed: true, forced };
  }

  /**
   * Attach notes to commits under `refs/notes/<name>` and push that ref, so a
   * plain clone can read them: \`git fetch origin refs/notes/loom:refs/notes/loom
   * && git log --notes=loom\`. Fetches the remote's notes first and adds to them.
   */
  async addNotes(remote: Remote, notes: { oid: string; text: string }[], author: Identity, name = "loom"): Promise<void> {
    const ref = `refs/notes/${name}`;
    try {
      await git.addRemote({ fs: this.fs, dir: DIR, remote: "loom-notes", url: remote.url, force: true });
      const r = await git.fetch({ fs: this.fs, cache: this.cache, http, dir: DIR, remote: "loom-notes", ref, singleBranch: true, tags: false, onAuth: auth(remote.token) });
      if (r.fetchHead) await git.writeRef({ fs: this.fs, dir: DIR, ref, value: r.fetchHead, force: true });
    } catch (e: any) {
      // No notes on the remote yet.
      if (!/Could not find|NotFoundError|empty|404/i.test(String(e?.message ?? e))) throw e;
    }
    for (const n of notes) {
      await git.addNote({ fs: this.fs, cache: this.cache, dir: DIR, ref, oid: n.oid, note: n.text, force: true, author: { name: author.name, email: author.email } });
    }
    const res = await git.push({ fs: this.fs, cache: this.cache, http, dir: DIR, url: remote.url, ref, remoteRef: ref, onAuth: auth(remote.token) });
    if (!res.ok) throw new Error(`notes push rejected: ${JSON.stringify(res.refs)}`);
  }

  /** Commits reachable from `ref`, newest first. */
  async log(ref: string, depth = 50) {
    const entries = await git.log({ fs: this.fs, cache: this.cache, dir: DIR, ref, depth });
    return entries.map((e) => ({
      oid: e.oid,
      message: e.commit.message,
      parents: e.commit.parent,
      author: { name: e.commit.author.name, email: e.commit.author.email, at: e.commit.author.timestamp * 1000 },
    }));
  }

  /** The blob a path names in a commit's tree, or null when it isn't there. Reads only the trees along the path. */
  async blobAt(commit: string, path: string): Promise<string | null> {
    let tree = (await git.readCommit({ fs: this.fs, cache: this.cache, dir: DIR, oid: commit })).commit.tree;
    const parts = path.split("/");
    for (let i = 0; i < parts.length; i++) {
      let entries = this.trees.get(tree);
      if (!entries) this.trees.set(tree, (entries = (await git.readTree({ fs: this.fs, cache: this.cache, dir: DIR, oid: tree })).tree));
      const e = entries.find((x) => x.path === parts[i]);
      if (!e) return null;
      if (i === parts.length - 1) return e.type === "blob" ? e.oid : null;
      if (e.type !== "tree") return null;
      tree = e.oid;
    }
    return null;
  }

  /**
   * Which commit last changed each line of a file, walking first parents from `head` (on main, each landing is one
   * commit there). Lines older than `depth` commits, or than the history this copy has, belong to the oldest version
   * seen, and `complete` says so. Returns the commit of each line, top to bottom.
   */
  async blame(head: string, path: string, depth = 300): Promise<{ lines: string[]; complete: boolean } | null> {
    const versions: { commit: string; blob: string }[] = [];
    let at: string | null = head, blob = await this.blobAt(head, path);
    if (!blob) return null;
    let complete = false;
    for (let n = 0; at && n < depth; n++) {
      let parent: string | null;
      try { parent = (await git.readCommit({ fs: this.fs, cache: this.cache, dir: DIR, oid: at })).commit.parent[0] ?? null; } catch { break; }
      let before: string | null = null;
      let known = true;
      if (parent) { try { before = await this.blobAt(parent, path); } catch { known = false; } }
      if (!known) { versions.push({ commit: at, blob }); break; }
      if (before !== blob) versions.push({ commit: at, blob });
      if (!before) { complete = true; break; }
      at = parent; blob = before;
    }
    if (!versions.length || versions.at(-1)!.blob !== blob) versions.push({ commit: at ?? head, blob });
    // Oldest first: every line starts as the oldest version's, then each newer version keeps the lines it didn't change.
    versions.reverse();
    const split = (s: string) => s.replace(/\n$/, "").split("\n");
    let text = split(await this.readText(versions[0].blob));
    let owners = text.map(() => versions[0].commit);
    for (const v of versions.slice(1)) {
      const next = split(await this.readText(v.blob));
      const out: string[] = [];
      let i = 0;
      for (const c of diffIndices(text, next)) {
        for (; i < c.buffer1[0]; i++) out.push(owners[i]);
        for (let k = 0; k < c.buffer2[1]; k++) out.push(v.commit);
        i = c.buffer1[0] + c.buffer1[1];
      }
      for (; i < text.length; i++) out.push(owners[i]);
      text = next; owners = out;
    }
    return { lines: owners, complete };
  }

  async changes(from: string | null, to: string): Promise<FileChange[]> {
    return diffFlat(await this.flatten(from), await this.flatten(to));
  }

  /**
   * Three-way merge of two commits. Returns the merged tree, or the list of
   * conflicts when the two sides touched the same lines.
   */
  async merge(ours: string, theirs: string, resolutions: Record<string, string | null> = {}) {
    return this.threeWay(await this.mergeBase(ours, theirs), ours, theirs, resolutions);
  }

  /**
   * Undo `commit` on top of `ours`: a three-way merge whose base is the
   * commit and whose other side is `before`, what main was without it.
   */
  async revert(commit: string, before: string | null, ours: string) {
    await this.ensure(commit);
    if (before) await this.ensure(before);
    return this.threeWay(commit, ours, before);
  }

  /** Make sure a commit older than what was fetched is here, deepening if it isn't. */
  async ensure(oid: string): Promise<void> {
    for (;;) {
      try { await git.readCommit({ fs: this.fs, cache: this.cache, dir: DIR, oid }); return; } catch (e) { if (!(await this.deepen())) throw e; }
    }
  }

  async parents(oid: string): Promise<string[]> {
    await this.ensure(oid);
    return (await git.readCommit({ fs: this.fs, cache: this.cache, dir: DIR, oid })).commit.parent;
  }

  private async threeWay(base: string | null, ours: string, theirs: string | null, resolutions: Record<string, string | null> = {}) {
    const [B, O, T] = await Promise.all([this.flatten(base), this.flatten(ours), this.flatten(theirs)]);
    const merged: FlatTree = new Map();
    const conflicts: FileConflict[] = [];
    const paths = new Set([...B.keys(), ...O.keys(), ...T.keys()]);

    for (const path of paths) {
      const b = B.get(path), o = O.get(path), t = T.get(path);
      const same = (x?: Entry, y?: Entry) => x?.oid === y?.oid && x?.mode === y?.mode;
      if (path in resolutions) {
        const text = resolutions[path];
        if (text !== null) merged.set(path, { oid: await this.writeText(text), mode: (o ?? t ?? b)!.mode });
        continue;
      }
      if (same(o, t)) { if (o) merged.set(path, o); continue; }
      if (same(b, o)) { if (t) merged.set(path, t); continue; }
      if (same(b, t)) { if (o) merged.set(path, o); continue; }

      // Both sides changed this path, differently.
      const text = async (e?: Entry) => (e ? await this.readText(e.oid) : null);
      const [bt, ot, tt] = await Promise.all([text(b), text(o), text(t)]);
      if (!o || !t) {
        conflicts.push({ path, kind: "modify-delete", hunks: [], base: bt, ours: ot, theirs: tt });
        continue;
      }
      if ([bt, ot, tt].some((s) => s !== null && s.includes("\u0000"))) {
        conflicts.push({ path, kind: "binary", hunks: [], base: null, ours: null, theirs: null });
        continue;
      }
      const result = mergeText(bt ?? "", ot!, tt!);
      if (result.hunks.length) {
        conflicts.push({ path, kind: b ? "content" : "add-add", hunks: result.hunks, base: bt, ours: ot, theirs: tt });
      } else {
        merged.set(path, { oid: await this.writeText(result.text), mode: o.mode });
      }
    }
    if (conflicts.length) return { base, conflicts, tree: null };
    return { base, conflicts, tree: await this.writeFlat(merged) };
  }

  /** Apply file writes (null deletes) on top of `parent` and commit. */
  async commitFiles(parent: string | null, files: Record<string, string | null>, message: string, author: Identity) {
    const flat = await this.flatten(parent);
    for (const [path, content] of Object.entries(files)) {
      const p = path.replace(/^\/+/, "");
      if (content === null) flat.delete(p);
      else if (typeof content !== "string") throw new Error(`${p}: file contents must be a string, got ${typeof content}`);
      else flat.set(p, { oid: await this.writeText(content), mode: flat.get(p)?.mode ?? "100644" });
    }
    const tree = await this.writeFlat(flat);
    return this.commit(tree, parent ? [parent] : [], message, author);
  }
}

export function diffFlat(a: FlatTree, b: FlatTree): FileChange[] {
  const out: FileChange[] = [];
  for (const [p, e] of b) {
    const prev = a.get(p);
    if (!prev) out.push({ path: p, status: "added" });
    else if (prev.oid !== e.oid || prev.mode !== e.mode) out.push({ path: p, status: "modified" });
  }
  for (const p of a.keys()) if (!b.has(p)) out.push({ path: p, status: "deleted" });
  return out.sort((x, y) => x.path.localeCompare(y.path));
}

/** Line-based diff3. Returns merged text, or the conflicting hunks. */
export function mergeText(base: string, ours: string, theirs: string): { text: string; hunks: ConflictHunk[] } {
  const split = (s: string) => (s === "" ? [] : s.split(/(?<=\n)/));
  const regions = diff3Merge(split(ours), split(base), split(theirs), { excludeFalseConflicts: true });
  const hunks: ConflictHunk[] = [];
  let text = "";
  for (const r of regions) {
    if (r.ok) text += r.ok.join("");
    else if (r.conflict) {
      hunks.push({ baseLine: r.conflict.oIndex + 1, base: r.conflict.o, ours: r.conflict.a, theirs: r.conflict.b });
    }
  }
  return { text, hunks };
}

/** A unified diff for one file, with three lines of context. */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const split = (s: string | null) => (s ? s.replace(/\n$/, "").split("\n") : []);
  const a = split(before), b = split(after);
  const header = `--- ${before === null ? "/dev/null" : "a/" + path}\n+++ ${after === null ? "/dev/null" : "b/" + path}\n`;
  const chunks = diffIndices(a, b);
  if (!chunks.length) return "";
  const CTX = 3;
  let out = header;
  let i = 0;
  while (i < chunks.length) {
    // Group chunks whose context windows touch.
    let j = i;
    while (j + 1 < chunks.length && chunks[j + 1].buffer1[0] - (chunks[j].buffer1[0] + chunks[j].buffer1[1]) <= CTX * 2) j++;
    const aStart = Math.max(0, chunks[i].buffer1[0] - CTX);
    const aEnd = Math.min(a.length, chunks[j].buffer1[0] + chunks[j].buffer1[1] + CTX);
    const bStart = Math.max(0, chunks[i].buffer2[0] - CTX);
    let lines: string[] = [];
    let ai = aStart;
    let bLen = 0;
    for (let k = i; k <= j; k++) {
      const c = chunks[k];
      for (; ai < c.buffer1[0]; ai++, bLen++) lines.push(" " + a[ai]);
      for (const l of c.buffer1Content) lines.push("-" + l);
      for (const l of c.buffer2Content) lines.push("+" + l);
      bLen += c.buffer2[1];
      ai = c.buffer1[0] + c.buffer1[1];
    }
    for (; ai < aEnd; ai++, bLen++) lines.push(" " + a[ai]);
    const aLen = aEnd - aStart;
    out += `@@ -${aLen ? aStart + 1 : aStart},${aLen} +${bLen ? bStart + 1 : bStart},${bLen} @@\n` + lines.join("\n") + "\n";
    i = j + 1;
  }
  return out;
}

// ── release tags: annotated tags sent to a remote on their own ──

/** An annotated tag as Mergery keeps it. The same fields always make the same tag object, so every copy gets one oid. */
export interface TagObject {
  name: string;
  commit: string;
  notes: string;
  tagger: Identity & { at: number };
}

/** A change to one tag on a remote: `old` is what it points at there now (null: missing), `tag` what it should be (null: delete it). */
export interface TagUpdate {
  name: string;
  old: string | null;
  tag: TagObject | null;
}

const ZERO = "0".repeat(40);

/** Write tag objects into a scratch repository: nothing is fetched, so this costs a few hundred bytes a tag. */
async function writeTags(tags: TagObject[]): Promise<{ fs: MemoryFS; oids: string[] }> {
  const fs = new MemoryFS();
  await fs.mkdir(DIR);
  await git.init({ fs, dir: DIR });
  const oids: string[] = [];
  for (const t of tags) {
    const message = `${(t.notes.trim() || t.name).replace(/\r\n/g, "\n")}\n`;
    const tagger = { name: t.tagger.name, email: t.tagger.email, timestamp: Math.floor(t.tagger.at / 1000), timezoneOffset: 0 };
    oids.push(await git.writeTag({ fs, dir: DIR, tag: { object: t.commit, type: "commit", tag: t.name, tagger, message } }));
  }
  return { fs, oids };
}

/** The oid a tag object gets. */
export async function tagOid(tag: TagObject): Promise<string> {
  return (await writeTags([tag])).oids[0];
}

/** The tags on a remote, name to oid, asked the way a push asks: so it also proves the token may push there. */
export async function remoteTags(url: string, username: string, token: string): Promise<Map<string, string>> {
  const onAuth = () => ({ username, password: tokenSecret(token) });
  const refs = await git.listServerRefs({ http, url, onAuth, forPush: true, protocolVersion: 1, prefix: "refs/tags/" });
  return new Map(refs.filter((r) => !r.ref.endsWith("^{}")).map((r) => [r.ref.slice("refs/tags/".length), r.oid]));
}

const pkt = (line: string) => {
  const body = enc.encode(line);
  return enc.encode((body.length + 4).toString(16).padStart(4, "0") + line);
};

/**
 * Create, move or delete tags on a remote in one push that carries only the tag objects. A push through git.push walks
 * from the tagged commit back to the shallow edge and sends every commit and tree it meets, because the remote's
 * branch is ahead of the commit rather than behind it; the remote already has the commit, so the tag is all it needs.
 * A tag whose commit the remote lacks is turned away for that tag alone. Returns each tag's error, or null for done.
 */
export async function pushTags(url: string, username: string, token: string, updates: TagUpdate[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (!updates.length) return out;
  const sent = updates.filter((u) => u.tag);
  const { fs, oids } = await writeTags(sent.map((u) => u.tag!));
  const want = new Map(sent.map((u, i) => [u.name, oids[i]]));
  const lines = updates.map((u, i) => pkt(`${u.old ?? ZERO} ${want.get(u.name) ?? ZERO} refs/tags/${u.name}${i === 0 ? "\0report-status delete-refs agent=mergery" : ""}\n`));
  const parts: Uint8Array[] = [...lines, enc.encode("0000")];
  if (oids.length) parts.push((await git.packObjects({ fs, dir: DIR, oids })).packfile!);
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (body.set(p, at), at + p.length), 0);
  const res = await fetch(`${url.replace(/\/$/, "")}/git-receive-pack`, {
    method: "POST",
    headers: { "content-type": "application/x-git-receive-pack-request", accept: "application/x-git-receive-pack-result", authorization: `Basic ${btoa(`${username}:${tokenSecret(token)}`)}` },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP Error: ${res.status} ${res.statusText} ${text.slice(0, 200)}`.trim());
  // report-status: "unpack ok", then "ok <ref>" or "ng <ref> <reason>" for each, in pkt-lines.
  const unpack = /unpack ([^\n]*)/.exec(text)?.[1]?.trim();
  for (const u of updates) {
    const ref = `refs/tags/${u.name}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const ng = new RegExp(`ng ${ref} ([^\\n]*)`).exec(text);
    if (ng) out.set(u.name, ng[1].trim() || "turned away");
    else if (new RegExp(`ok ${ref}(?![A-Za-z0-9._-])`).test(text)) out.set(u.name, null);
    else out.set(u.name, unpack && unpack !== "ok" ? `the push was turned away: ${unpack}` : "no answer for this tag");
  }
  return out;
}
