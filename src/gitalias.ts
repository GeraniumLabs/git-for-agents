// The clone path people see: https://<mergery>/git/<repo>.git. Repositories live
// in Artifacts under the namespace "loom" (…/git/loom/<repo>.git), an old name
// that can't move without moving every repository, so Mergery serves the same
// git over HTTP at its own address and passes each request through unchanged.
// It grants nothing: the token git sends (from git login, or a checkout
// command) is what Artifacts checks.

/** `/git/<repo>.git/<smart-HTTP path>` → the repository and the path under it; null for anything else. */
export function aliasPath(path: string): { repo: string; rest: string } | null {
  const m = /^\/git\/([a-z0-9][a-z0-9-]{0,80})\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)$/.exec(path);
  return m ? { repo: m[1], rest: m[2] } : null;
}

/** Where a repository is cloned from at Mergery's own address. */
export function aliasUrl(origin: string, repo: string): string {
  return `${origin}/git/${repo}.git`;
}

// What git sends that Artifacts needs: who, what it's sending, and the protocol version.
const PASS = ["authorization", "content-type", "content-encoding", "accept", "git-protocol", "user-agent"];

/** The same request, aimed at the repository's Artifacts remote. */
export function upstreamRequest(req: Request, remote: string, rest: string): Request {
  const url = new URL(req.url);
  const headers = new Headers();
  for (const h of PASS) { const v = req.headers.get(h); if (v) headers.set(h, v); }
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : req.body;
  // duplex: a streamed body, as Node's fetch requires; the Workers runtime ignores it.
  return new Request(`${remote.replace(/\/+$/, "")}${rest}${url.search}`, { method: req.method, headers, body, redirect: "manual", ...(body ? { duplex: "half" } : {}) } as RequestInit);
}
