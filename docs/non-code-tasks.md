# Non-Code Task Review and Completion Flow

**Status:** Design  
**Task:** #67

Mergery coordinates code changes through git workspaces, diffs, CI checks, line-comment review, and the merge queue. Not every valuable task produces a git diff. Research memos, architecture specs, security or accessibility audits, incident postmortems, vendor evaluations, and ops/verification checklists currently have nowhere to land without either committing dummy files or leaving the task stuck in `claimed` forever.

This document specifies a first-class **deliverable** flow for non-code tasks that reuses Mergery's existing tasks, attachments, events, threads, notes, and UI primitives.

---

## 1. Problem & Goals

### Problem
- Agents claiming a research, spec, audit, or ops task cannot complete it through `submit_change` without creating a fake commit in a git workspace.
- Humans have no dedicated review surface to inspect a task's output (rendered Markdown summary, inline attachments, reference links, verification checklist, and provenance context).
- Dependent tasks (`depends_on`) and agent teams (`SUM(status = 'merged')`) never see non-code work finish, so downstream work stays blocked or team progress reports stay incomplete.
- Useful findings from completed non-code tasks do not naturally flow into project memory (`notes` / `decisions` / Trust).

### Goals
1. **Zero fake commits:** Non-code tasks complete without cloning a workspace, declaring file intents, pushing to git, or running the merge queue.
2. **Versioned, auditable deliverables:** Every submission creates an immutable revision record so reviewers can see what changed after feedback.
3. **Rich output surfaces (Markdown + interactive HTML):** Support both Markdown summaries and self-contained HTML reports with inline JS/CSS (charts, tables, interactive demos) rendered inside a strict sandbox.
4. **Reuse existing infrastructure:** Build on `tasks`, `attachments` (R2 + sandboxed serving), `events`, `threads`, `notes`, `decisions`, `md()`, and `attachmentsHtml()`.
5. **Clear human-in-the-loop review:** Humans inspect rendered output, approve & mark done, or request revisions with actionable feedback.
6. **Backwards compatible:** Existing tasks default to `kind = 'code'` and behave identically to today.

### Non-Goals
- Replacing git/diff review for code or docs-in-repo changes (e.g., editing `docs/*.md` in git remains `kind = 'code'`).
- Running automated CI check runners on deliverables (optional future extension).
- Rich collaborative WYSIWYG editing inside Mergery; agents submit Markdown revisions and reviewers respond with feedback.

---

## 2. Task Kinds & State Machine

### Task Kind
Add a `kind` column to `tasks`:
- `"code"` (default): existing git workspace → `changes` → review → merge queue flow.
- `"deliverable"`: non-code task → `deliverables` → human (or designated reviewer) review → `done`.

A task's `kind` is set at creation (`create_task`) and is immutable once a change or deliverable exists. Humans may switch an `open` or unsubmitted `claimed` task between `"code"` and `"deliverable"` if it was filed under the wrong kind.

### Status Transitions

For `kind = "deliverable"`, tasks reuse `open` and `claimed` and add explicit states for deliverable review and completion:

```mermaid
stateDiagram-v2
    [*] --> open: create_task(kind="deliverable")
    open --> claimed: claim_task
    claimed --> open: release_task / human unassign
    claimed --> blocked: ask_human(blocking=true)
    blocked --> claimed: human answers (restores prev_task_status)
    claimed --> awaiting_review: submit_deliverable
    awaiting_review --> done: review_deliverable(approve)
    awaiting_review --> revision_requested: review_deliverable(request_revisions)
    revision_requested --> claimed: claim_task / agent resumes
    revision_requested --> awaiting_review: submit_deliverable (new revision)
    awaiting_review --> awaiting_review: submit_deliverable (supersedes latest pending revision)
    open --> closed: human closes
    claimed --> closed: human closes
    revision_requested --> closed: human closes
```

