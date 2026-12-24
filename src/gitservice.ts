// The git service: native git for a project in a container, instead of
// isomorphic-git inside the project's 128 MB Durable Object.
//
// GitService is the Durable Object that owns the container (one per project,
// like CheckRunner for checks); git-service/server.ts runs inside it.
// RemoteWorkspace is the client: the same methods as the in-Worker Workspace
// (../gitops.ts), each one a call into the container, so the coordinator can
// hold either behind the GitRepo type. Objects and packs stay in the
// container; only answers (oids, file lists, conflicts) cross over.
//
// Without the GIT binding (local development, tests) the client can talk to
// a server started by hand: GIT_SERVICE_URL=http://127.0.0.1:8791 with
// `node --import tsx git-service/server.ts` (PORT=8791).

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { FileChange, FlatTree, Identity, MergeResult } from "./gitcore";
import { DivergedError, type GitRepo, type Remote } from "./gitops";
import { tokenSecret } from "./store";

/** The port git-service/server.ts listens on inside the container. */
const PORT = 8080;
/** An idle container stays up this long for the next call; the repository it keeps warm goes with it. */
const WARM_MS = 10 * 60_000;
// workers-types doesn't list "basic" yet; ctx.container.start() takes it (1 GiB, 1/4 vCPU), as CheckRunner does.
const INSTANCE = "basic" as unknown as "standard-1";

export class GitService extends DurableObject<Env> {
  async fetch(req: Request): Promise<Response> {
    const c = this.ctx.container;
    if (!c) return Response.json({ error: "the GIT Durable Object has no container configured", code: "unavailable" }, { status: 503 });
    const body = await req.text();
    if (!c.running) {
      // Fetching from Artifacts and pushing to a mirror both need the network.
      c.start({ image: c.images.git, enableInternet: true, instance: INSTANCE, env: { PORT: String(PORT) } });
      await c.setInactivityTimeout(WARM_MS);
    }
    // The server takes a moment to listen after the container starts.
    for (let i = 0; ; i++) {
      try {
        return await c.getTcpPort(PORT).fetch("http://git/call", { method: "POST", headers: { "content-type": "application/json" }, body });
      } catch (e) {
        if (i >= 60 || !c.running) throw e;
        await new Promise((r) => setTimeout(r, Math.min(250 * (i + 1), 1000)));
      }
    }
  }
}

/** One call into the git service: an operation, the session it belongs to, its arguments. */
export type GitCaller = (op: string, sid: string | undefined, args: unknown) => Promise<any>;

export class GitServiceError extends Error {
  constructor(message: string, public code: string, public status: number) {
    super(message);
  }
}

/** A caller for this project's git service, or null when there isn't one. */
export function gitCaller(env: Env, project: string): GitCaller | null {
  const send = env.GIT
    ? (body: string) => env.GIT!.getByName(project).fetch("http://git/call", { method: "POST", body })
    : env.GIT_SERVICE_URL
      ? (body: string) => fetch(`${env.GIT_SERVICE_URL!.replace(/\/$/, "")}/call`, { method: "POST", headers: { "content-type": "application/json" }, body })
      : null;
  if (!send) return null;
  return httpCaller(send);
}

/** A caller over anything that takes the JSON body and answers with the server's response. */
export function httpCaller(send: (body: string) => Promise<Response>): GitCaller {
  return async (op, sid, args) => {
    const res = await send(JSON.stringify({ op, sid, args }));
    const text = await res.text();
    let out: any;
    try { out = JSON.parse(text); } catch { throw new GitServiceError(`git service answered ${res.status}: ${text.slice(0, 200)}`, "transport", res.status); }
    if (!res.ok || out.error) throw new GitServiceError(out.error ?? `git service answered ${res.status}`, out.code ?? "git", res.status);
    return out.result;
  };
}

/** A remote as the service takes it: the Authorization header ready, the way the Workspace authenticates. */
function wire(r: Remote, username = "x") {
  return { url: r.url, auth: `Basic ${btoa(`${username}:${tokenSecret(r.token)}`)}` };
}

const flat = (rows: [string, string, string][]): FlatTree => new Map(rows.map(([p, oid, mode]) => [p, { oid, mode }]));

/**
 * A Workspace whose objects live in the git service. Each method is one call;
 * the session holds this workspace's refs there. If the service restarted
 * and the session is gone, the workspace opens again and replays its fetches,
 * once, before giving up: objects it wrote itself (a merge commit not yet
 * pushed) are gone with it, and that call fails the way a cut-off merge does.
 */
export class RemoteWorkspace {
  private replay: { op: string; args: unknown }[] = [];
  private constructor(private call: GitCaller, private sid: string) {}

  static async open(call: GitCaller, origin: Remote, branch = "main"): Promise<RemoteWorkspace> {
    const args = { remote: wire(origin), branch };
    const r = await call("open", undefined, args);
    const w = new RemoteWorkspace(call, r.sid);
    w.replay.push({ op: "open", args });
    return w;
  }

  /** Where `branch` of an outside repository points, null when it doesn't exist yet. */
  static async remoteHead(call: GitCaller, url: string, token: string, branch = "main"): Promise<string | null> {
    return call("remoteHead", undefined, { remote: wire({ url, token }, "x-access-token"), branch });
  }

