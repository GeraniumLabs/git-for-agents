import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DELIVERABLE_FORMATS,
  DELIVERABLE_LIMITS,
  DeliverableValidationError,
  SANDBOX_CSP,
  TASK_KINDS,
  canTransitionDeliverable,
  parseTaskKind,
  validateDeliverableInput,
  withInlineCsp,
} from "../src/deliverables";

test("constants expose expected task kinds, formats, and limits", () => {
  assert.deepEqual(TASK_KINDS, ["code", "deliverable"]);
  assert.deepEqual(DELIVERABLE_FORMATS, ["markdown", "html"]);
  assert.equal(DELIVERABLE_LIMITS.title, 160);
  assert.equal(DELIVERABLE_LIMITS.body, 100_000);
  assert.equal(DELIVERABLE_LIMITS.html, 250_000);
  assert.equal(DELIVERABLE_LIMITS.feedback, 16_000);
  assert.equal(DELIVERABLE_LIMITS.links, 20);
  assert.equal(DELIVERABLE_LIMITS.checklist, 50);
});

test("SANDBOX_CSP allows isolated scripts and forbids dangerous sandbox tokens", () => {
  assert.match(SANDBOX_CSP, /\bsandbox allow-scripts\b/);
  assert.match(SANDBOX_CSP, /default-src 'none'/);
  assert.match(SANDBOX_CSP, /connect-src 'none'/);
  assert.match(SANDBOX_CSP, /form-action 'none'/);
  assert.doesNotMatch(SANDBOX_CSP, /allow-same-origin/);
  assert.doesNotMatch(SANDBOX_CSP, /allow-top-navigation/);
  assert.doesNotMatch(SANDBOX_CSP, /allow-forms/);
  assert.doesNotMatch(SANDBOX_CSP, /allow-popups-to-escape-sandbox/);
});

test("parseTaskKind defaults to code and rejects unknown values", () => {
  assert.equal(parseTaskKind(undefined), "code");
  assert.equal(parseTaskKind(null), "code");
  assert.equal(parseTaskKind(""), "code");
  assert.equal(parseTaskKind("code"), "code");
  assert.equal(parseTaskKind("deliverable"), "deliverable");
  assert.throws(() => parseTaskKind("unknown"), DeliverableValidationError);
});

test("validateDeliverableInput accepts valid markdown deliverable", () => {
  const out = validateDeliverableInput({
    title: "Q4 latency audit",
    body: "## Summary\nAll good.",
    links: [{ label: "RFC", url: "https://example.com/rfc" }],
    checklist: [{ item: "Reviewed p95", done: true, note: "Looks fine" }],
    context: { scope: "audit" },
    attachmentIds: [12, 12, 13],
  });
  assert.equal(out.format, "markdown");
  assert.equal(out.html, null);
  assert.equal(out.surfaceAttachmentId, null);
  assert.deepEqual(out.links, [{ label: "RFC", url: "https://example.com/rfc" }]);
  assert.deepEqual(out.checklist, [{ item: "Reviewed p95", done: true, note: "Looks fine" }]);
  assert.deepEqual(out.attachmentIds, [12, 13]);
});

test("validateDeliverableInput accepts valid inline html and surface attachment", () => {
  const inline = validateDeliverableInput({
    title: "Interactive report",
    format: "html",
    body: "Executive summary",
    html: "<!doctype html><html><head></head><body><h1>Hi</h1></body></html>",
  });
  assert.equal(inline.format, "html");
  assert.equal(inline.surfaceAttachmentId, null);
  assert.ok(inline.html?.includes("<h1>Hi</h1>"));

  const att = validateDeliverableInput({
    title: "Large bundle",
    format: "html",
    body: "Executive summary",
    surfaceAttachmentId: 42,
  });
  assert.equal(att.format, "html");
  assert.equal(att.html, null);
  assert.equal(att.surfaceAttachmentId, 42);
});

test("validateDeliverableInput enforces html/surfaceAttachmentId mutual exclusion and format rules", () => {
  assert.throws(
    () => validateDeliverableInput({
      title: "Both set",
      format: "html",
      body: "Summary",
      html: "<h1>x</h1>",
      surfaceAttachmentId: 42,
    }),
    /mutually exclusive/i,
  );
  assert.throws(
    () => validateDeliverableInput({
      title: "Neither set",
      format: "html",
      body: "Summary",
    }),
    /requires either html or surfaceAttachmentId/i,
  );
  assert.throws(
    () => validateDeliverableInput({
      title: "Markdown with html",
      format: "markdown",
      body: "Summary",
      html: "<h1>x</h1>",
    }),
    /only allowed when format is 'html'/i,
  );
});

