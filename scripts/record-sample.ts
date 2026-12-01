// Records the sample project (demo/sample.mjs) from a local Mergery into
// src/sample-data.json, which the Worker serves read-only at /?project=ratekeeper.
//
//   npm run shim & npm run dev &          # a fresh local Mergery
//   npm run record-sample                 # runs the story, records it
//
// It runs the story, then opens every page a visitor can reach signed out
// (dashboard, each change and its Intent view, each task, the code browser,
// traces) in a headless browser and keeps every API response the app asked
// for. Times are kept as recorded, with the story's anchors: the Worker maps
// them onto "now" each time it serves them (src/sample.ts). A few dashboard
// numbers the coordinator counts over the last hour are counted again here on
// the stretched timeline, since they would otherwise count the few seconds
// the script took. See docs/sample.md.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { SAMPLE_PROJECT, ago, type SampleData } from "../src/sample";

// Playwright isn't a dependency: install it globally, like phone-check (npm i -g playwright).
const { chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright");

const BASE = process.env.LOOM_URL ?? "http://127.0.0.1:8787";
const ADMIN = process.env.LOOM_ADMIN_TOKEN ?? "dev-admin";
const OUT = process.argv[2] ?? "src/sample-data.json";
// Recorded under another name: this Worker answers SAMPLE_PROJECT itself, from the recording.
const project = `${SAMPLE_PROJECT}-rec`;

async function main() {
  // A stale copy from an earlier recording would mix two stories.
  await fetch(`${BASE}/api/projects/${project}?confirm=${project}`, { method: "DELETE", headers: { authorization: `Bearer ${ADMIN}` } }).catch(() => {});
  const dir = mkdtempSync(join(tmpdir(), "sample-"));
  const anchorsFile = join(dir, "anchors.json");
  execFileSync("node", ["demo/sample.mjs", project, "--anchors", anchorsFile], { stdio: "inherit", env: { ...process.env, LOOM_URL: BASE, LOOM_ADMIN_TOKEN: ADMIN } });
  const { featured, anchors } = JSON.parse(readFileSync(anchorsFile, "utf8"));

  const responses: SampleData["responses"] = {};
  const prefix = `/api/projects/${project}`;
  const keep = async (path: string, res: { status: number; text: string; type: string }) => {
    if (path.startsWith("/ws")) return;
    const json = /json/.test(res.type);
    responses[path] = { status: res.status, ...(json ? { body: JSON.parse(res.text) } : { text: res.text, type: res.type }) };
  };
  const get = async (path: string) => {
    if (responses[path]) return responses[path];
    const r = await fetch(`${BASE}${prefix}${path}`);
    await keep(path, { status: r.status, text: await r.text(), type: r.headers.get("content-type") ?? "" });
    return responses[path];
  };

  // What the app asks for, page by page, signed out.
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("response", async (r) => {
    const u = new URL(r.url());
    if (r.request().method() !== "GET" || !u.pathname.startsWith(prefix + "/")) return;
    try { await keep(u.pathname.slice(prefix.length) + u.search, { status: r.status(), text: await r.text(), type: r.headers()["content-type"] ?? "" }); } catch {}
  });
  const visit = async (hash = "") => {
    await page.goto(`${BASE}/?project=${project}${hash}`, { waitUntil: "networkidle" }).catch(() => {});
    await page.waitForTimeout(600);
  };
  const clickAll = async (selector: string) => {
    for (const el of await page.$$(selector)) { try { await el.click({ timeout: 1000 }); await page.waitForTimeout(250); await page.keyboard.press("Escape"); } catch {} }
  };

  await visit();
  await clickAll(".more-tabs button, [data-tab]");
  await clickAll("a.who[data-agent]");
  await get("/overview");
  const tasks: any[] = (await get("/tasks?limit=200")).body;
  await get("/search?state=present&limit=200");
  // Changes are numbered from 1; the first missing number is past the last.
  const changeIds: number[] = [];
  for (let id = 1; (await get(`/changes/${id}`)).status === 200; id++) changeIds.push(id);
  for (const id of changeIds) {
    await visit(`#change/${id}`);
    await clickAll("[data-traces]");
    await clickAll("[data-steps]");
    await visit(`#change/${id}/intent`);
    await get(`/changes/${id}/intent`);
    await get(`/traces?change=${id}`);
    await visit(`#code/change/${id}`);
  }
  for (const t of tasks) await visit(`#task/${t.id}`);
  // Each agent's and person's page, and each file a change touched.
  const ids = ((await get("/search?state=present&limit=200")).body as any).agents.map((a: any) => a.id);
  for (const r of JSON.stringify(responses["/overview"].body).matchAll(/"([a-z]+-[0-9a-f]{4})"/g)) if (!ids.includes(r[1])) ids.push(r[1]);
  for (const id of ids) { if ((await get(`/agents/${id}`)).status === 200) await get(`/activity?agent=${id}`); }
  for (const id of changeIds) {
    const files = (await get(`/files?change=${id}`)).body as any;
    for (const p of files?.files ?? []) await get(`/files?change=${id}&path=${encodeURIComponent(p)}`);
  }
  await visit("#code");
  await visit("#code/history");
  const tree = (await get("/files?ref=main")).body ?? (await get("/files")).body;
  const paths: string[] = (tree?.files ?? tree?.entries ?? []).map((f: any) => f.path ?? f).filter((p: unknown) => typeof p === "string");
  for (const p of paths) await visit(`#code/file/${p.split("/").map(encodeURIComponent).join("/")}`);
  const traces = (await get("/traces")).body;
  for (const t of traces?.traces ?? []) { await get(`/traces/${t.id}?limit=500`); await get(`/traces/${t.id}/raw`); await get(`/traces/${t.id}`); }
  await browser.close();

  // Counted over the last hour / 30 minutes on the story's timeline, not the recording's.
  const events: any[] = await fetch(`${BASE}${prefix}/events?after=0&wait=0&limit=5000`, { headers: { authorization: `Bearer ${ADMIN}` } }).then((r) => r.json()).then((r: any) => r.events ?? r);
  const within = (type: string, ms: number) => events.filter((e) => e.type === type && ago(e.ts, anchors) < ms).length;
  const o = responses["/overview"].body;
  o.health.mergedLastHour = within("change.merged", 3_600_000);
  o.health.conflictsLastHour = within("change.conflict", 3_600_000);
  o.health.conflictRate = 0;
  const keyOf: Record<string, string> = { "change.merged": "merged", "change.conflict": "conflict", "question.asked": "question", "change.submitted": "submitted" };
  for (const k of Object.keys(o.health.series)) o.health.series[k] = Array(30).fill(0);
  for (const e of events) {
    const k = keyOf[e.type];
    const minutesAgo = ago(e.ts, anchors) / 60_000;
    if (k && minutesAgo < 30) o.health.series[k][29 - Math.floor(minutesAgo)]++;
  }
  for (const a of o.areas ?? []) { a.mergedLastHour = 0; a.conflictsLastHour = 0; }
  const people = o.health.people;
  people.askedLastHour = within("question.asked", 3_600_000);
  people.answeredLastHour = within("question.answered", 3_600_000);
  const waiting = (o.attention ?? []).filter((x: any) => x.kind === "question" && x.since).map((x: any) => ago(x.since, anchors));
  people.oldestMs = waiting.length ? Math.max(...waiting) : 0;

  // The contributions grid counts in squares sized to the project's age: three days, not the seconds it took.
  const end = anchors[anchors.length - 1].at + anchors[anchors.length - 1].ago; // the moment that becomes "now"
  const virtual = (ts: number) => end - ago(ts, anchors);
  const TYPES: Record<string, "commits" | "changes" | "reviews"> = { "workspace.committed": "commits", "change.submitted": "changes", "review.submitted": "reviews" };
  for (const [key, res] of Object.entries(responses)) {
    if (!key.startsWith("/activity") || res.status !== 200) continue;
    const a = res.body as any;
    const mine = events.filter((e) => TYPES[e.type] && (!a.agent || e.actor === a.agent));
    const first = mine.length ? Math.min(...mine.map((e) => virtual(e.ts))) : end;
    const n = 26 * 7;
    const NICE = [2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((x) => x * 1000);
    const bucketMs = NICE.find((b) => b * n >= Math.max(end - first, 5 * 60_000) * 1.1) ?? 86400_000;
    const start = Math.floor((end - bucketMs * (n - 1)) / bucketMs) * bucketMs;
    const cells = Array.from({ length: n }, () => ({ commits: 0, changes: 0, reviews: 0 }));
    for (const e of mine) { const c = cells[Math.floor((virtual(e.ts) - start) / bucketMs)]; if (c) c[TYPES[e.type]]++; }
    res.body = { ...a, range: "recent", start, bucketMs, now: end, cells };
  }

  const data: SampleData = { project: SAMPLE_PROJECT, featured, recordedAt: Date.now(), anchors, responses };
  writeFileSync(OUT, JSON.stringify(data).replaceAll(project, SAMPLE_PROJECT));
  console.log(`recorded ${Object.keys(responses).length} responses (${(JSON.stringify(data).length / 1024).toFixed(0)} KB) to ${OUT}; featured change #${featured}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
