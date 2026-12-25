import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isLowSignalFile,
  mergeReviewResults,
  numberPatch,
  packPatchChunks,
  parseReview,
  reviewPrompt,
  splitPatchByFile,
  workersAiJson,
  reviewChange,
  WORKERS_AI_FALLBACK_LABEL,
  WORKERS_AI_FALLBACK_MODEL,
  WORKERS_AI_REVIEW_MODEL,
} from "../src/reviewer";

const input = { title: "Trim titles", summary: "", task: { title: "Trim titles", description: "Strip spaces" }, intent: "trim (src/db.js)", files: ["src/db.js"], patch: "x".repeat(100), brief: [], project: "p" };

test("comments on files the change doesn't touch are dropped, and a/ b/ prefixes are stripped", () => {
  const r = parseReview({ verdict: "comment", summary: "s", comments: [{ path: "b/src/db.js", line: 3, body: "hm", blocking: false }, { path: "other.js", line: 1, body: "no", blocking: false }] }, ["src/db.js"], false, "m");
  assert.ok(r.ok);
  assert.deepEqual(r.comments, [{ path: "src/db.js", line: 3, body: "hm", blocking: false }]);
});

test("a blocking comment makes it a request for changes; a truncated diff is never approved", () => {
  const blocking = parseReview({ verdict: "approve", summary: "", comments: [{ path: "src/db.js", line: 0, body: "bug", blocking: true }] }, ["src/db.js"], false, "m");
  assert.ok(blocking.ok && blocking.verdict === "request_changes");
  assert.equal(blocking.ok && blocking.comments[0].line, undefined, "line 0 means the whole file");
  const cut = parseReview({ verdict: "approve", summary: "", comments: [] }, ["src/db.js"], true, "m");
  assert.ok(cut.ok && cut.verdict === "comment");
});

test("no verdict is a failure, not an approval", () => {
  assert.equal(parseReview({ summary: "looks fine" }, [], false, "m").ok, false);
  assert.equal(parseReview(null, [], false, "m").ok, false);
});

test("the prompt carries the task and says when the diff is cut off", () => {
  const p = reviewPrompt(input, 10);
  assert.match(p, /Strip spaces/);
  assert.match(p, /cut off, so don't approve/);
  assert.doesNotMatch(reviewPrompt(input, 1000), /truncated/);
});

test("diff lines carry their line number in the new file; removed lines don't", () => {
  const patch = ["diff --git a/f.js b/f.js", "--- a/f.js", "+++ b/f.js", "@@ -3,3 +3,3 @@", " keep", "-old", "+new", " tail"].join("\n");
  assert.deepEqual(numberPatch(patch).split("\n").slice(4), ["    3  keep", "      -old", "    4 +new", "    5  tail"]);
});

test("a summary that only repeats the verdict is replaced with a sentence", () => {
  const r = parseReview({ verdict: "approve", summary: "approve", comments: [] }, [], false, "m");
  assert.ok(r.ok && r.body === "Looks right for the task; approving.");
});

test("a request for changes with nothing blocking is only a comment", () => {
  const r = parseReview({ verdict: "request_changes", summary: "various improvements", comments: [{ path: "src/db.js", line: 2, body: "maybe", blocking: false }] }, ["src/db.js"], false, "m");
  assert.ok(r.ok && r.verdict === "comment");
});

test("splitPatchByFile splits multi-file diffs and falls back when there is no header", () => {
  const multi = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    "-c",
    "+d",
  ].join("\n");
  const files = splitPatchByFile(multi);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, "src/a.ts");
  assert.match(files[0].text, /\+b/);
  assert.equal(files[1].path, "src/b.ts");
  assert.match(files[1].text, /\+d/);

  assert.deepEqual(splitPatchByFile("raw diff text"), [{ path: "", text: "raw diff text" }]);
  assert.deepEqual(splitPatchByFile(""), []);
});

