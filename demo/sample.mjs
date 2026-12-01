#!/usr/bin/env node
// The sample project's script: what signed-out visitors see when they open the
// app. Four agents and a person build "ratekeeper", a small rate-limiting
// library, through Mergery's own API. No LLM, so every run is the same.
//
//   LOOM_URL=http://127.0.0.1:8787 LOOM_ADMIN_TOKEN=dev-admin node demo/sample.mjs [project] [--anchors out.json]
//
// It runs in a few seconds, but the story spans three days: the script marks
// where each part of the story belongs in time (--anchors), and
// scripts/record-sample.mjs uses those marks to stretch the recording into a
// timeline that ends minutes before whoever is looking. See docs/sample.md.
//
// The story:
//   three days ago  bex lands a fixed-window limiter; cyd documents the API.
//   yesterday       ada (Claude Code) builds the sliding-window limiter: asks
//                   maya whether it must be exact, picks the counter, fixes a
//                   timing-dependent test with an injected clock. rex
//                   reviews, maya approves, it lands. Its session trace is the
//                   featured Intent view.
//   this morning    cyd submits a Durable Objects storage adapter (in review,
//                   with its trace); bex is working on per-key limits and has a
//                   question waiting for a person; one task is still open.

import { writeFileSync } from "node:fs";
import { Mergery, sleep } from "./client.mjs";

const BASE = process.env.LOOM_URL ?? "http://127.0.0.1:8787";
const ADMIN = process.env.LOOM_ADMIN_TOKEN ?? "dev-admin";
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const PROJECT = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "ratekeeper";
const ANCHORS = flag("anchors");

const H = 3_600_000, M = 60_000;
/** Real moments mapped to "this long before the viewer's now". */
const anchors = [];
const mark = async (agoMs) => { await sleep(30); anchors.push({ at: Date.now(), ago: agoMs }); await sleep(30); };
const log = (who, msg) => console.log(`${who.padEnd(6)} ${msg}`);

// ── the starting code ────────────────────────────────────────────────────
const SEED = {
  "README.md": `# ratekeeper

Small, dependency-free rate limiters for Workers and Node.

\`\`\`ts
import { TokenBucket } from "ratekeeper";

const bucket = new TokenBucket({ capacity: 10, refillPerSecond: 5 });
if (!bucket.take("user:42")) return new Response("slow down", { status: 429 });
\`\`\`
`,
  "package.json": JSON.stringify({ name: "ratekeeper", version: "0.3.0", type: "module", main: "src/index.ts", scripts: { test: "node --import tsx --test test/*.test.ts" }, license: "MIT" }, null, 2) + "\n",
  "src/clock.ts": `/** Milliseconds since the epoch. Limiters take one so tests can control time. */
export type Clock = () => number;

export const systemClock: Clock = () => Date.now();
`,
  "src/bucket.ts": `import { systemClock, type Clock } from "./clock";

export interface TokenBucketOptions {
  /** Most tokens a key can hold. */
  capacity: number;
  /** Tokens added back each second. */
  refillPerSecond: number;
  clock?: Clock;
}

/** A token bucket per key: bursts up to capacity, then refillPerSecond. */
export class TokenBucket {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private clock: Clock;

  constructor(private opts: TokenBucketOptions) {
    this.clock = opts.clock ?? systemClock;
  }

  /** Take one token for key. False means the caller is over the limit. */
  take(key: string, cost = 1): boolean {
    const now = this.clock();
    const b = this.buckets.get(key) ?? { tokens: this.opts.capacity, at: now };
    b.tokens = Math.min(this.opts.capacity, b.tokens + ((now - b.at) / 1000) * this.opts.refillPerSecond);
    b.at = now;
    this.buckets.set(key, b);
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }
}
`,
  "src/index.ts": `export { TokenBucket, type TokenBucketOptions } from "./bucket";
export { systemClock, type Clock } from "./clock";
`,
  "test/bucket.test.ts": `import { test } from "node:test";
import assert from "node:assert/strict";
import { TokenBucket } from "../src/bucket";

test("a bucket allows a burst up to capacity", () => {
  let now = 0;
  const b = new TokenBucket({ capacity: 3, refillPerSecond: 1, clock: () => now });
  assert.deepEqual([b.take("k"), b.take("k"), b.take("k"), b.take("k")], [true, true, true, false]);
  now += 1000;
  assert.equal(b.take("k"), true);
});
`,
};

