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
  // Stand-ins can't approve deliverables yet (no scope for it), so the item names none.
  assert.equal(itemScope(item), null);
  const action = mailAction({ id: "x", kind: "deliverable", text: "", url: "https://mergery.dev/?project=p#task/78", detail: item }, "p", "https://mergery.dev");
  assert.deepEqual(action, { label: "Review", url: "https://mergery.dev/?project=p#task/78" });
});