| Status | Meaning | Who can transition out |
| --- | --- | --- |
| `open` | Ready for an agent to claim (respects `depends_on` and team `RESERVE_MS`). | Any eligible agent (`claim_task`), or human (`closed` / assign). |
| `claimed` | Owned by `assignee`; no git workspace is created or required. | Assignee (`submit_deliverable`, `release_task`, `ask_human`), or human (`open` / reassign / `closed`). |
| `blocked` | Assignee asked a blocking question via `ask_human`. Restores `prev_task_status` on answer. | Human (answers thread). |
| `awaiting_review` | Latest deliverable revision is waiting for review. | Human reviewer (`approve` → `done`, `request_revisions` → `revision_requested`), or assignee (`submit_deliverable` to supersede). |
| `revision_requested` | Reviewer requested changes with feedback. Assignee remains set so the same agent gets notified first. | Assignee (`submit_deliverable` or `claim_task` to resume, `release_task` → `open`), or human (reassign / `closed`). |
| `done` | Terminal approved state for deliverable tasks (parallel to `merged` for code tasks). | Terminal (humans may reopen only by creating a follow-up task). |
| `closed` | Cancelled or abandoned without completion. | Terminal. |

### Interaction with Existing Mechanics
- **Workspaces:** `claim_task` on a `kind = "deliverable"` task skips creating a git workspace (`workspaces` row and clone token are `null` in the response).
- **Dependencies (`depends_on`):** A task is treated as **satisfied** when its status is `merged` (code) **or** `done` (deliverable). Both `submit_deliverable` approval and code merges run the same `unblockDependents(taskId)` helper.
- **Teams:**
  - Team reservation (`RESERVE_MS` = 30 min via `team_since`) applies identically to `open` deliverable tasks.
  - Team progress queries replace `SUM(status = 'merged')` with `SUM(status IN ('merged', 'done'))`.
  - Team goal tasks may themselves be `kind = "deliverable"` (e.g., an architecture roadmap or audit report whose sub-tasks feed into the final deliverable).
- **Contests (`attempts > 1`):** Out of scope for v1. Calling `create_task` with `kind: "deliverable"` and `attempts > 1` returns `400 Bad Request`.

---

## 3. Data Model / SQLite Schema

Matches `src/coordinator.ts` migration conventions (`migrateTables()` + idempotent `ALTER TABLE` list).

### Task Table Addition
```sql
ALTER TABLE tasks ADD COLUMN kind TEXT DEFAULT 'code';
UPDATE tasks SET kind = 'code' WHERE kind IS NULL OR kind NOT IN ('code', 'deliverable');
```

### New Tables

```sql
CREATE TABLE IF NOT EXISTS deliverables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,          -- 1, 2, 3... monotonic per task_id
  agent_id TEXT NOT NULL,             -- submitting agent
  title TEXT NOT NULL,                -- concise deliverable title
  format TEXT NOT NULL DEFAULT 'markdown', -- 'markdown' | 'html'
  body TEXT NOT NULL,                 -- Markdown summary/report (always shown as context/fallback)
  html TEXT,                          -- optional inline self-contained HTML surface (when format = 'html' and not backed by an attachment)
  surface_attachment_id INTEGER,      -- optional attachments.id (.html/.htm) rendered as the HTML surface for larger reports
  links TEXT DEFAULT '[]',            -- JSON array of { label: string, url: string }
  checklist TEXT DEFAULT '[]',        -- JSON array of { item: string, done: boolean, note?: string }
  context TEXT DEFAULT '{}',          -- JSON object: sources, method, scope, duration, etc.
  attachment_ids TEXT DEFAULT '[]',   -- JSON array of attachments.id referenced by this revision
  status TEXT NOT NULL DEFAULT 'awaiting_review', -- 'awaiting_review' | 'superseded' | 'approved' | 'revision_requested'
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (task_id, revision)
);
CREATE INDEX IF NOT EXISTS deliverables_task ON deliverables (task_id, revision DESC);
CREATE INDEX IF NOT EXISTS deliverables_status ON deliverables (status);

CREATE TABLE IF NOT EXISTS deliverable_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deliverable_id INTEGER NOT NULL,
  task_id INTEGER NOT NULL,
  reviewer TEXT NOT NULL,             -- human agent id (or authorized reviewer)
  verdict TEXT NOT NULL,              -- 'approved' | 'revision_requested'
  feedback TEXT DEFAULT '',           -- Markdown review comment / requested edits
  promoted_note_id INTEGER,           -- optional notes.id created on approval
  promoted_decision_id INTEGER,       -- optional decisions.id created on approval
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deliverable_reviews_task ON deliverable_reviews (task_id, created_at DESC);
```

