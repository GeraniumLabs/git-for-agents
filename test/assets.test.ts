import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assetVersion, serveVersioned, versionPage, versionedPath } from "../src/assets";

const page = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

/** A stand-in for the static assets binding: public/ files by path, with an ETag. */
const files: Record<string, [string, string]> = {
  "/": [page, "text/html; charset=utf-8"],
  "/app.js": ["import './js/core.js';", "text/javascript"],
  "/js/core.js": ["export const x = 1;", "text/javascript"],
};
const assets = {
  fetch: async (r: Request) => {
    const f = files[new URL(r.url).pathname];
    return f ? new Response(r.method === "HEAD" ? null : f[0], { headers: { "content-type": f[1], etag: '"abc"' } }) : new Response("nope", { status: 404 });
  },
} as unknown as Fetcher;
const get = (path: string, version: string | null, method = "GET") => {
  const url = new URL(`https://mergery.dev${path}`);
  return serveVersioned(assets, new Request(url, { method }), url, version);
};

test("assets: the app page names its script and stylesheet under the deploy's version", async () => {
  assert.equal(assetVersion({ id: "1b2c3d4e-0000-4000-8000-123456789abc" }), "1b2c3d4e-0000-4000-8000-123456789abc");
  assert.equal(assetVersion({ id: "../x?y" }), "xy");
  assert.equal(assetVersion(undefined), null);
  assert.equal(assetVersion({ id: "" }), null);

  const html = versionPage(page, "v1");
  assert.match(html, /<script src="\/v\/v1\/app\.js" type="module"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\/v\/v1\/style\.css">/);
  assert.match(html, /<script src="\/ga\.js"><\/script>/, "other scripts keep their path");

  const res = (await get("/", "v1"))!;
  assert.equal(res.headers.get("cache-control"), "no-cache");
  assert.equal(res.headers.get("etag"), null, "the rewritten page drops the file's ETag");
  assert.match(await res.text(), /\/v\/v1\/app\.js/);
  assert.equal(await get("/", null), null, "no version (local dev): the page is served as it is");
});

test("assets: /v/<version>/ files are cached for a year, other versions not at all", async () => {
  assert.deepEqual(versionedPath("/v/v1/js/core.js"), { version: "v1", path: "/js/core.js" });
  assert.equal(versionedPath("/v/"), null);
  assert.equal(versionedPath("/v/v1"), null);
  assert.equal(versionedPath("/js/core.js"), null);

  const now = (await get("/v/v1/js/core.js", "v1"))!;
  assert.equal(now.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(await now.text(), "export const x = 1;");
  // A page opened before a deploy asks for its old version: today's file, never cached under that URL.
  const old = (await get("/v/v0/app.js", "v1"))!;
  assert.equal(old.headers.get("cache-control"), "no-store");
  assert.equal((await get("/v/v1/nothing.js", "v1"))!.status, 404);
  assert.equal(await get("/style.css", "v1"), null, "plain paths are left to the assets");
});
