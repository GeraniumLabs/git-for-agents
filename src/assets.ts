// The app's scripts and styles, cached for a year.
//
// The app page (index.html at "/") is served fresh every time, and it names its script and stylesheet under
// /v/<version>/, where <version> is this deploy's id. Everything those load by a relative path (the page
// modules in /js/, the vendored highlight.js) lands under the same prefix, so one deploy's files are cached
// forever and the next deploy's page asks for new URLs. Without a version (local dev) nothing changes.

/** The prefix every versioned file is served under. */
export const VERSION_PREFIX = "/v/";
const YEAR = "public, max-age=31536000, immutable";

/** This deploy's version id, safe in a path; null when the Worker has no version metadata (local dev). */
export function assetVersion(meta: { id?: string } | undefined): string | null {
  const id = meta?.id?.replace(/[^A-Za-z0-9-]/g, "");
  return id ? id.slice(0, 36) : null;
}

/** The app page with its script and stylesheet under /v/<version>/. */
export function versionPage(html: string, version: string): string {
  return html.replace(/(<script\b[^>]*\bsrc=")\/(app\.js")/, `$1${VERSION_PREFIX}${version}/$2`).replace(/(<link\b[^>]*\bhref=")\/(style\.css")/, `$1${VERSION_PREFIX}${version}/$2`);
}

/** "/v/<version>/js/core.js" -> { version, path: "/js/core.js" }; null for anything else. */
export function versionedPath(path: string): { version: string; path: string } | null {
  const m = /^\/v\/([A-Za-z0-9-]{1,36})(\/.+)$/.exec(path);
  return m ? { version: m[1], path: m[2] } : null;
}

/**
 * Serve "/" (the app) or a /v/<version>/ file from the static assets.
 * A file under this deploy's version is cached for a year. One under another version (a page open across
 * a deploy) gets today's file uncached, so a cache never keeps the wrong file under an old version's URL.
 */
export async function serveVersioned(assets: Fetcher, req: Request, url: URL, version: string | null): Promise<Response | null> {
  if (url.pathname === "/") {
    if (!version) return null;
    // Fetch without the browser's validators: the page is rewritten, so the asset's ETag no longer fits it.
    const res = await assets.fetch(new Request(new URL("/", url), { method: "GET" }));
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;
    const headers = new Headers(res.headers);
    headers.delete("etag");
    headers.delete("content-length");
    headers.set("cache-control", "no-cache");
    return new Response(req.method === "HEAD" ? null : versionPage(await res.text(), version), { status: res.status, headers });
  }
  const v = versionedPath(url.pathname);
  if (!v) return null;
  const res = await assets.fetch(new Request(new URL(v.path, url), { method: req.method === "HEAD" ? "HEAD" : "GET" }));
  if (!res.ok) return res;
  const headers = new Headers(res.headers);
  headers.set("cache-control", version && v.version === version ? YEAR : "no-store");
  return new Response(res.body, { status: res.status, headers });
}