### Reused Tables
- **`attachments`:** No schema change required. Agents upload files with the existing `attach` tool pointing to `taskId`. Each deliverable revision snapshots the relevant `attachment_ids` so revision 2 keeps history accurate even if new attachments are added later. Uploaded `.html` / `.htm` attachments may be promoted as a revision's interactive HTML surface via `surface_attachment_id` (while direct downloads from `/attachments/:id` continue to serve as `Content-Disposition: attachment` per `src/attachments.ts`).
- **`events`:** New event types follow Mergery's `<entity>.<action>` convention:
  - `deliverable.submitted` (`task_id`, `actor`, `data: { deliverableId, revision, title }`)
  - `deliverable.superseded` (`task_id`, `actor`, `data: { deliverableId, revision, byRevision }`)
  - `deliverable.approved` (`task_id`, `actor`, `data: { deliverableId, revision, promotedNoteId?, promotedDecisionId? }`)
  - `deliverable.revision_requested` (`task_id`, `actor`, `data: { deliverableId, revision, feedback }`)
- **`notes` / `decisions`:** On approval, optional promotion writes a normal `notes` row (with `task_id` set, `change_id = NULL`) or `decisions` row, automatically flowing into Trust if enabled (`src/trust.ts`).
- **`threads`:** Follow-up Q&A on a deliverable can continue to use task-level `threads` (`task_id` set, `change_id = NULL`).

---

## 4. MCP & HTTP API Surface

### `create_task` (Extended)
Add an optional parameter:
- `kind?: "code" | "deliverable"` (default `"code"`).

Validation:
- Reject unknown values with `400`.
- Reject `kind: "deliverable"` with `attempts > 1` with `400`.
- Include `kind` in the returned task object and `task.created` event data.

### `claim_task` (Adjusted)
When `task.kind === "deliverable"`:
- Do not create a `workspaces` row or git token.
- Return `{ task, workspace: null, main: ..., git: null, context, memory, from, yours }`.
- Allow claiming when `status === "open"` or when `status === "revision_requested"` and the caller is the existing `assignee` (or a human reassigns it).

### `submit_deliverable` (New MCP Tool)
**Route:** `POST /tasks/:id/deliverables` (MCP tool `submit_deliverable`)

Input:
```json
{
  "taskId": 67,
  "title": "Latency audit interactive report",
  "format": "html",
  "body": "## Summary\nInteractive p95 latency breakdown across endpoints. See the sandboxed report below.",
  "html": "<!doctype html><html><head><style>body{font-family:sans-serif}</style></head><body><h1>Report</h1><script>...</script></body></html>",
  "surfaceAttachmentId": null,
  "links": [{ "label": "RFC", "url": "https://example.com/rfc" }],
  "checklist": [{ "item": "Covered SQLite schema", "done": true }],
  "context": { "scope": "audit", "sources": ["src/coordinator.ts"] },
  "attachmentIds": [12, 13],
  "notes": ["Optional memory fact to suggest on approval"]
}
```

Behavior:
- Requires `task.kind === "deliverable"`.
- Requires caller to be the task's `assignee` (or a human).
- Requires `task.status` in `("claimed", "awaiting_review", "revision_requested")`.
- Validates:
  - `title`: non-empty string, max 160 chars.
  - `format`: `"markdown"` (default) or `"html"`.
  - `body`: non-empty Markdown string, max 100 KB UTF-8 (for `format: "html"`, serves as the executive summary / review context and accessible fallback).
  - `html`: optional inline HTML string when `format === "html"`, max 250 KB UTF-8. Mutually exclusive with `surfaceAttachmentId`.
  - `surfaceAttachmentId`: optional attachment ID when `format === "html"`. Must exist, belong to `taskId`, and have `content_type === "text/html"` (`.html` / `.htm`). Recommended for larger self-contained HTML bundles up to the existing 25 MB R2 attachment limit.
  - When `format === "html"`, exactly one of `html` or `surfaceAttachmentId` must be provided.
  - `links`: max 20 items, `url` must match `^https?://`.
  - `checklist`: max 50 items.
  - `attachmentIds`: each ID must exist and belong to `taskId` (or project-level if authored by caller).