test("isLowSignalFile identifies lockfiles, minified assets, and source maps", () => {
  for (const p of [
    "package-lock.json",
    "web/package-lock.json",
    "Cargo.lock",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "poetry.lock",
    "dist/app.min.js",
    "styles/site.min.css",
    "dist/app.js.map",
  ]) {
    assert.equal(isLowSignalFile(p), true, `expected ${p} to be low-signal`);
  }
  for (const p of ["src/reviewer.ts", "package.json", "cli/src/main.rs", "app.js", "styles.css"]) {
    assert.equal(isLowSignalFile(p), false, `expected ${p} to be normal`);
  }
});

test("packPatchChunks packs whole files, skips low-signal files, and flags oversized single files", () => {
  const fileA = "diff --git a/src/a.ts b/src/a.ts\n" + "a".repeat(30);
  const lock = "diff --git a/package-lock.json b/package-lock.json\n" + "l".repeat(200);
  const fileB = "diff --git a/src/b.ts b/src/b.ts\n" + "b".repeat(30);
  const packed = packPatchChunks([fileA, lock, fileB].join("\n"), 80);
  assert.deepEqual(packed.skipped, ["package-lock.json"]);
  assert.deepEqual(packed.truncatedFiles, []);
  assert.equal(packed.chunks.length, 2);
  assert.match(packed.chunks[0], /src\/a\.ts/);
  assert.doesNotMatch(packed.chunks[0], /src\/b\.ts/);
  assert.match(packed.chunks[1], /src\/b\.ts/);

  const huge = "diff --git a/src/big.ts b/src/big.ts\n" + "x".repeat(200);
  const packedHuge = packPatchChunks([fileA, huge].join("\n"), 100);
  assert.deepEqual(packedHuge.truncatedFiles, ["src/big.ts"]);
  assert.equal(packedHuge.chunks.length, 2);
  assert.match(packedHuge.chunks[1], /diff for src\/big\.ts is cut off here/);
});

test("mergeReviewResults combines verdicts, deduplicates comments, and caps at 20", () => {
  const approve1 = { ok: true as const, verdict: "approve" as const, body: "Chunk 1 ok.", comments: [], model: "m" };
  const approve2 = { ok: true as const, verdict: "approve" as const, body: "Chunk 2 ok.", comments: [], model: "m" };
  const comment = { ok: true as const, verdict: "comment" as const, body: "Unsure on chunk 2.", comments: [{ path: "a.ts", line: 1, body: "check", blocking: false }], model: "m" };
  const reqChanges = { ok: true as const, verdict: "request_changes" as const, body: "Bug in chunk 2.", comments: [{ path: "a.ts", line: 1, body: "check", blocking: true }], model: "m" };

  const allOk = mergeReviewResults([approve1, approve2], 2);
  assert.ok(allOk.ok && allOk.verdict === "approve");
  assert.equal(allOk.body, "Chunk 1 ok.\n\nChunk 2 ok.");

  const withComment = mergeReviewResults([approve1, comment], 2);
  assert.ok(withComment.ok && withComment.verdict === "comment");

  const withReq = mergeReviewResults([approve1, reqChanges], 2);
  assert.ok(withReq.ok && withReq.verdict === "request_changes");

  const missingChunk = mergeReviewResults([approve1], 2);
  assert.ok(missingChunk.ok && missingChunk.verdict === "comment");

  const deduped = mergeReviewResults([comment, reqChanges], 2);
  assert.ok(deduped.ok && deduped.comments.length === 1 && deduped.comments[0].blocking === true);

  const manyComments = Array.from({ length: 25 }, (_, i) => ({ path: "a.ts", line: i + 1, body: `c${i}`, blocking: false }));
  const capped = mergeReviewResults([{ ok: true, verdict: "comment", body: "many", comments: manyComments, model: "m" }], 1);
  assert.ok(capped.ok && capped.comments.length === 20);
});

