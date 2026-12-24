// The incremental code map: outlines cached by blob oid, so a landing parses only the files it
// changed, a repeat read of a head does no git, and a format bump invalidates cleanly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { buildMap, outline, OUTLINE_VERSION } from "../src/codemap.ts";
import { CODEMAP_TABLES, CodeMapCache, OUTLINE_TTL_MS, outlineKey, type MapSource } from "../src/codemapcache.ts";

function fakeSql() {
  const db = new DatabaseSync(":memory:");
  db.exec(CODEMAP_TABLES);
  const sql = {
    exec(q: string, ...args: unknown[]) {
      const rows = db.prepare(q).all(...(args as any[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  return { sql, db };
}

const enc = new TextEncoder();
/** A fake repo: blobs by oid (the oid is a hash of the text, as in git), trees by head. */
function repo() {
  const blobs = new Map<string, Uint8Array>();
  const heads = new Map<string, Map<string, { oid: string }>>();
  const oidOf = (text: string) => { let h = 0; for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0; return `b${h.toString(16)}${text.length}`; };
  const stats = { flattens: 0, reads: 0 };
  return {
    stats,
    commit(head: string, files: Record<string, string>) {
      const tree = new Map<string, { oid: string }>();
      for (const [p, t] of Object.entries(files)) { const oid = oidOf(t); blobs.set(oid, enc.encode(t)); tree.set(p, { oid }); }
      heads.set(head, tree);
    },
    source(head: string): MapSource {
      return {
        flatten: async () => { stats.flattens++; return heads.get(head)!; },
        read: async (oid) => { stats.reads++; return blobs.get(oid)!; },
      };
    },
  };
}

const base: Record<string, string> = {
  "src/a.ts": 'import { b } from "./b";\nexport function alpha() {\n  return b();\n}\n',
  "src/b.ts": "export function b() {\n  return 1;\n}\n",
  "src/c.ts": "export const c = 3;\n",
  "src/d.ts": "export class D {\n  run() {\n  }\n}\n",
  "node_modules/x/index.js": "module.exports = 1;\n",
  "img.png": "\u0000PNG",
};

test("a landing that changes 3 files parses 3 files; the rest come from the cache by blob", async () => {
  const { sql } = fakeSql();
  const r = repo();
  const cache = new CodeMapCache(sql);
  r.commit("h1", base);
  const first = await cache.build("h1", r.source("h1"));
  assert.equal(first.stats.parsed, 5); // node_modules is skipped by path, never read
  assert.equal(first.map.files.length, 4);
  assert.equal(first.map.skipped, 2); // node_modules by path, the png as binary
  r.commit("h2", { ...base, "src/b.ts": "export function b() {\n  return 2;\n}\n", "src/c.ts": "export const c = 4;\n", "src/e.ts": 'import { alpha } from "./a";\nexport const e = () => alpha();\n' });
  r.stats.reads = 0;
  const second = await cache.build("h2", r.source("h2"));
  assert.equal(second.stats.parsed, 3);
  assert.equal(r.stats.reads, 3);
  assert.equal(second.stats.reused, 3); // a, d and the png
  assert.deepEqual(second.map.files.find((f) => f.path === "src/a.ts")!.importedBy, ["src/e.ts"]);
  // The same map buildMap would give from scratch, apart from when it was built.
  const scratch = buildMap("h2", Object.entries({ ...base, "src/b.ts": "export function b() {\n  return 2;\n}\n", "src/c.ts": "export const c = 4;\n", "src/e.ts": 'import { alpha } from "./a";\nexport const e = () => alpha();\n' }).filter(([p]) => !p.startsWith("node_modules") && p !== "img.png").map(([path, text]) => ({ path, text })));
  const strip = (m: any) => m.files.map((f: any) => ({ ...f })).sort((x: any, y: any) => x.path.localeCompare(y.path));
  assert.deepEqual(strip(second.map), strip(scratch));
});

test("a second read of the same head does no git at all, even from a fresh object", async () => {
  const { sql } = fakeSql();
  const r = repo();
  r.commit("h1", base);
  await new CodeMapCache(sql).build("h1", r.source("h1"));
  r.stats.flattens = 0; r.stats.reads = 0;
  const again = await new CodeMapCache(sql).build("h1", r.source("h1"));
  assert.deepEqual(r.stats, { flattens: 0, reads: 0 });
  assert.equal(again.stats.walked, false);
  assert.equal(again.stats.parsed, 0);
  assert.equal(again.map.files.length, 4);
});

test("the same blob in a workspace or at another path reuses its outline; a change of language doesn't", async () => {
  const { sql } = fakeSql();
  const r = repo();
  r.commit("main", base);
  r.commit("ws", { ...base, "lib/copy.ts": base["src/b.ts"], "src/b.js": base["src/b.ts"] });
  const cache = new CodeMapCache(sql);
  await cache.build("main", r.source("main"));
  const ws = await cache.build("ws", r.source("ws"));
  assert.equal(ws.stats.parsed, 1); // only the .js copy: its language differs
  assert.deepEqual(ws.map.files.find((f) => f.path === "lib/copy.ts")!.symbols.map((s) => s.name), ["b"]);
});

test("a new outline format version invalidates cached outlines", async () => {
  const { sql, db } = fakeSql();
  const r = repo();
  r.commit("h1", base);
  const cache = new CodeMapCache(sql);
  await cache.build("h1", r.source("h1"));
  // Pretend the cached rows were written by the previous format.
  db.exec(`UPDATE codemap_outlines SET key = replace(key, 'v${OUTLINE_VERSION}:', 'v${OUTLINE_VERSION - 1}:')`);
  db.exec("DELETE FROM codemap_heads");
  const rebuilt = await cache.build("h1", r.source("h1"));
  assert.equal(rebuilt.stats.parsed, 5);
  assert.ok(outlineKey("abc", "typescript").startsWith(`v${OUTLINE_VERSION}:`));
});

test("old outlines and manifests are pruned; the ones in use are kept", async () => {
  const { sql, db } = fakeSql();
  const r = repo();
  const cache = new CodeMapCache(sql, 2);
  for (const h of ["h1", "h2", "h3"]) { r.commit(h, { ...base, "src/n.ts": `export const n = "${h}";\n` }); await cache.build(h, r.source(h)); }
  assert.equal(cache.size().heads, 2);
  db.exec(`UPDATE codemap_outlines SET at = at - ${OUTLINE_TTL_MS + 1000}`);
  await cache.build("h3", r.source("h3"));
  // h3's six outlines were touched by the read; h1's and h2's src/n.ts were not.
  assert.equal(cache.size().outlines, 6);
});

test("end lines: a declaration's last line, across languages", () => {
  const ts = outline("a.ts", 'export function f(a = { x: 1 }) {\n  if (a) {\n    return "}";\n  }\n}\n\nexport const LIMIT = 3;\nexport class S {\n  get(id: string) {\n    return id;\n  }\n  set() {\n  }\n}\nexport interface Row { id: string }\nexport const g = (x: number) =>\n  x + 1;\n');
  assert.deepEqual(ts.symbols.map((s) => [s.name, s.line, s.end]), [["f", 1, 5], ["LIMIT", 7, 7], ["S", 8, 14], ["get", 9, 11], ["set", 12, 13], ["Row", 15, 15], ["g", 16, 17]]);
  const py = outline("a.py", "class A:\n    def m(self):\n        return 1\n\n    def n(self):\n        pass\n\n\ndef top():\n    # note\n    return 2\n");
  assert.deepEqual(py.symbols.map((s) => [s.name, s.line, s.end]), [["A", 1, 6], ["m", 2, 3], ["n", 5, 6], ["top", 9, 11]]);
  const go = outline("a.go", "package x\n\nfunc Serve(w io.Writer) error {\n\treturn nil\n}\n\ntype Server struct {\n\tA int\n}\n");
  assert.deepEqual(go.symbols.map((s) => [s.name, s.end]), [["Serve", 5], ["Server", 9]]);
  const rs = outline("a.rs", "pub fn get<'a>(x: &'a str) -> &'a str {\n    x\n}\n");
  assert.deepEqual(rs.symbols.map((s) => [s.name, s.end]), [["get", 3]]);
});

test("end lines on Mergery's own source stay inside the file and after the start", () => {
  for (const path of ["src/codemap.ts", "src/codemapcache.ts", "src/readcache.ts"]) {
    const text = readFileSync(path, "utf8");
    const o = outline(path, text);
    for (const s of o.symbols) assert.ok(s.end >= s.line && s.end <= o.lines, `${path} ${s.name} ${s.line}-${s.end}`);
  }
  const o = outline("src/codemapcache.ts", readFileSync("src/codemapcache.ts", "utf8"));
  const put = o.symbols.find((s) => s.name === "putManifest")!;
  const lines = readFileSync("src/codemapcache.ts", "utf8").split("\n");
  assert.equal(lines[put.end - 1], "  }");
  assert.match(lines[put.end - 2], /DELETE FROM codemap_heads/);
});