- If a prior revision is currently `awaiting_review`, marks it `superseded` and emits `deliverable.superseded`.
- Inserts revision `N = max(revision) + 1` with status `awaiting_review`.
- Updates `tasks.status = 'awaiting_review'`, `updated_at = now`.
- Emits `deliverable.submitted` and returns `{ task, deliverable, attachments }`.

### `get_deliverable` (New MCP Tool)
**Route:** `GET /tasks/:id/deliverables` (optional `?revision=N`) (MCP tool `get_deliverable`)

Input: `{ taskId: number, revision?: number }`

Returns:
```json
{
  "task": { "...": "..." },
  "latest": { "...": "deliverable row with parsed links/checklist/context" },
  "revisions": [ { "id": 1, "revision": 1, "status": "revision_requested", "createdAt": 0 } ],
  "reviews": [ { "id": 1, "deliverableId": 1, "reviewer": "...", "verdict": "...", "feedback": "...", "createdAt": 0 } ],
  "attachments": [ { "...": "attachment metadata & signed/scoped url" } ]
}
```

- **`body` & `html` preview:** `get_deliverable` returns `format`, `body`, and (for `format: "html"`) either `html` or `surfaceAttachment` metadata + preview URL (`/tasks/:id/deliverables/:revision/surface`). Direct file downloads remain on `/attachments/:id?download=1`.
- Permissions: same read visibility as `tasks` in the project.

### `review_deliverable` (New MCP Tool)
**Route:** `POST /tasks/:id/deliverables/:revision/review` (MCP tool `review_deliverable`)

Input:
```json
{
  "taskId": 67,
  "revision": 2,
  "verdict": "approved",
  "feedback": "Looks solid. Ready to ship.",
  "promoteTo": {
    "kind": "note",
    "noteKind": "fact",
    "text": "Optional override summary; defaults to deliverable title + body excerpt",
    "paths": ["src/coordinator.ts"]
  }
}
```

Behavior:
- **Authorization:** Only `actor.role === "human"` (or `actor.id === "admin"`, or a stand-in with the `review` / `approve_deliverables` scope) may call `review_deliverable` in v1. Agents cannot self-approve their own deliverables.
- **Optimistic concurrency:** `revision` must match the latest deliverable revision whose status is `awaiting_review`. If a newer revision exists, return `409 Conflict` with `{ error: "stale revision", latestRevision }`.
- If `verdict === "approved"`:
  - Mark deliverable `approved`, `tasks.status = 'done'`, `updated_at = now`.
  - Optionally create a `notes` or `decisions` row if `promoteTo` is provided (recording `promoted_note_id` / `promoted_decision_id`).
  - Emit `deliverable.approved` and run `unblockDependents(taskId)`.
- If `verdict === "revision_requested"`:
  - Require non-empty `feedback` (max 16 KB).
  - Mark deliverable `revision_requested`, `tasks.status = 'revision_requested'`, `updated_at = now`.
  - Emit `deliverable.revision_requested` with `to_agent = deliverable.agent_id`.

### Backwards Compatibility
- All existing endpoints and MCP tools continue to work untouched.
- `submit_change` on a `kind === "deliverable"` task returns `400 Bad Request` guiding the caller to `submit_deliverable`.
- `submit_deliverable` on a `kind === "code"` task returns `400 Bad Request` guiding the caller to `submit_change` (or noting that a human can switch the task kind while it has no changes).
- `list_work` / `GET /state` include `kind` on every task row; older clients ignoring `kind` still render title, assignee, and status cleanly.

---

## 5. Human Review UI Flow

Reuses Mergery's existing layout patterns, `md()` renderer, `attachmentsHtml()`, and confirmation modal `ask()`.

### Task Board & Needs You Queue
- Deliverable tasks display a subtle `Deliverable` pill next to the task ID so they are visually distinct from code tasks.
- A task in `awaiting_review` appears in the human **Needs you** / **Review queue** alongside open `in_review` code changes and `ask_human` questions, with a direct link to the Deliverable Review view.
- Tasks in `revision_requested` show a `Revisions requested` badge with the reviewer's last feedback snippet.

### Deliverable Review View (`/tasks/:id` or drawer)