  private async go<T = any>(op: string, args: unknown = {}): Promise<T> {
    try {
      return await this.call(op, this.sid, args);
    } catch (e) {
      if (!(e instanceof GitServiceError) || e.code !== "session") throw e;
      const [open, ...rest] = this.replay;
      this.sid = (await this.call(open.op, undefined, open.args)).sid;
      for (const r of rest) await this.call(r.op, this.sid, r.args);
      return await this.call(op, this.sid, args);
    }
  }

  /** End the session now rather than when it idles out. */
  async close(): Promise<void> {
    await this.call("close", this.sid, {}).catch(() => {});
  }

  head(branch = "main"): Promise<string | null> { return this.go("head", { branch }); }

  async fetchFrom(name: string, remote: Remote, branch = "main", _depth?: number): Promise<string> {
    const args = { name, remote: wire(remote), branch };
    const head = await this.go<string>("fetchFrom", args);
    this.replay = this.replay.filter((r) => !(r.op === "fetchFrom" && (r.args as any).name === name)).concat({ op: "fetchFrom", args });
    return head;
  }

  fetchSource(url: string, branch?: string, token?: string): Promise<{ branch: string; head: string }> {
    return this.go("fetchSource", { remote: { url, auth: token ? `Basic ${btoa(`x-access-token:${token}`)}` : "" }, branch });
  }

  /** The service keeps whole histories, so there's nothing to deepen: `deep` is accepted and ignored. */
  isAncestor(ancestor: string, descendant: string, _deep: boolean | number = false): Promise<boolean> {
    if (ancestor === descendant) return Promise.resolve(true);
    return this.go("isAncestor", { ancestor, descendant });
  }

  mergeBase(a: string, b: string): Promise<string | null> { return this.go("mergeBase", { a, b }); }
  treeOf(commit: string): Promise<string> { return this.go("treeOf", { commit }); }
  async flatten(commit: string | null): Promise<FlatTree> { return commit ? flat(await this.go("flatten", { commit })) : new Map(); }
  async flattenTree(tree: string): Promise<FlatTree> { return flat(await this.go("flattenTree", { tree })); }
  readText(oid: string): Promise<string> { return this.go("readText", { oid }); }
  async readBytes(oid: string): Promise<Uint8Array> { return Uint8Array.from(atob(await this.go<string>("readBytes", { oid })), (c) => c.charCodeAt(0)); }
  writeText(text: string): Promise<string> { return this.go("writeText", { text }); }
  writeFlat(tree: FlatTree): Promise<string> { return this.go("writeFlat", { entries: [...tree].map(([p, e]) => [p, e.oid, e.mode]) }); }
  commit(tree: string, parents: string[], message: string, author: Identity): Promise<string> { return this.go("commit", { tree, parents, message, author }); }
  commitFiles(parent: string | null, files: Record<string, string | null>, message: string, author: Identity): Promise<string> { return this.go("commitFiles", { parent, files, message, author }); }
  async push(remote: Remote, commit: string, branch = "main"): Promise<void> { await this.go("push", { remote: wire(remote), commit, branch }); }
  async pushBranch(remote: Remote, commit: string, branch: string, _base: string): Promise<void> { await this.go("pushBranch", { remote: wire(remote), commit, branch }); }
  async deleteBranch(remote: Remote, branch: string): Promise<void> { await this.go("deleteBranch", { remote: wire(remote), branch }); }

  async pushOut(url: string, token: string, commit: string, branch = "main", force = false): Promise<{ before: string | null; pushed: boolean; forced: boolean }> {
    const r = await this.go("pushOut", { remote: wire({ url, token }, "x-access-token"), commit, branch, force });
    if (r.diverged) throw new DivergedError(r.diverged.branch, r.diverged.theirs);
    return r;
  }

  async addNotes(remote: Remote, notes: { oid: string; text: string }[], author: Identity, name = "loom"): Promise<void> {
    await this.go("addNotes", { remote: wire(remote), notes, author, name });
  }

  log(ref: string, depth = 50): Promise<{ oid: string; message: string; parents: string[]; author: { name: string; email: string; at: number } }[]> {
    return this.go("log", { ref, depth });
  }

  blobAt(commit: string, path: string): Promise<string | null> { return this.go("blobAt", { commit, path }); }
  blame(head: string, path: string, depth = 300): Promise<{ lines: string[]; complete: boolean } | null> { return this.go("blame", { head, path, depth }); }
  changes(from: string | null, to: string): Promise<FileChange[]> { return this.go("changes", { from, to }); }
  merge(ours: string, theirs: string, resolutions: Record<string, string | null> = {}): Promise<MergeResult> { return this.go("merge", { ours, theirs, resolutions }); }
  revert(commit: string, before: string | null, ours: string): Promise<MergeResult> { return this.go("revert", { commit, before, ours }); }
  async ensure(oid: string): Promise<void> { await this.go("ensure", { oid }); }
  parents(oid: string): Promise<string[]> { return this.go("parents", { oid }); }
}

// Both engines answer to the same calls: the coordinator holds either as a GitRepo.
const _sameSurface = (w: RemoteWorkspace): GitRepo => w;
void _sameSurface;