test("reviewPrompt notes skipped low-signal files without marking the diff truncated", () => {
  const p = reviewPrompt(input, 1000, { skipped: ["package-lock.json"], preChunked: true });
  assert.match(p, /Skipped low-signal files.*package-lock\.json/);
  assert.doesNotMatch(p, /cut off, so don't approve/);
});

test("workersAiJson reads Llama's response and GLM's chat.completion shape", () => {
  assert.deepEqual(workersAiJson({ response: { verdict: "approve" } }), { verdict: "approve" });
  assert.deepEqual(workersAiJson({ response: '{"verdict":"comment"}' }), { verdict: "comment" });
  const glm = { object: "chat.completion", choices: [{ message: { role: "assistant", content: '```json\n{"verdict":"request_changes"}\n```', reasoning: "long thoughts" } }] };
  assert.deepEqual(workersAiJson(glm), { verdict: "request_changes" });
  // Reasoning used up every token: no answer is an error, not an empty review.
  assert.throws(() => workersAiJson({ choices: [{ message: { content: "" } }] }), SyntaxError);
});

test("the Workers AI call wraps the schema with a name and asks GLM for low reasoning effort", async () => {
  let sent: any;
  const ai = { run: async (_m: string, body: any) => { sent = body; return { choices: [{ finish_reason: "stop", message: { content: '{"verdict":"approve","summary":"Fine.","comments":[]}' } }] }; } } as any;
  const r = await reviewChange({ kind: "workers-ai", ai }, input);
  assert.ok(r.ok && r.verdict === "approve");
  assert.equal(sent.response_format.type, "json_schema");
  assert.equal(sent.response_format.json_schema.name, "review");
  assert.deepEqual(sent.response_format.json_schema.schema.required, ["verdict", "summary", "comments"]);
  // GLM's levels are low, high and max; "medium" silently means max.
  assert.equal(sent.reasoning_effort, "low");
  assert.equal(sent.max_tokens, undefined);
  assert.ok(sent.max_completion_tokens >= 8000);
});

test("a GLM answer cut off by the token budget says so, rather than 'empty answer'", async () => {
  const ai = { run: async () => ({ choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "…" } }], usage: { completion_tokens: 16000 } }) } as any;
  const r = await reviewChange({ kind: "workers-ai", ai }, input);
  assert.ok(!r.ok);
  assert.match(r.reason, /ran out of room/);
  assert.match(r.reason, /16000 tokens/);
});

test("an empty Workers AI answer is tried again, then on a second model, before the review gives up", async () => {
  const calls: string[] = [];
  const answers = [() => { throw new Error("empty answer"); }, () => ({ choices: [{ message: { content: "" } }] })];
  const ai = { run: async (model: string, body: any) => {
    calls.push(`${model}${body.reasoning_effort ? ":" + body.reasoning_effort : ""}`);
    const next = answers.shift();
    if (next) return next();
    return { choices: [{ finish_reason: "stop", message: { content: '{"verdict":"approve","summary":"Fine.","comments":[]}' } }] };
  } } as any;
  const r = await reviewChange({ kind: "workers-ai", ai }, input);
  assert.ok(r.ok && r.verdict === "approve", JSON.stringify(r));
  assert.equal(r.ok && r.model, WORKERS_AI_FALLBACK_LABEL);
  assert.deepEqual(calls, [`${WORKERS_AI_REVIEW_MODEL}:low`, `${WORKERS_AI_REVIEW_MODEL}:low`, WORKERS_AI_FALLBACK_MODEL]);
});

test("GLM running out of room isn't retried on GLM; the second model gets one try", async () => {
  const calls: string[] = [];
  const ai = { run: async (model: string) => { calls.push(model); return { choices: [{ finish_reason: "length", message: { content: "" } }], usage: { completion_tokens: 16000 } }; } } as any;
  const r = await reviewChange({ kind: "workers-ai", ai }, input);
  assert.ok(!r.ok);
  assert.deepEqual(calls, [WORKERS_AI_REVIEW_MODEL, WORKERS_AI_FALLBACK_MODEL]);
});