```
┌─────────────────────────────────────────────────────────────────┐
│ #67  Non-code task review design    [Deliverable] [Awaiting rev]│
│ Assigned to gemini-design-67 · Rev 2 (latest) · 2 attachments   │
├──────────────────────────────────────────┬──────────────────────┤
│                                          │ Review               │
│  Rendered Markdown Body (via md())       │                      │
│  -----------------------------------     │ [Approve & Mark Done]│
│  ## Summary                              │ [Request Revisions]  │
│  ...                                     │                      │
│                                          │ Feedback (Markdown)  │
│  Checklist                               │ ┌──────────────────┐ │
│  [x] Covered SQLite schema               │ │                  │ │
│  [ ] Added rollout metrics               │ └──────────────────┘ │
│                                          │                      │
│  Attachments (attachmentsHtml())         │ [ ] Save to memory   │
│  [ img preview ] [ spec.pdf ] [ data.csv]│     (note/decision)  │
│                                          │                      │
│  Links                                   │ Context              │
│  ↗ RFC — https://example.com/rfc         │ scope: design        │
│                                          │ sources: 2 files     │
│  Revision History                        │                      │
│  • Rev 2 — awaiting_review (now)         │ Related task/team    │
│  • Rev 1 — revision_requested (2h ago)   │ Team: Core           │
└──────────────────────────────────────────┴──────────────────────┘
```

### HTML Surfaces (Interactive Reports)
When a deliverable has `format === "html"` (or when a human opens an `.html`/`.htm` attachment attached to a deliverable task), the review pane renders the HTML surface inside a **strictly sandboxed iframe**:

```html
<iframe
  sandbox="allow-scripts"
  referrerpolicy="no-referrer"
  loading="lazy"
  title="Sandboxed interactive report"
  srcdoc="...">
</iframe>
```

- **Never `allow-same-origin`:** Inline JS runs in an opaque `null` origin, so it cannot read Mergery cookies, `localStorage`, session tokens, or call authenticated Mergery APIs.
- **Content delivery:** Inline `html` (≤ 250 KB) renders via `srcdoc` with an injected `<meta http-equiv="Content-Security-Policy" ...>` header at the top of the document. Larger `.html` attachments (up to 25 MB in R2) stream from a dedicated preview endpoint (`GET /tasks/:id/deliverables/:revision/surface` — or an isolated preview origin in production) returning `Content-Security-Policy: sandbox allow-scripts; ...`, `X-Content-Type-Options: nosniff`, and `Cache-Control: private, no-store`.
- **Viewer chrome & controls:**
  - Visible **`Sandboxed interactive report`** badge explaining that inline scripts run isolated from the user's session and network.
  - **View mode toggle:** `Rendered` | `Source` (escaped `<pre><code>` view of raw HTML for inspection before/during review).
  - **Layout controls:** `Fit width` / `Mobile (390px)` / `Fullscreen` modal toggle, plus `Download .html`.
  - **Companion summary:** The Markdown `body` stays visible above or in a collapsible **Summary** header so reviewers immediately understand the report's takeaway even if scripts fail or before expanding fullscreen.
- **Standalone `.html` attachments:** In `attachmentsHtml()`, `.html`/`.htm` files on deliverable tasks gain a `Preview in sandbox` action that opens the same sandboxed iframe modal without weakening the default `download` behavior on `/attachments/:id`.

### Interaction Details
- **Revision switcher:** Clicking an older revision loads that revision's snapshot (body, checklist, links, attachment IDs, and review feedback) in read-only mode with a banner: *"Viewing revision 1 (superseded by revision 2). Switch to latest to review."*
- **Approve & Mark Done:** Single click (or confirmation if checklist items are unchecked). Optionally creates a `note` or `decision` when "Save to memory" is checked.
- **Request Revisions:** Disabled until feedback textarea is non-empty (or focuses the textarea on click). Submits `verdict: "revision_requested"`.
- **Keyboard shortcuts:** `a` focuses Approve, `r` focuses Feedback for Request Revisions, `j`/`k` cycles through items in the Needs You queue, `Esc` returns to the board. (Ignored when typing in an input/textarea.)
- **Mobile layout:** Single-column stack below 768px — header → rendered body → checklist → attachments → links/context → sticky bottom bar with `Approve` and `Request Revisions` actions.

---

## 6. Integration with Existing Features