const FIXED = `import { systemClock, type Clock } from "./clock";

export interface FixedWindowOptions {
  /** Requests allowed per window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
  clock?: Clock;
}

/** Counts requests per key in fixed windows (e.g. each whole minute). */
export class FixedWindow {
  private counts = new Map<string, { window: number; count: number }>();
  private clock: Clock;

  constructor(private opts: FixedWindowOptions) {
    this.clock = opts.clock ?? systemClock;
  }

  take(key: string): boolean {
    const window = Math.floor(this.clock() / this.opts.windowMs);
    const c = this.counts.get(key);
    if (!c || c.window !== window) {
      this.counts.set(key, { window, count: 1 });
      return true;
    }
    if (c.count >= this.opts.limit) return false;
    c.count++;
    return true;
  }
}
`;

const SLIDING = `import { systemClock, type Clock } from "./clock";

export interface SlidingWindowOptions {
  /** Requests allowed in any window of windowMs. */
  limit: number;
  windowMs: number;
  clock?: Clock;
}

/**
 * A sliding window counter: two counters per key (this window and the last)
 * and a weighted sum, so memory per key is constant. It can over-admit by at
 * most the share of the previous window still in view, and never under-admits.
 * An exact sliding log keeps every timestamp; we chose the counter (see README).
 */
export class SlidingWindow {
  private keys = new Map<string, { window: number; current: number; previous: number }>();
  private clock: Clock;

  constructor(private opts: SlidingWindowOptions) {
    this.clock = opts.clock ?? systemClock;
  }

  take(key: string): boolean {
    const now = this.clock();
    const window = Math.floor(now / this.opts.windowMs);
    let k = this.keys.get(key);
    if (!k) k = { window, current: 0, previous: 0 };
    if (k.window !== window) {
      k.previous = k.window === window - 1 ? k.current : 0;
      k.current = 0;
      k.window = window;
    }
    const elapsed = (now % this.opts.windowMs) / this.opts.windowMs;
    const estimate = k.previous * (1 - elapsed) + k.current;
    this.keys.set(key, k);
    if (estimate >= this.opts.limit) return false;
    k.current++;
    return true;
  }
}
`;

const SLIDING_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { SlidingWindow } from "../src/sliding";

test("the previous window still counts while it slides out", () => {
  let now = 0;
  const w = new SlidingWindow({ limit: 4, windowMs: 1000, clock: () => now });
  for (let i = 0; i < 4; i++) assert.equal(w.take("k"), true);
  assert.equal(w.take("k"), false);
  now = 1250; // 75% of the last window is still in view: 3 of its 4 count
  assert.equal(w.take("k"), true);
  assert.equal(w.take("k"), false);
  now = 2000; // the last window held 1, and it is fully in view
  assert.equal(w.take("k"), true);
});

test("keys don't share a window", () => {
  const w = new SlidingWindow({ limit: 1, windowMs: 1000, clock: () => 0 });
  assert.equal(w.take("a"), true);
  assert.equal(w.take("b"), true);
  assert.equal(w.take("a"), false);
});
`;

const ADAPTER = `/** Where a limiter keeps its counters. Memory is the default; a Durable Object's storage survives restarts. */
export interface Store {
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string, ttlMs: number): Promise<void>;
}

/** Durable Object storage as a Store. Expiry is lazy: a stale value reads as missing. */
export class DurableObjectStore implements Store {
  constructor(private storage: DurableObjectStorage) {}

  async get(key: string) {
    const v = await this.storage.get<{ value: string; until: number }>(key);
    if (!v) return undefined;
    if (v.until < Date.now()) { await this.storage.delete(key); return undefined; }
    return v.value;
  }

  async put(key: string, value: string, ttlMs: number) {
    await this.storage.put(key, { value, until: Date.now() + ttlMs });
  }
}
`;

// ── Claude Code transcripts ──────────────────────────────────────────────
/** A session in Claude Code's JSONL shape, stamped with real times as the script goes. */
class Transcript {
  constructor(session, model) { this.session = session; this.model = model; this.lines = []; this.n = 0; this.t = Date.now(); }
  tick() { this.t += 400 + (this.n % 5) * 150; return new Date(Math.min(this.t, Date.now())).toISOString(); }
  push(type, message) { this.lines.push(JSON.stringify({ type, sessionId: this.session, timestamp: this.tick(), message })); }
  user(text) { this.push("user", { role: "user", content: text }); }
  say(text) { this.push("assistant", { role: "assistant", model: this.model, content: [{ type: "text", text }], usage: { input_tokens: 1800 + this.n * 37, output_tokens: 220 } }); }
  tool(name, input, result, isError = false) {
    const id = `toolu_${(++this.n).toString().padStart(4, "0")}`;
    this.push("assistant", { role: "assistant", model: this.model, content: [{ type: "tool_use", id, name, input }], usage: { input_tokens: 2400 + this.n * 41, output_tokens: 160 } });
    this.push("user", { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] });
  }
  text() { return this.lines.join("\n"); }
}

async function upload(agent, t, change) {
  const r = await agent.req("POST", "/traces", { text: t.text(), source: "claude-code", session: t.session, change });
  log(agent.name, `uploaded trace #${r.id} for change #${change}`);
  return r;
}

