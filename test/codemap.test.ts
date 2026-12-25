import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { buildMap, findSymbol, mapView, outline, resolveCall, resolveImport, searchMap } from "../src/codemap";

test("an outline finds declarations, what's exported and imports, across languages", () => {
  const ts = outline("src/a.ts", `import { b } from "./b";\nexport function trimTitle(t: string) {}\nfunction inner() {}\nexport class Store {\n  get(id: string) {\n  }\n}\nexport interface Row { id: string }\nexport const LIMIT = 3;\n`);
  assert.deepEqual(ts.symbols.map((s) => [s.name, s.kind, s.line, s.exported]), [["trimTitle", "function", 2, true], ["inner", "function", 3, false], ["Store", "class", 4, true], ["get", "method", 5, false], ["Row", "type", 8, true], ["LIMIT", "const", 9, true]]);
  assert.deepEqual(ts.imports, ["./b"]);
  const py = outline("app/db.py", "from app.models import Row\nimport os\n\nclass Repo:\n    def get(self):\n        pass\n\ndef _private():\n    pass\n");
  assert.deepEqual(py.symbols.map((s) => [s.name, s.exported]), [["Repo", true], ["get", false], ["_private", false]]);
  assert.deepEqual(py.imports, ["app.models", "os"]);
  const go = outline("main.go", 'package main\n\nimport (\n\t"fmt"\n\t"example.com/x/store"\n)\n\nfunc Serve() {}\nfunc helper() {}\ntype Server struct {}\n');
  assert.deepEqual(go.symbols.map((s) => [s.name, s.exported]), [["Serve", true], ["helper", false], ["Server", true]]);
  assert.deepEqual(go.imports, ["fmt", "example.com/x/store"]);
});

test("relative imports resolve to files in the map, .js specifiers to .ts sources", () => {
  const paths = new Set(["src/a.ts", "src/lib/index.ts", "app/models.py"]);
  assert.equal(resolveImport("src/b.ts", "./a.js", paths), "src/a.ts");
  assert.equal(resolveImport("src/x/y.ts", "../lib", paths), "src/lib/index.ts");
  assert.equal(resolveImport("app/db.py", "app.models", paths), "app/models.py");
  assert.equal(resolveImport("src/b.ts", "react", paths), null);
});

test("on Mergery's own source: search, find a symbol, and a folder view", () => {
  const files = readdirSync("src").filter((f) => f.endsWith(".ts")).map((f) => ({ path: `src/${f}`, text: readFileSync(`src/${f}`, "utf8") }));
  const map = buildMap("abc", files);
  const top = searchMap(map, "mask secrets")[0];
  assert.equal(top.path, "src/mask.ts", JSON.stringify(searchMap(map, "mask secrets").slice(0, 3)));
  assert.ok(top.why.some((w) => w.includes("maskSecrets")));
  const sym = findSymbol(map, "maskSecrets");
  assert.deepEqual(sym.defs.map((d) => d.path), ["src/mask.ts"]);
  assert.ok(sym.usedIn.some((u) => u.path === "src/checks.ts" && u.imports.includes("src/mask.ts")));
  assert.ok(sym.callers.some((c) => c.path === "src/checks.ts" && c.how === "import"), JSON.stringify(sym.callers));
  assert.ok(map.files.find((f) => f.path === "src/mask.ts")!.importedBy.includes("src/checks.ts"));
  const root = mapView({ ...map, files: map.files.map((f) => ({ ...f })) }, "");
  assert.deepEqual(root.folders.map((f) => f.path), ["src"]);
  const src = mapView(map, "src");
  assert.ok(src.files.find((f: any) => f.path === "src/codemap.ts").exports.some((e: string) => e.startsWith("searchMap()")));
});