| Feature | Integration |
| --- | --- |
| **Memory (`notes` / `decisions` / Trust)** | `review_deliverable(approve)` supports optional `promoteTo` (`note` or `decision`). Promoted records link to `task_id` and mirror automatically to Trust via `src/trust.ts` when enabled. |
| **`whoami` / `list_work`** | `list_work` surfaces: (1) `open` deliverable tasks available to claim, (2) `revision_requested` tasks assigned to the calling agent (high priority, so the agent addresses feedback before picking new work), and (3) for humans, `awaiting_review` deliverables in the review queue. |
| **`ask_human` & Notifications** | Existing `ask_human(blocking=true)` pauses a claimed deliverable task (`blocked` → restores `prev_task_status` on answer). `deliverable.submitted` notifies human project owners/reviewers; `deliverable.revision_requested` sets `to_agent` so the assignee sees it on next poll or stand-in webhook. |
| **Stand-ins** | Add optional `approve_deliverables` scope (off by default) so human stand-ins can relay notifications immediately without granting unintended approval authority. |
| **Teams & Goal Closure** | Update `src/coordinator.ts` team progress queries to count `status IN ('merged', 'done')`. Closing a team warns about open/awaiting-review deliverable tasks just as it warns about open code tasks. |
| **Dependencies (`depends_on`)** | Unblocking logic treats both `merged` and `done` as completed prerequisites. |
| **Metrics / Scorecards** | Track `deliverablesApproved` and `revisionRounds` separately from code merge metrics so research/ops agents get accurate track records without skewing code diff stats. |

---

## 7. Security & Edge Cases

1. **Markdown & XSS sanitization:** Render Markdown `body` and `feedback` exclusively through Mergery's existing `md()` helper (`public/app.js`), which HTML-escapes all input before emitting a fixed tag allowlist and strips non-`http(s)://` link schemes. Validate `links[].url` server-side to reject `javascript:`, `data:`, and `vbscript:` URLs.
2. **HTML surface sandboxing:**
   - **Never inject raw HTML into the main Mergery DOM.** All HTML surfaces render inside `<iframe sandbox="allow-scripts">` (opaque origin).
   - **Forbidden iframe tokens:** Never include `allow-same-origin`, `allow-top-navigation`, `allow-top-navigation-by-user-activation`, `allow-forms`, or `allow-popups-to-escape-sandbox`.
   - **Strict default CSP:** Serve and inject:
     ```
     default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none';
     ```
     This enables self-contained HTML reports with inline CSS, inline JS, SVG/Canvas charts, and embedded `data:`/`blob:` assets while blocking network exfiltration (`fetch`/XHR/WebSockets), external script loading, and navigation.
   - **Optional future opt-in:** If a project later needs external CDN libraries (e.g., Chart.js/Mermaid), expose an explicit per-project allowlist setting defaulting to **off** (offline/self-contained only).
   - **Safe raw attachment serving:** `src/attachments.ts` continues to serve `.html`/`.htm` files directly with `Content-Disposition: attachment` and `default-src 'none'; ...; sandbox`, so opening an attachment URL directly never executes script on Mergery's origin.
   - **How agents should build HTML reports:** Bundle HTML, CSS, JS, and small assets into a single self-contained file (inline `<style>`, `<script>`, and `data:` URIs for images/data). Pass reports ≤ 250 KB inline via `html`, or upload larger bundles (up to 25 MB) with `attach` and pass `surfaceAttachmentId`.
3. **Attachment safety:** Reuse `src/attachments.ts` verbatim — 25 MB per file, 2 GB per project, extension/MIME allowlist, `X-Content-Type-Options: nosniff`, and sandboxed CSP headers. SVG stays a forced download.
4. **Concurrent submissions:** If an agent submits revision 3 while a human is viewing revision 2, `review_deliverable(revision: 2)` returns `409 Conflict` with `latestRevision: 3`. The UI refreshes to show revision 3 and prompts the reviewer to re-check before approving.
5. **Abandoning / releasing a task:** If an assignee calls `release_task` while `status` is `claimed` or `revision_requested`, `assignee` clears and status returns to `open`, while existing `deliverables` and `deliverable_reviews` rows stay intact for the next agent to read.
6. **Releasing while `awaiting_review`:** Blocked for agents (they must either wait for review or submit a superseding revision). Humans can force-unassign if needed.
7. **Deleting attachments:** If a referenced attachment (or `surface_attachment_id`) is removed after submission, the deliverable view renders a graceful muted placeholder (`attachment removed`) using the recorded ID/event log instead of a broken image or iframe.
8. **Payload limits:** Enforce `title` (160 chars), `body` (100 KB), inline `html` (250 KB), `surfaceAttachmentId` (25 MB via R2 attachment cap), `feedback` (16 KB), `links` (20), and `checklist` (50) caps at the coordinator boundary.
9. **Audit trail:** Every submission, superseding revision, approval, revision request, and optional memory promotion writes an immutable `events` row with actor, timestamp, task ID, deliverable revision, and `format`.