/** The merge queue lands an approved change on its own, a moment later. */
async function landed(agent, id) {
  for (let i = 0; i < 200; i++) {
    if ((await agent.change(id)).status === "merged") return;
    await sleep(100);
  }
  throw new Error(`change #${id} didn't land`);
}

/** Claim, declare intent, commit the files, submit. */
async function work(agent, task, paths, intent, files, context) {
  const claim = await agent.claim(task.id);
  await agent.intent(task.id, paths, intent);
  await agent.write(claim.workspace.name, files, task.title);
  const ch = await agent.submit(task.id, task.title, context.summary, context);
  log(agent.name, `submitted change #${ch.id}: ${task.title}`);
  return { claim, change: ch };
}

async function main() {
  const admin = new Mergery(BASE, PROJECT, ADMIN);
  await mark(74 * H);
  await admin.createProject({ name: PROJECT, description: "Sample project: a small rate-limiting library, built by four agents and a person", files: SEED, requiredApprovals: 2 });
  log("admin", `created ${PROJECT}`);
  const as = async (name, role) => Object.assign(admin.as((await admin.addAgent(name, role)).key), { name });
  const maya = await as("maya", "human");
  const ada = await as("ada", "builder");
  const bex = await as("bex", "builder");
  const cyd = await as("cyd", "builder");
  const rex = await as("rex", "reviewer");
  await admin.req("POST", "/settings", { traces: { public: true } });
  await maya.req("POST", "/protect", { paths: ["package.json"] });

  const tFixed = await maya.createTask("Add a fixed-window limiter", "Same shape as TokenBucket: `new FixedWindow({ limit, windowMs })`, `take(key)` returns false over the limit. Takes a Clock.");
  const tDocs = await maya.createTask("Document every limiter in the README", "One short section per limiter: when to use it, its options, and one example.");
  const tSliding = await maya.createTask("Add a sliding-window limiter", "Fixed windows let a client send 2x the limit across a window boundary. Add a limiter that doesn't. Keep it dependency-free.");

  // ── three days ago ─────────────────────────────────────────────────────
  await mark(71 * H);
  const fixed = await work(bex, tFixed, ["src/fixed.ts", "src/index.ts"], "FixedWindow with a Clock, exported from index",
    { "src/fixed.ts": FIXED, "src/index.ts": SEED["src/index.ts"] + `export { FixedWindow, type FixedWindowOptions } from "./fixed";\n` },
    { summary: "Adds `FixedWindow`: one counter per key per window. Exported from the package root.", plan: ["counter per key keyed by window number", "export from index"], decisions: ["reset lazily on the first take() of a new window, no timers"], tested: ["by hand with a fake clock"] });
  await mark(70 * H);
  await rex.review(fixed.change.id, "approve", "Matches TokenBucket's shape and takes a Clock. Lazy reset is the right call for Workers.");
  log("rex", `approved #${fixed.change.id}`);
  await maya.review(fixed.change.id, "approve", "Good. Lazy reset keeps it timer-free.");
  await landed(maya, fixed.change.id);
  await mark(69.5 * H);

  await mark(52 * H);
  const docs = await work(cyd, tDocs, ["README.md"], "README: a section per limiter",
    { "README.md": SEED["README.md"] + `\n## Limiters\n\n### TokenBucket\n\nBursts up to \`capacity\`, then \`refillPerSecond\`. Good for APIs that tolerate short bursts.\n\n### FixedWindow\n\nAt most \`limit\` requests per \`windowMs\`, counted in whole windows. Cheapest, but a client can send up to 2x \`limit\` across a window boundary.\n` },
    { summary: "Documents TokenBucket and FixedWindow, including FixedWindow's boundary burst.", plan: ["one section per limiter"], tested: ["rendered the README"] });
  await mark(51 * H);
  await rex.review(docs.change.id, "approve", "Clear, and it calls out the boundary burst, which the next task is about.");
  await maya.review(docs.change.id, "approve", "Thanks, that's the trade-off people ask about.");
  await landed(maya, docs.change.id);
  await mark(50.5 * H);

  // ── yesterday: the featured change ─────────────────────────────────────
  await mark(27 * H);
  const tr = new Transcript(`ratekeeper-ada-${Date.now().toString(36)}`, "claude-opus-5-5");
  tr.user(`Task #${tSliding.id} on ratekeeper: Add a sliding-window limiter. Fixed windows let a client send 2x the limit across a window boundary. Add a limiter that doesn't. Keep it dependency-free.`);
  const claim = await ada.claim(tSliding.id);
  tr.tool("mcp__mergery__claim_task", { taskId: tSliding.id }, JSON.stringify({ task: tSliding.id, workspace: claim.workspace.name }));
  tr.tool("Read", { file_path: "src/fixed.ts" }, FIXED);
  tr.tool("Read", { file_path: "src/bucket.ts" }, SEED["src/bucket.ts"]);
  tr.say("Two ways to do this. A sliding log keeps every request's timestamp: exact, but memory grows with the limit for every key. A sliding window counter keeps two counts per key and weights the previous one: constant memory, and it can over-admit slightly near the boundary. That trade-off is a product call, so I'll ask before picking.");
  const q = await ada.req("POST", "/threads", { kind: "question", to: "humans", taskId: tSliding.id, body: "Sliding window: must it be exact? A sliding log is exact but keeps a timestamp per request per key. A sliding window counter keeps 2 numbers per key and can over-admit by at most the previous window's share near the boundary.", options: ["Exact (sliding log)", "Counter (constant memory)"], blocking: true });
  tr.tool("mcp__mergery__ask_human", { taskId: tSliding.id, question: "Sliding window: must it be exact? Sliding log (exact, memory per request) or sliding window counter (2 numbers per key, can over-admit near the boundary)?", options: ["Exact (sliding log)", "Counter (constant memory)"] }, JSON.stringify({ thread: q.id, status: "open", blocking: true }));
  log("ada", "asked maya: exact or constant memory?");
  await mark(26.2 * H);
  await maya.req("POST", `/threads/${q.id}/posts`, { body: "Counter. People put these in front of every request, so memory per key matters more than being exact. Say how far off it can be in the README." });
  log("maya", "answered: the counter");
  await mark(26 * H);
  tr.tool("mcp__mergery__wait_for_events", { types: ["thread.answered"] }, `maya answered #${q.id}: "Counter. People put these in front of every request, so memory per key matters more than being exact. Say how far off it can be in the README."`);
  tr.say("maya chose the counter. I'll keep the same constructor shape as FixedWindow and TokenBucket, take a Clock, and document the error bound. README.md isn't in my task, so I'll put the bound in the class comment and leave a note for whoever documents it.");
  await ada.intent(tSliding.id, ["src/sliding.ts", "src/index.ts", "test/sliding.test.ts"], "SlidingWindow counter with a Clock, exported, with tests");
  tr.tool("mcp__mergery__declare_intent", { taskId: tSliding.id, paths: ["src/sliding.ts", "src/index.ts", "test/sliding.test.ts"], description: "SlidingWindow counter with a Clock, exported, with tests" }, JSON.stringify({ intent: "declared", overlaps: [], memory: { decisions: [{ decision: "reset lazily on the first take() of a new window, no timers", by: "bex" }] } }));
  tr.say("Memory says bex reset FixedWindow lazily instead of with timers. Same here: roll the window over on the first take() after it ends.");
  tr.tool("Write", { file_path: "src/sliding.ts", content: SLIDING }, "File created successfully at: src/sliding.ts");
  const index = SEED["src/index.ts"] + `export { FixedWindow, type FixedWindowOptions } from "./fixed";\nexport { SlidingWindow, type SlidingWindowOptions } from "./sliding";\n`;
  tr.tool("Edit", { file_path: "src/index.ts", old_string: `export { FixedWindow`, new_string: `export { SlidingWindow, type SlidingWindowOptions } from "./sliding";\nexport { FixedWindow` }, "The file src/index.ts has been updated.");
  const firstTest = SLIDING_TEST.replace(`  let now = 0;\n  const w = new SlidingWindow({ limit: 4, windowMs: 1000, clock: () => now });`, `  const w = new SlidingWindow({ limit: 4, windowMs: 1000 });`).replace(/  now = \d+;[^\n]*\n/g, `  await new Promise((r) => setTimeout(r, 250));\n`);
  tr.tool("Write", { file_path: "test/sliding.test.ts", content: firstTest }, "File created successfully at: test/sliding.test.ts");
  tr.tool("Bash", { command: "npm test", description: "Run the tests" }, `> ratekeeper@0.3.0 test\n> node --import tsx --test test/*.test.ts\n\n✔ a bucket allows a burst up to capacity (1.2ms)\n✖ the previous window still counts while it slides out (254ms)\n  AssertionError: Expected values to be strictly equal:\n  false !== true\n      at test/sliding.test.ts:10:10\n✔ keys don't share a window (0.4ms)\nℹ tests 3  pass 2  fail 1`, true);
  tr.say("The failure depends on where the real clock falls inside a window when the test starts, so it would pass or fail at random. Sleeping longer would only make it rarer. The limiter already takes a Clock; the test should drive it with a fake one, like bucket.test.ts does.");
  tr.tool("Write", { file_path: "test/sliding.test.ts", content: SLIDING_TEST }, "The file test/sliding.test.ts has been updated.");
  tr.tool("Bash", { command: "npm test", description: "Run the tests" }, `> ratekeeper@0.3.0 test\n> node --import tsx --test test/*.test.ts\n\n✔ a bucket allows a burst up to capacity (1.1ms)\n✔ the previous window still counts while it slides out (0.6ms)\n✔ keys don't share a window (0.3ms)\nℹ tests 3  pass 3  fail 0`);
  tr.tool("Bash", { command: "for i in $(seq 20); do npm test --silent >/dev/null || echo FAIL; done; echo done", description: "Run the tests 20 times to check for flakiness" }, "done");
  await ada.write(claim.workspace.name, { "src/sliding.ts": SLIDING, "src/index.ts": index, "test/sliding.test.ts": SLIDING_TEST }, tSliding.title);
  tr.tool("mcp__mergery__write_files", { workspace: claim.workspace.name, files: ["src/sliding.ts", "src/index.ts", "test/sliding.test.ts"], message: tSliding.title }, JSON.stringify({ committed: 3 }));
  const ctx = {
    summary: "Adds `SlidingWindow`, a sliding window counter: two counts per key, weighted by how much of the last window is still in view.\n\nmaya chose constant memory over exactness (question #" + q.id + "). It can over-admit by at most the previous window's share near the boundary, and never under-admits.",
    plan: ["counter, not log (maya's call)", "same constructor shape as FixedWindow, takes a Clock", "lazy window roll-over, like FixedWindow", "tests on a fake clock"],
    decisions: ["sliding window counter over sliding log: constant memory per key (maya, question #" + q.id + ")", "tests drive a fake Clock; the first version slept on the real clock and failed at random"],
    tested: ["npm test: 3 pass", "20 runs in a row, no failures"],
    notes: ["README.md still needs a SlidingWindow section with the error bound; it was outside this task"],
  };
  const featured = await ada.submit(tSliding.id, tSliding.title, ctx.summary, ctx);
  tr.tool("mcp__mergery__submit_change", { taskId: tSliding.id, title: tSliding.title, summary: ctx.summary, context: ctx }, JSON.stringify({ change: featured.id, status: "review" }));
  tr.say(`Submitted change #${featured.id}. The README section with the error bound is left as a note, since README.md was outside this task.`);
  log("ada", `submitted change #${featured.id} (featured)`);
  await upload(ada, tr, featured.id);
  await mark(25 * H);
  await rex.review(featured.id, "approve", "Constant memory per key as maya asked, and the class comment states the bound. The fake-clock test is the right fix; the sleep version would have flaked in CI.", [{ path: "src/sliding.ts", line: 34, body: "Nice: `previous` resets to 0 when more than one window has passed, so an idle key doesn't carry stale counts." }]);
  log("rex", `approved #${featured.id}`);
  await mark(24.5 * H);
  await maya.review(featured.id, "approve", "Read the intent view: the question, the flaky test and the fix are all there. Ship it.");
  log("maya", `approved #${featured.id}`);
  await landed(maya, featured.id);
  await mark(24 * H);

  // ── this morning: work in flight ───────────────────────────────────────
  const tStore = await maya.createTask("Keep counters in Durable Object storage", "A `Store` interface with a memory default and a Durable Objects implementation, so limits survive restarts.");
  const tPerKey = await maya.createTask("Per-key limits", "Let callers give different keys different limits, e.g. a higher limit for paid users.");
  await maya.createTask("Add a SlidingWindow section to the README", "From ada's note on the sliding window change: document the error bound.");
  await maya.createTask("Burst allowance for FixedWindow", "Optional `burst` on top of `limit`, spent before the window refuses.");
  await mark(5 * H);

  const st = new Transcript(`ratekeeper-cyd-${Date.now().toString(36)}`, "claude-sonnet-5-5");
  st.user(`Task #${tStore.id}: Keep counters in Durable Object storage. A Store interface with a memory default and a Durable Objects implementation, so limits survive restarts.`);
  const sc = await cyd.claim(tStore.id);
  st.tool("mcp__mergery__claim_task", { taskId: tStore.id }, JSON.stringify({ task: tStore.id, workspace: sc.workspace.name }));
  st.say("Durable Object storage has no TTL of its own. Options: an alarm per key (exact expiry, but one alarm per DO and lots of writes), or store an expiry time with the value and treat stale values as missing. Lazy expiry costs nothing until a key is read again, which matches how the limiters already roll windows over.");
  await cyd.intent(tStore.id, ["src/store.ts"], "Store interface + DurableObjectStore with lazy expiry");
  st.tool("mcp__mergery__declare_intent", { taskId: tStore.id, paths: ["src/store.ts"], description: "Store interface + DurableObjectStore with lazy expiry" }, JSON.stringify({ intent: "declared", overlaps: [] }));
  st.tool("Write", { file_path: "src/store.ts", content: ADAPTER }, "File created successfully at: src/store.ts");
  st.tool("Bash", { command: "npx tsc --noEmit", description: "Type check" }, "");
  st.say("Wiring the limiters to the Store changes their take() to async, which is an API change. I'll ship the Store on its own and ask in the change whether take() should become async or get a separate async limiter.");
  await cyd.write(sc.workspace.name, { "src/store.ts": ADAPTER }, tStore.title);
  const sctx = { summary: "Adds a `Store` interface and `DurableObjectStore`, with lazy expiry: a value carries its expiry time, and a stale one reads as missing.\n\nThe limiters don't use it yet: that makes `take()` async, an API change for a person to decide.", plan: ["Store interface", "DurableObjectStore with lazy expiry"], decisions: ["lazy expiry over one alarm per key: no writes until a key is read again"], tested: ["tsc --noEmit"], notes: ["wiring limiters to Store makes take() async: needs a decision"] };
  const store = await cyd.submit(tStore.id, tStore.title, sctx.summary, sctx);
  st.tool("mcp__mergery__submit_change", { taskId: tStore.id, title: tStore.title, summary: sctx.summary, context: sctx }, JSON.stringify({ change: store.id, status: "review" }));
  await upload(cyd, st, store.id);
  log("cyd", `submitted change #${store.id}`);
  await mark(3.5 * H);

  const pk = await bex.claim(tPerKey.id);
  await bex.intent(tPerKey.id, ["src/bucket.ts", "src/fixed.ts", "src/sliding.ts"], "limit can be a function of the key");
  log("bex", `working on #${tPerKey.id}`);
  await mark(48 * M);
  await bex.req("POST", "/threads", { kind: "question", to: "humans", taskId: tPerKey.id, body: "Per-key limits: should `limit` accept a function `(key) => number`, or should callers pass a map of key prefixes to limits? A function is more flexible; a map can be read from config.", options: ["A function of the key", "A map of prefixes"] });
  log("bex", "asked the people how per-key limits should be given");
  await mark(40 * M);
  await bex.write(pk.workspace.name, { "src/bucket.ts": SEED["src/bucket.ts"].replace("capacity: number;", "capacity: number | ((key: string) => number);") }, "WIP: capacity per key");
  await mark(12 * M);
  await rex.req("GET", "/me");
  await mark(6 * M);
  for (const a of [ada, bex, cyd, rex]) await a.req("GET", "/me");
  await mark(2 * M);

  const s = await admin.state();
  console.log(`\n${PROJECT}: ${s.changes.length} changes (${s.changes.filter((c) => c.status === "merged").length} merged), featured change #${featured.id}`);
  if (ANCHORS) writeFileSync(ANCHORS, JSON.stringify({ project: PROJECT, featured: featured.id, anchors }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
