import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { maskSecrets } from "../src/mask";

// src/checks.ts extends DurableObject from cloudflare:workers, which isn't available under Node.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject {}", shortCircuit: true };
    return next(specifier, context);
  },
});

const { isOomKill } = await import("../src/checks");

test("check output never shows a secret: plain, base64 or URL-encoded, longest first", () => {
  const out = maskSecrets("tok=abc/def+1 b64=" + btoa("abc/def+1") + " url=" + encodeURIComponent("abc/def+1") + " short=xy", { TOKEN: "abc/def+1", SHORT: "xy" });
  assert.equal(out, "tok=[secret TOKEN] b64=[secret TOKEN] url=[secret TOKEN] short=xy");
  assert.equal(maskSecrets("pre-abcdef-post", { A: "abcd", B: "abcdef" }), "pre-[secret B]-post");
});

test("isOomKill detects exit 137 with no output beyond the [Mergery] header", () => {
  assert.equal(isOomKill({ ok: false, exitCode: 137, output: "[Mergery] 42 files at abc1234, a fresh copy with nothing installed; ran `npm test`\n" }), true);
  assert.equal(isOomKill({ ok: false, exitCode: 137, output: "" }), true);
  assert.equal(isOomKill({ ok: false, exitCode: 137, output: "   \n  " }), true);
  assert.equal(isOomKill({ ok: false, exitCode: 137, output: "[Mergery] 42 files at abc1234\nFAIL test/foo.test.ts\n" }), false);
  assert.equal(isOomKill({ ok: false, exitCode: 1, output: "[Mergery] 42 files at abc1234\n" }), false);
  assert.equal(isOomKill({ ok: true, exitCode: 0, output: "[Mergery] 42 files at abc1234\n" }), false);
});
