import { test } from "node:test";
import assert from "node:assert/strict";
import { aliasPath, aliasUrl, upstreamRequest } from "../src/gitalias.ts";

test("the alias takes git's smart-HTTP paths and nothing else", () => {
  assert.deepEqual(aliasPath("/git/mergery.git/info/refs"), { repo: "mergery", rest: "/info/refs" });
  assert.deepEqual(aliasPath("/git/mergery-t12-04ceef.git/git-receive-pack"), { repo: "mergery-t12-04ceef", rest: "/git-receive-pack" });
  assert.equal(aliasPath("/git/mergery.git/objects/pack/x.pack"), null);
  assert.equal(aliasPath("/git/loom/mergery.git/info/refs"), null);
  assert.equal(aliasPath("/git/../x.git/info/refs"), null);
  assert.equal(aliasUrl("https://mergery.dev", "mergery"), "https://mergery.dev/git/mergery.git");
});

test("a request goes upstream with git's headers and query, and no cookies", async () => {
  const req = new Request("https://mergery.dev/git/demo.git/git-upload-pack?x=1", {
    method: "POST", body: "0000",
    headers: { authorization: "Basic eDp0", "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2", cookie: "session=secret" },
  });
  const up = upstreamRequest(req, "https://acct.artifacts.cloudflare.net/git/loom/demo.git", "/git-upload-pack");
  assert.equal(up.url, "https://acct.artifacts.cloudflare.net/git/loom/demo.git/git-upload-pack?x=1");
  assert.equal(up.method, "POST");
  assert.equal(up.headers.get("authorization"), "Basic eDp0");
  assert.equal(up.headers.get("git-protocol"), "version=2");
  assert.equal(up.headers.get("cookie"), null);
  assert.equal(await up.text(), "0000");
});