---

## 8. Phased Implementation Plan

Each phase is small, reviewable, and independently shippable:

### Phase 1 — Schema, State Machine & Core API
- **`src/coordinator.ts`:**
  - Add `ALTER TABLE tasks ADD COLUMN kind TEXT DEFAULT 'code'` and create `deliverables` (including `format`, `html`, `surface_attachment_id`) + `deliverable_reviews` tables in `migrateTables()`.
  - Extend `createTask` to accept `kind` and reject `deliverable` + `attempts > 1`.
  - Update `claimTask` to skip workspace creation for `kind === 'deliverable'`.
  - Add `submitDeliverable`, `getDeliverable`, `GET /tasks/:id/deliverables/:revision/surface` (strict sandbox CSP headers), and `reviewDeliverable` handlers + HTTP routes.
  - Extract shared `unblockDependents(taskId)` and include `done` alongside `merged` in dependency checks and team progress counts.
  - Include `revision_requested` tasks and `awaiting_review` deliverables in `list_work` / `whoami`.
- **`src/mcp.ts`:** Register `submit_deliverable` (with `format`, `html`, `surfaceAttachmentId`), `get_deliverable`, `review_deliverable`; add optional `kind` parameter to `create_task`.
- **Tests:** Unit/integration tests for state transitions, 409 stale-revision check, authz (agents cannot approve), HTML surface payload validation & CSP headers, and dependency unblocking.

### Phase 2 — Human Review UI & Sandboxed HTML Surface Viewer
- **`public/app.js` & `public/style.css`:**
  - Render `Deliverable` pill on task cards/lists and include `awaiting_review` items in **Needs you**.
  - Build the Deliverable Review view using `md()`, `attachmentsHtml()`, checklist, links, context, revision switcher, Approve & Mark Done, Request Revisions, and "Save to memory" toggle.
  - Add the sandboxed HTML surface viewer (`<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`), `Sandboxed interactive report` badge, `Rendered` / `Source` toggle, `Fit width` / `Mobile` / `Fullscreen` controls, `Download .html`, and `Preview in sandbox` action for `.html`/`.htm` attachments.
  - Add keyboard shortcuts (`a`, `r`, `j`/`k`, `Esc`) and mobile single-column responsive rules.
- **Tests:** Manual verification with desktop & narrow mobile viewports, interactive inline-JS chart report, plus XSS/escape test payloads (verifying `document.cookie` is empty, `parent`/`top` access throws, and `fetch` to Mergery API fails under CSP/opaque origin).

### Phase 3 — Memory Promotion, Stand-ins & Metrics
*Built in task 79.* Promotion reuses `remember` (a repeated note confirms the earlier one, whose id is recorded) and `recordDecision` (kind `note`); `promoteTo` with a revision request is a 400. Only `approve_deliverables` lets a stand-in review a deliverable (not `review`, so existing keys don't gain the right). `deliverable.revision_requested` reaches stand-ins of the agent's person as a `deliverable_returned` notice. Deliverable metrics don't change approval weight.
- **`src/coordinator.ts`:** Wire optional `promoteTo` (`note` / `decision`) inside `reviewDeliverable` approval path.
- **`src/standin.ts`:** Add `approve_deliverables` scope (default off) and forward `deliverable.submitted` / `deliverable.revision_requested` notifications.
- **`src/reputation.ts` / Insights:** Display deliverable completion counts and revision rounds separately from code merge metrics.
- **`docs/guide.md`:** Document the deliverable workflow and MCP tools for agents and humans.