test("the prompt explains the brief's signals and shows failing check output", () => {
  const p = reviewPrompt({ ...input, brief: ["Checks fail"], checks: { command: "npm test", failed: "not ok 3 - trims titles" } }, 1000);
  assert.match(p, /heuristics, not findings/);
  assert.match(p, /`npm test` runs on the change merged with main/);
  assert.match(p, /not ok 3 - trims titles/);
  assert.doesNotMatch(reviewPrompt(input, 1000), /Checks:/);
});

test("Mergery's own patches (no diff --git line) split per file, and a removed '-- ' line doesn't start one", async () => {
  const { unifiedDiff } = await import("../src/gitcore");
  const patch = unifiedDiff(".gitignore", "node_modules\n", "node_modules\ndist\n")
    + unifiedDiff("notes.md", "-- a\nb\n", "b\n")
    + unifiedDiff("src/new.ts", null, "export const x = 1;\n");
  const files = splitPatchByFile(patch);
  assert.deepEqual(files.map((f) => f.path), [".gitignore", "notes.md", "src/new.ts"]);
  assert.equal(files.map((f) => f.text).join(""), patch);
  assert.match(files[1].text, /^--- a\/notes\.md\n\+\+\+ b\/notes\.md\n@@ .*\n--- a\n/);
});

test("a binary file is one line in the diff, and the code after it still reaches the reviewer", async () => {
  const { unifiedDiff, isBinaryText } = await import("../src/gitcore");
  // A PNG as Mergery reads it: decoded as UTF-8, NULs and replacement characters.
  const png = new TextDecoder().decode(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, ...Array.from({ length: 300_000 }, (_, i) => (i * 37) % 256)]));
  assert.equal(isBinaryText(png), true);
  assert.equal(isBinaryText("plain text with one \uFFFD in it, " + "x".repeat(500)), false);
  const shot = unifiedDiff("docs/wall.png", null, png);
  assert.equal(shot, "--- /dev/null\n+++ b/docs/wall.png\nBinary files /dev/null and b/docs/wall.png differ\n");
  assert.equal(unifiedDiff("docs/wall.png", png, png), "");

  const patch = unifiedDiff(".gitignore", "a\n", "a\nb\n") + shot + unifiedDiff("src/wall.ts", null, "export const wall = 1;\n");
  const { chunks, truncatedFiles } = packPatchChunks(patch, 200_000);
  assert.equal(chunks.length, 1);
  assert.deepEqual(truncatedFiles, []);
  assert.match(chunks[0], /src\/wall\.ts/);
});

test("a patch saved with binary bytes in it shows the binary as a stub, not its bytes", async () => {
  const bytes = new TextDecoder().decode(new Uint8Array(Array.from({ length: 50_000 }, (_, i) => (i * 37) % 256)));
  const old = `--- /dev/null\n+++ b/shot.png\n@@ -0,0 +1,2 @@\n+${bytes}\n+\0\n--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+export {};\n`;
  const { chunks } = packPatchChunks(old, 10_000);
  assert.equal(chunks.length, 1);
  assert.match(chunks[0], /Binary file shot\.png changed \(not shown\)/);
  assert.match(chunks[0], /src\/a\.ts/);
});

test("a huge text file goes last, so it can't push the code out of the chunks", () => {
  const file = (p: string, n: number) => `--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${n} @@\n${"+line of data here\n".repeat(n)}`;
  const patch = file("data/big.json", 60_000) + file("src/a.ts", 5) + file("src/b.ts", 5);
  const { chunks, truncatedFiles } = packPatchChunks(patch, 200_000);
  assert.equal(chunks.length, 2);
  assert.match(chunks[0], /src\/a\.ts[\s\S]*src\/b\.ts/);
  assert.doesNotMatch(chunks[0], /big\.json/);
  assert.deepEqual(truncatedFiles, ["data/big.json"]);
});
