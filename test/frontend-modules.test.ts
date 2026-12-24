import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// public/app.js and the modules it imports (public/js/) are plain browser ES modules with no build step.
// A name one module uses but no module declares, imports or exports would only fail in a browser, on the
// page that needs it. TypeScript reads JavaScript too: every name must resolve, every import must be exported.

const pub = fileURLToPath(new URL("../public/", import.meta.url));
const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
// Cannot find name; no exported member; module not found; used before declared; redeclared; assigned to an import or a const.
const NAME_ERRORS = /error TS(2304|2552|25[89]\d|2305|2614|2724|2307|2448|2449|2451|2300|2440|2630|2632|2539|2588|1308):/;

test("front end: every name in the app's modules resolves", () => {
  const dir = mkdtempSync(join(tmpdir(), "mergery-fe-"));
  try {
    const files = ["app.js", ...readdirSync(join(pub, "js")).filter((f) => f.endsWith(".js")).map((f) => `js/${f}`)].map((f) => join(pub, f));
    const config = join(dir, "tsconfig.json");
    writeFileSync(config, JSON.stringify({
      compilerOptions: { allowJs: true, checkJs: true, noEmit: true, target: "es2022", module: "esnext", moduleResolution: "bundler", lib: ["es2023", "dom", "dom.iterable"], types: [], skipLibCheck: true },
      files,
    }));
    let out = "";
    try { out = execFileSync(process.execPath, [tsc, "-p", config], { encoding: "utf8" }); } catch (e) { out = String((e as { stdout?: string }).stdout ?? e); }
    const problems = out.split("\n").filter((l) => NAME_ERRORS.test(l));
    assert.deepEqual(problems, [], problems.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