test("an outline records call sites, not declarations, strings or comments", () => {
  const o = outline("src/a.ts", `export function run(x: number) {\n  helper(x); store.save(x) // later(x)\n  const s = "fake(1)";\n  if (x) return helper(2);\n}\nfunction helper(n: number) { return n; }\n`);
  assert.deepEqual(o.calls, [["helper", 2], [".save", 2], ["helper", 4]]);
});

test("calls resolve to the imported declaration first, then the same file, then a unique name, else ambiguous", () => {
  const map = buildMap("h", [
    { path: "src/a.ts", text: `export function save() {}\n` },
    { path: "src/b.ts", text: `export function save() {}\nexport function only() {}\n` },
    { path: "src/c.ts", text: `import { save } from "./a";\nexport function go() {\n  save();\n  only();\n}\n` },
    { path: "src/d.ts", text: `function save() {}\nexport function go2() {\n  save();\n}\n` },
    { path: "src/e.ts", text: `export function go3() {\n  save();\n  /x/.only("y");\n}\n` },
  ]);
  const save = findSymbol(map, "save");
  const by = Object.fromEntries(save.callers.map((c: any) => [c.path, c]));
  assert.equal(by["src/c.ts"].how, "import");
  assert.equal(by["src/c.ts"].to, "src/a.ts:1");
  assert.deepEqual(by["src/c.ts"].sites, ["go:3"]);
  assert.equal(by["src/d.ts"].how, "same-file");
  assert.equal(by["src/d.ts"].to, "src/d.ts:1");
  assert.equal(by["src/e.ts"].how, "ambiguous");
  assert.equal(by["src/e.ts"].to, undefined);
  // Resolved edges come first.
  assert.deepEqual(save.callers.map((c: any) => c.how), ["import", "same-file", "ambiguous"]);
  const only = findSymbol(map, "only");
  assert.deepEqual(only.callers.map((c: any) => [c.path, c.how]), [["src/c.ts", "unique"]], "a method call can't reach a plain function");
  const go = findSymbol(map, "go");
  assert.deepEqual(go.callees.map((c) => [c.name, c.how, c.at]), [["save", "import", "src/a.ts:1"], ["only", "unique", "src/b.ts:2"]]);
  // A method call reaches a method, not a function of that name.
  const defs = [{ path: "src/x.ts", line: 1, end: 1, kind: "function" as const, exported: true }];
  assert.equal(resolveCall(map.files[4], true, defs), null);
});

test("affected lists callers of callers", () => {
  const map = buildMap("h", [
    { path: "src/a.ts", text: `export function leaf() {}\nexport function mid() {\n  leaf();\n}\n` },
    { path: "src/b.ts", text: `import { mid } from "./a";\nexport function top() {\n  mid();\n}\n` },
  ]);
  const r = findSymbol(map, "leaf", { affected: true });
  assert.deepEqual(r.callers.map((c: any) => c.sites), [["mid:3"]]);
  assert.deepEqual(r.affected, ["src/b.ts:top"]);
  assert.equal(findSymbol(map, "leaf").affected, undefined);
});

test("on Mergery's own source: retryMerge's callers in merge.ts, and hub symbols stay small", () => {
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(`${d}/${e.name}`) : e.name.endsWith(".ts") ? [`${d}/${e.name}`] : []);
  const map = buildMap("h", walk("src").map((p) => ({ path: p, text: readFileSync(p, "utf8") })));
  const r = findSymbol(map, "retryMerge", { affected: true });
  const merge = r.callers.find((c: any) => c.path === "src/coordinator/merge.ts")!;
  assert.equal(merge.how, "same-file");
  assert.ok(merge.sites.length >= 3 && merge.sites.every((s: string) => /^\w+:\d+$/.test(s)), JSON.stringify(merge));
  for (const name of ["json", "HttpError", "meta", "get"]) {
    const out = JSON.stringify(findSymbol(map, name, { affected: true }));
    assert.ok(out.length < 1500 * 3.5, `${name}: ${out.length} chars`);
  }
});