test("validateDeliverableInput enforces payload caps and rejects unsafe link schemes", () => {
  assert.throws(
    () => validateDeliverableInput({ title: "x".repeat(DELIVERABLE_LIMITS.title + 1), body: "ok" }),
    /title exceeds/i,
  );
  assert.throws(
    () => validateDeliverableInput({ title: "ok", body: "b".repeat(DELIVERABLE_LIMITS.body + 1) }),
    /body exceeds/i,
  );
  assert.throws(
    () => validateDeliverableInput({
      title: "ok",
      format: "html",
      body: "ok",
      html: "h".repeat(DELIVERABLE_LIMITS.html + 1),
    }),
    /html exceeds/i,
  );

  for (const url of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)"]) {
    assert.throws(
      () => validateDeliverableInput({ title: "ok", body: "ok", links: [{ label: "bad", url }] }),
      /http:\/\/ or https:\/\//i,
    );
  }

  assert.throws(
    () => validateDeliverableInput({
      title: "ok",
      body: "ok",
      links: Array.from({ length: DELIVERABLE_LIMITS.links + 1 }, (_, i) => ({ label: `l${i}`, url: `https://example.com/${i}` })),
    }),
    /links exceeds/i,
  );

  assert.throws(
    () => validateDeliverableInput({
      title: "ok",
      body: "ok",
      checklist: Array.from({ length: DELIVERABLE_LIMITS.checklist + 1 }, (_, i) => ({ item: `i${i}`, done: false })),
    }),
    /checklist exceeds/i,
  );
});

test("withInlineCsp injects meta CSP into head, after doctype, or prepends", () => {
  const withHead = withInlineCsp("<!doctype html><html><head><title>T</title></head><body>Hi</body></html>");
  assert.match(withHead, /<head><meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]+"><title>T<\/title>/i);

  const doctypeOnly = withInlineCsp("<!doctype html><h1>Hi</h1>");
  assert.match(doctypeOnly, /^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]+"><h1>Hi<\/h1>/i);

  const fragment = withInlineCsp("<div>Hi</div>");
  assert.match(fragment, /^<meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]+"><div>Hi<\/div>/i);
});

test("canTransitionDeliverable allows valid transitions and blocks terminal exits", () => {
  assert.equal(canTransitionDeliverable("open", "claimed"), true);
  assert.equal(canTransitionDeliverable("claimed", "awaiting_review"), true);
  assert.equal(canTransitionDeliverable("awaiting_review", "done"), true);
  assert.equal(canTransitionDeliverable("awaiting_review", "revision_requested"), true);
  assert.equal(canTransitionDeliverable("awaiting_review", "awaiting_review"), true);
  assert.equal(canTransitionDeliverable("revision_requested", "claimed"), true);
  assert.equal(canTransitionDeliverable("revision_requested", "awaiting_review"), true);
  assert.equal(canTransitionDeliverable("revision_requested", "open"), true);

  assert.equal(canTransitionDeliverable("open", "done"), false);
  assert.equal(canTransitionDeliverable("done", "open"), false);
  assert.equal(canTransitionDeliverable("done", "claimed"), false);
  assert.equal(canTransitionDeliverable("closed", "claimed"), false);
});

test("a deliverable waiting for a person is its own Needs-a-person item, new per revision", async () => {
  const { itemKey, itemText, itemScope } = await import("../src/standin");
  const { mailAction } = await import("../src/email");
  const item = { kind: "deliverable", task: 78, title: "Write the launch post", revision: 2, agent: "a1", since: 1 };
  assert.equal(itemKey(item), "deliverable:78:2");
  assert.notEqual(itemKey({ ...item, revision: 3 }), itemKey(item));
  assert.equal(itemText(item, (id) => (id === "a1" ? "writer" : null)), 'writer sent task #78 "Write the launch post" (revision 2) for a person to approve or send back');
  // A stand-in acts on one only with the approve_deliverables right (off unless the person grants it).
  assert.equal(itemScope(item), "approve_deliverables");
  const action = mailAction({ id: "x", kind: "deliverable", text: "", url: "https://mergery.dev/?project=p#task/78", detail: item }, "p", "https://mergery.dev");
  assert.deepEqual(action, { label: "Review", url: "https://mergery.dev/?project=p#task/78" });
});

