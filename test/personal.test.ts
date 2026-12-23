import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKEN_PREFIX, deviceOf, hashToken } from "../src/personal.ts";

test("deviceOf names the browser and system from a User-Agent", () => {
  assert.equal(deviceOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"), "Safari on macOS");
  assert.equal(deviceOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0"), "Edge on Windows");
  assert.equal(deviceOf("Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0"), "Firefox on Linux");
  assert.equal(deviceOf("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1"), "Safari on iOS");
  assert.equal(deviceOf(""), "A browser");
  assert.equal(deviceOf(null), "A browser");
});

test("a token's hash is stable, hex, and isn't the token", async () => {
  const t = `${TOKEN_PREFIX}abc`;
  const h = await hashToken(t);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, await hashToken(t));
  assert.ok(!h.includes("abc"));
});
