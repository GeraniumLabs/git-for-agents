import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_MAX_LINES, readSymbol, sliceLines } from "../src/readrange";

test("a range comes back numbered, with only those lines", () => {
  const text = "a\nb\nc\nd\ne\n";
  const s = sliceLines(text, { start: 2, end: 4 });
  assert.equal(s.content, "2\tb\n3\tc\n4\td");
  assert.deepEqual([s.startLine, s.endLine, s.totalLines, s.truncated], [2, 4, 5, undefined]);
  assert.equal(sliceLines(text, { start: 4, end: 99 }).content, "4\td\n5\te");
  assert.equal(sliceLines(text, { start: 2, end: 3, numbers: false }).content, "b\nc");
  assert.throws(() => sliceLines(text, { start: 9 }), /past the end: the file has 5 lines/);
});

test("with no range a short file is whole and unnumbered; a long one is cut with a note", () => {
  assert.equal(sliceLines("x\ny\n").content, "x\ny\n");
  const long = Array.from({ length: DEFAULT_MAX_LINES + 10 }, (_, i) => `line ${i + 1}`).join("\n");
  const s = sliceLines(long, {});
  assert.equal(s.endLine, DEFAULT_MAX_LINES);
  assert.match(s.truncated!, new RegExp(`Pass startLine ${DEFAULT_MAX_LINES + 1}`));
  const rest = sliceLines(long, { start: DEFAULT_MAX_LINES + 1 });
  assert.equal(rest.endLine, DEFAULT_MAX_LINES + 10);
  assert.equal(rest.truncated, undefined);
});

test("read_symbol returns one declaration with its doc comment, not its neighbours", () => {
  const src = [
    "import { x } from './x';",
    "",
    "/** Adds. */",
    "export function add(o: { a: number; b: number }): number {",
    "  const s = `{${o.a}`; // a brace in a string: {",
    "  return o.a + o.b;",
    "}",
    "",
    "export type Pair = { a: number;",
    "  b: number };",
    "export function sub(a: number, b: number) { return a - b; }",
    "class Box {",
    "  get(id: string) {",
    "    if (id) {",
    "      return 1;",
    "    }",
    "  }",
    "  put() {",
    "  }",
    "}",
  ].join("\n");
  const add = readSymbol("src/m.ts", src, "add")!;
  assert.deepEqual([add.startLine, add.endLine, add.line, add.kind], [3, 7, 4, "function"]);
  assert.match(add.content, /^3\t\/\*\* Adds\. \*\/\n4\texport function add/);
  assert.deepEqual([readSymbol("src/m.ts", src, "Pair")!.startLine, readSymbol("src/m.ts", src, "Pair")!.endLine], [9, 10]);
  assert.deepEqual([readSymbol("src/m.ts", src, "sub")!.startLine, readSymbol("src/m.ts", src, "sub")!.endLine], [11, 11]);
  const get = readSymbol("src/m.ts", src, "get")!;
  assert.deepEqual([get.startLine, get.endLine, get.kind], [13, 17, "method"]);
  assert.equal(readSymbol("src/m.ts", src, "nothing"), null);
});

test("read_symbol in Python goes by indentation, and picks among repeats by line", () => {
  const py = "class A:\n    def run(self):\n        return 1\n\n    def stop(self):\n        pass\n\nclass B:\n    def run(self):\n        if x:\n            y()\n        return 2\n";
  const first = readSymbol("app.py", py, "run")!;
  assert.deepEqual([first.startLine, first.endLine], [2, 3]);
  assert.deepEqual(first.others, [{ line: 9, kind: "method" }]);
  const second = readSymbol("app.py", py, "run", { line: 9 })!;
  assert.deepEqual([second.startLine, second.endLine], [9, 12]);
  assert.deepEqual([readSymbol("app.py", py, "A")!.startLine, readSymbol("app.py", py, "A")!.endLine], [1, 6]);
});

test("on Mergery's own source, read_symbol returns one function, far smaller than the file", () => {
  const text = readFileSync("src/coordinator/git.ts", "utf8");
  const r = readSymbol("src/coordinator/git.ts", text, "readFiles")!;
  assert.match(r.content, /export async function readFiles\(co: Coord, q: URLSearchParams\)/);
  const lines = r.content.split("\n");
  assert.match(lines[lines.length - 1], /^\d+\t\}$/, "ends at the function's closing brace");
  assert.ok(!/export async function watchPushes/.test(r.content), "does not run into the next function");
  assert.ok(r.content.length * 10 < text.length);
});

test("over MCP: read_file passes the range (and caps an unranged read); read_symbol looks the file up on main", async () => {
  const { handleMcp } = await import("../src/mcp");
  const seen: string[] = [];
  const call = (() => Object.assign(async (_m: string, path: string) => {
    seen.push(path);
    if (path.startsWith("/codemap/symbol")) return { name: "trimTitle", defs: [{ path: "src/b.ts", line: 3, exported: false }, { path: "src/a.ts", line: 9, exported: true }], usedIn: [] };
    return { path: "x", content: "" };
  }, {})) as any;
  const tool = (name: string, args: unknown) => handleMcp(new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), call);
  await tool("read_file", { path: "src/coordinator.ts", startLine: 100, endLine: 140 });
  await tool("read_file", { path: "src/mcp.ts", changeId: 7 });
  await tool("read_symbol", { name: "trimTitle" });
  const q = seen.map((p) => new URL(`https://x${p}`));
  assert.deepEqual([q[0].pathname, q[0].searchParams.get("start"), q[0].searchParams.get("end"), q[0].searchParams.get("max")], ["/files", "100", "140", null]);
  assert.deepEqual([q[1].searchParams.get("change"), q[1].searchParams.get("max")], ["7", String(DEFAULT_MAX_LINES)]);
  assert.equal(q[2].pathname, "/codemap/symbol");
  assert.deepEqual([q[3].searchParams.get("path"), q[3].searchParams.get("symbol"), q[3].searchParams.get("line")], ["src/a.ts", "trimTitle", "9"], "the exported declaration first");
});