test("promoteTo keeps an approved deliverable as a note or a decision, defaulting to its title and body", async () => {
  const { parsePromoteTo, promoteDefaultText, PROMOTE_TEXT_LIMIT } = await import("../src/deliverables");
  const d = { title: "Pricing research", body: "Teams pay   per seat.\nUsage pricing confuses buyers." };
  assert.equal(parsePromoteTo(undefined, d), null);
  assert.equal(parsePromoteTo(null, d), null);
  assert.deepEqual(parsePromoteTo({ kind: "note" }, d), { kind: "note", noteKind: "fact", text: "Pricing research: Teams pay per seat. Usage pricing confuses buyers.", paths: [] });
  assert.deepEqual(parsePromoteTo("decision", d), { kind: "decision", question: "Pricing research", decision: "Pricing research: Teams pay per seat. Usage pricing confuses buyers.", paths: [] });
  assert.deepEqual(parsePromoteTo({ kind: "Note", noteKind: "convention", text: " Price per seat ", paths: ["public/pricing.html", " "] }, d),
    { kind: "note", noteKind: "convention", text: "Price per seat", paths: ["public/pricing.html"] });
  assert.deepEqual(parsePromoteTo({ kind: "decision", question: "How do we price?", text: "Per seat" }, d), { kind: "decision", question: "How do we price?", decision: "Per seat", paths: [] });
  assert.throws(() => parsePromoteTo({ kind: "memo" }, d), /kind must be 'note' or 'decision'/);
  assert.throws(() => parsePromoteTo({ kind: "note", noteKind: "rumor" }, d), /noteKind must be one of/);
  assert.throws(() => parsePromoteTo({ kind: "note", paths: "src" }, d), /paths must be a list/);
  assert.throws(() => parsePromoteTo({ kind: "note", text: "x".repeat(PROMOTE_TEXT_LIMIT + 1) }, d), /one statement/);
  assert.throws(() => parsePromoteTo([1], d), /promoteTo must be an object/);
  // A long body is cut to fit one note, title first.
  const long = promoteDefaultText({ title: "T", body: "word ".repeat(1000) });
  assert.ok(long.length <= PROMOTE_TEXT_LIMIT && long.startsWith("T: word") && long.endsWith("…"));
});

test("approving a deliverable through a stand-in takes the approve_deliverables right, and nothing else gives it", async () => {
  const { scopeFor, SCOPES } = await import("../src/standin");
  assert.ok("approve_deliverables" in SCOPES);
  assert.equal(scopeFor("POST", ["tasks", "7", "deliverables", "review"]), "approve_deliverables");
  assert.equal(scopeFor("POST", ["tasks", "7", "deliverables", "2", "review"]), "approve_deliverables");
  // Handing one in is an agent's job, never a stand-in's.
  assert.equal(scopeFor("POST", ["tasks", "7", "deliverables"]), null);
  assert.equal(scopeFor("POST", ["tasks", "7", "deliverables", "2", "surface"]), null);
});

test("a deliverable sent back reaches the agent's person's stand-ins as news, once per revision", async () => {
  const { revisionNotice } = await import("../src/standin");
  const names: Record<string, string> = { a1: "writer", p1: "jonathan" };
  const n = revisionNotice({ task: 9, title: "Launch post", revision: 2, agent: "a1", reviewer: "p1", feedback: "Shorter,\n  please.", at: 5 }, (id) => (id ? names[id] ?? null : null), "https://m/?project=p#task/9");
  assert.equal(n.key, "deliverable_returned:9:2");
  assert.equal(n.kind, "deliverable_returned");
  assert.equal(n.youCan, null);
  assert.equal(n.new, true);
  assert.equal(n.text, 'jonathan sent task #9 "Launch post" (revision 2) back to writer: Shorter, please.');
  const big = revisionNotice({ task: 9, title: "t", revision: 3, agent: "a1", reviewer: "p1", feedback: "x".repeat(500), at: 5 }, () => null, "u");
  assert.ok(big.text.endsWith("…") && big.text.length < 400);
  assert.notEqual(big.id, n.id);
});

test("the coordinator wires promotion, the stand-in notice and deliverable metrics", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/coordinator.ts", import.meta.url), "utf8");
  // Promotion is read before anything is written, and only goes with an approval.
  const review = src.slice(src.indexOf("private reviewDeliverable("), src.indexOf("private tellRevisionRequested("));
  assert.ok(review.indexOf("parsePromoteTo(") < review.indexOf("INSERT INTO deliverable_reviews"));
  assert.match(review, /promoteTo goes with an approval/);
  assert.match(review, /UPDATE deliverable_reviews SET promoted_note_id = \?, promoted_decision_id = \?/);
  assert.match(review, /this\.tellRevisionRequested\(/);
  // A submitted deliverable wakes stand-in webhooks and email at once, like other Needs a person events.
  assert.match(src, /const NEEDS_PERSON = new Set\(\[[^\]]*"deliverable\.submitted"/);
  assert.match(src, /deliverables: \{ \.\.\.deliverables, \.\.\.deliverableRates\(deliverables\) \}/);
  assert.match(src, /return \{ days, from, agents, models, deliverables \};/);
});
