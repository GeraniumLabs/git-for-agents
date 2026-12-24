#!/usr/bin/env node
// Replays the code reads of past landed changes through Mergery's MCP code tools and counts what an agent
// would get back (task 146). Run it before and after the code-navigation work (tasks 143-145) to see whether
// tokens per task went down. Needs MERGERY_KEY (an agent key on the project) and a checkout whose history
// has the changes' merge commits (GitHub's copy of main has them).
//
//   node scripts/measure-code-tokens.mjs                 # today's tools: whole-file read_file
//   node scripts/measure-code-tokens.mjs --ranged        # read_file with line ranges (task 145), where offered
//   node scripts/measure-code-tokens.mjs --json out.json # also write every number
//
// For each change, an agent doing that task would: look at the code map root once, search for the task's
// title, and read each file the change modified, as main had it before the change landed. That is a floor
// for what an agent reads (real agents also read files they don't change). Tokens are bytes / 4 of the MCP
// text an agent receives. "Hunks" is a projection with no server involved: only the modified lines of each
// file with 30 lines either side, read from git, which is about what ranged reads could get down to.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const PROJECT = process.env.MERGERY_PROJECT ?? "mergery";
const URL_BASE = process.env.MERGERY_URL ?? "https://mergery.dev";
const KEY = process.env.MERGERY_KEY ?? process.env.LOOM_KEY;
const AGENT = process.env.MERGERY_AGENT ?? "";
const BYTES_PER_TOKEN = 4;
const CONTEXT = 30;

// Ten landed changes on project mergery, picked for a spread of areas and sizes (3-11 files).
const CHANGES = [
  { change: 119, commit: "22bee99" },
  { change: 86, commit: "f50eaed" },
  { change: 75, commit: "aba75eb" },
  { change: 74, commit: "8db901a" },
  { change: 84, commit: "939dd7e" },
  { change: 56, commit: "5660fce" },
  { change: 76, commit: "0839add" },
  { change: 83, commit: "02d7dd8" },
  { change: 60, commit: "75b8d71" },
  { change: 53, commit: "671c035" },
];

const args = process.argv.slice(2);
const ranged = args.includes("--ranged");
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
if (!KEY) {
  console.error("Set MERGERY_KEY to an agent key on the project.");
  process.exit(1);
}

const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 64 << 20 });

/** One MCP tool call; returns the text an agent receives (every text content part, joined). */
function mcp(name, argsObj) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: argsObj } });
  const out = execFileSync("curl", ["-s", "-X", "POST", `${URL_BASE}/mcp/${PROJECT}`, "-H", `Authorization: Bearer ${KEY}`, "-H", `X-Loom-Agent: ${AGENT}`, "-H", "content-type: application/json", "--data-binary", "@-"], { input: body, encoding: "utf8", maxBuffer: 256 << 20 });
  const r = JSON.parse(out);
  if (r.error) throw new Error(`${name}: ${r.error.message}`);
  const text = (r.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return { text, isError: !!r.result?.isError };
}

/** Modified files (not added) and their changed line ranges in the base version. */
function modified(base, head) {
  const files = git("diff", "--name-status", "--no-renames", base, head).trim().split("\n").filter((l) => l.startsWith("M\t")).map((l) => l.slice(2));
  return files.map((path) => {
    const diff = git("diff", "-U0", base, head, "--", path);
    const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)].map((m) => {
      const start = Number(m[1]);
      const len = m[2] === undefined ? 1 : Number(m[2]);
      return [Math.max(1, start - CONTEXT), start + Math.max(len, 1) - 1 + CONTEXT];
    });
    const merged = [];
    for (const h of hunks.sort((a, b) => a[0] - b[0])) {
      const last = merged[merged.length - 1];
      if (last && h[0] <= last[1] + 1) last[1] = Math.max(last[1], h[1]);
      else merged.push([...h]);
    }
    return { path, ranges: merged };
  });
}

function hunkBytes(base, path, ranges) {
  const lines = git("show", `${base}:${path}`).split("\n");
  let n = 0;
  for (const [a, b] of ranges) n += lines.slice(a - 1, b).join("\n").length + 1;
  return n;
}

const tok = (b) => Math.round(b / BYTES_PER_TOKEN);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0;
};

const rows = [];
const mapRoot = mcp("code_map", {}).text.length; // the same for every task; counted once per task
for (const { change, commit } of CHANGES) {
  const head = git("rev-parse", commit).trim();
  const base = git("rev-parse", `${commit}^1`).trim();
  const title = git("log", "-1", "--format=%s", head).replace(/^Merge change #\d+:\s*/, "").trim();
  const files = modified(base, head);
  const byTool = { code_map: mapRoot, search_code: 0, read_file: 0 };
  let calls = 1;
  let failed = 0;
  byTool.search_code = mcp("search_code", { query: title }).text.length;
  calls++;
  let hunks = 0;
  for (const f of files) {
    if (ranged) {
      for (const [startLine, endLine] of f.ranges) {
        const r = mcp("read_file", { path: f.path, ref: base, startLine, endLine });
        if (/ignored `startLine`/.test(r.text)) throw new Error("read_file takes no line ranges yet (task 145); run without --ranged");
        byTool.read_file += r.text.length;
        calls++;
      }
    } else {
      const r = mcp("read_file", { path: f.path, ref: base });
      if (r.isError) failed++;
      byTool.read_file += r.text.length;
      calls++;
    }
    hunks += hunkBytes(base, f.path, f.ranges);
  }
  const bytes = byTool.code_map + byTool.search_code + byTool.read_file;
  const row = { change, title, files: files.length, calls, failed, bytes, tokens: tok(bytes), byTool: Object.fromEntries(Object.entries(byTool).map(([k, v]) => [k, tok(v)])), hunkTokens: tok(hunks + byTool.code_map + byTool.search_code) };
  rows.push(row);
  console.error(`#${change} ${files.length} files, ${row.tokens} tokens (read_file ${row.byTool.read_file}), hunks-only ${row.hunkTokens}${failed ? `, ${failed} reads failed` : ""}`);
}

const total = (k) => rows.reduce((n, r) => n + r.byTool[k], 0);
const summary = {
  mode: ranged ? "ranged" : "whole files",
  at: new Date().toISOString(),
  bytesPerToken: BYTES_PER_TOKEN,
  tasks: rows.length,
  medianTokensPerTask: median(rows.map((r) => r.tokens)),
  medianHunkTokensPerTask: median(rows.map((r) => r.hunkTokens)),
  tokensByTool: { code_map: total("code_map"), search_code: total("search_code"), read_file: total("read_file") },
  rows,
};

console.log(`\n| Change | Task | Files | read_file | search_code | code_map | Total | Hunks only |`);
console.log(`|---|---|---|---|---|---|---|---|`);
for (const r of rows) console.log(`| #${r.change} | ${r.title} | ${r.files} | ${r.byTool.read_file} | ${r.byTool.search_code} | ${r.byTool.code_map} | ${r.tokens} | ${r.hunkTokens} |`);
console.log(`\nMedian tokens per task: ${summary.medianTokensPerTask} (${summary.mode}); hunks-only projection ${summary.medianHunkTokensPerTask}.`);
console.log(`By tool over all ${rows.length} tasks: read_file ${summary.tokensByTool.read_file}, search_code ${summary.tokensByTool.search_code}, code_map ${summary.tokensByTool.code_map}.`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2));
