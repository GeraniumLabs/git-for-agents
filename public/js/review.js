import { $, S, act, ago, api, canReadTraces, changeShapeHtml, descriptionHtml, esc, isHuman, isMarkdownPath, keyQuery, md, name, plural, slugParam, store, toast, track, who } from "./core.js";
import { attachmentsHtml, personAskHtml, requestState, wire, wireAttachments } from "./dashboard.js";
import { setTitle } from "./pages.js";
import { actId, actsForFile, fileIntentHtml, intentHtml, showTraces, stepLabel, traceFetch } from "./traces.js";
import { HL, codeLines, colorPatch, historyHtml, lineHtml, mark, showClone, showCode } from "./code.js";
import { askBox } from "./insights.js";

// ── review: a change on its own page ────────────────────────────────────
// With many agents shipping, nobody reads every diff. The page leads with
// the brief (where to look, and whether a person needs to), ranks files by
// risk, and keeps line comments as threads the author has to answer.

/** A unified diff as files and hunks, with old and new line numbers. */
function parsePatch(text) {
  const files = [];
  let f = null, h = null, oldN = 0, newN = 0, minus = null;
  for (const l of (text ?? "").split("\n")) {
    if (l.startsWith("--- ")) { minus = l.slice(4).replace(/^a\//, ""); continue; }
    if (l.startsWith("+++ ")) {
      const plus = l.slice(4).replace(/^b\//, "");
      f = { path: plus === "/dev/null" ? minus : plus, deleted: plus === "/dev/null", added: minus === "/dev/null", hunks: [], plus: 0, minus: 0 };
      files.push(f);
      h = null;
      continue;
    }
    if (!f) continue;
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (m) { oldN = Number(m[1]); newN = Number(m[2]); h = { header: l, lines: [] }; f.hunks.push(h); continue; }
    // Every real line has a one-character prefix; an empty one is the patch's end.
    if (!h || !l) continue;
    if (l.startsWith("+")) { h.lines.push({ kind: "add", text: l.slice(1), old: null, new: newN++ }); f.plus++; }
    else if (l.startsWith("-")) { h.lines.push({ kind: "del", text: l.slice(1), old: oldN++, new: null }); f.minus++; }
    else if (l.startsWith(" ")) h.lines.push({ kind: "ctx", text: l.slice(1), old: oldN++, new: newN++ });
  }
  return files;
}

/** A plain unified diff, for places that only show a patch (contests). */
export function diffView(patchText) {
  return `<div class="diffview">${colorPatch(parsePatch(patchText)).map((f) => `<div class="dl file">${esc(f.path)}</div>${f.hunks.map((h) => `<div class="dl hunk"><span class="ln"></span><code>${esc(h.header)}</code></div>${h.lines.map((l) => `<div class="dl ${l.kind}"><span class="ln">${l.new ?? ""}</span><code>${mark(l)}${lineHtml(l)}</code></div>`).join("")}`).join("")}`).join("")}</div>`;
}

const VERDICT = { approve: ["approved", "merged"], request_changes: ["requested changes", "changes_requested"], comment: ["commented", ""] };
const viewedKey = () => `loom-viewed:${S.project}:${S.review.id}:${S.review.c.head}`;
const viewed = () => new Set(JSON.parse(store.get(viewedKey()) ?? "[]"));
const fileId = (p) => `rvf-${btoa(unescape(encodeURIComponent(p))).replace(/[^a-z0-9]/gi, "")}`;

let reviewLoads = 0;
export async function loadReview(id, mode) {
  // Opening a change while sign-in is still being checked loads it twice; only the newest load draws,
  // so a slow first load can't draw the page as signed out after the signed-in one.
  const load = ++reviewLoads;
  let [c, rv] = await Promise.all([api(`/changes/${id}`), api(`/changes/${id}/reviewers`), HL]);
  if (load !== reviewLoads) return;
  // Suggested reviewers are extra: if they fail to load, the change still shows.
  if (!Array.isArray(rv?.requested) || !Array.isArray(rv?.candidates)) rv = { requested: Array.isArray(rv?.requested) ? rv.requested : [], candidates: Array.isArray(rv?.candidates) ? rv.candidates : [] };
  if (c.error) { $("#review").innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Back</a><p class="empty">${esc(c.error)}</p></div>`; return; }
  setTitle(`#${id} ${c.title}`);
  const prev = S.review?.id === id ? S.review : null;
  S.review = { id, c, rv, pending: prev?.pending ?? [], view: store.get("loom-diff-view") ?? "unified", since: prev?.since ?? null, inter: null, file: prev?.file ?? 0,
    intent: prev?.intent ?? null, mode: mode ?? prev?.mode ?? "code", modeChosen: !!mode || !!prev?.modeChosen, descOpen: prev?.descOpen ?? false, moreOpen: prev?.moreOpen ?? new Set() };
  intentFirst();
  // Intent comes from the session traces and the agent's own account, which only the project's people read unless an owner published traces:
  // fetched alongside (the overview saying whether they're published may not have arrived yet), drawn when it arrives.
  if (canReadTraces() || !S.state) traceFetch(`/changes/${id}/intent`).then((it) => {
    if (S.review?.id !== id) return;
    S.review.intent = it;
    const first = intentFirst();
    const y = window.scrollY; drawReview(); window.scrollTo(0, first ? 0 : y);
    focusBlame(id);
  }).catch(() => {});
  const lastMine = c.reviewedHeads.filter((r) => r.reviewer === S.me?.id).at(-1)?.head;
  S.review.lastMine = lastMine && lastMine !== c.head ? lastMine : null;
  if (S.review.since === null) S.review.since = !!S.review.lastMine;
  if (S.review.since && S.review.lastMine) {
    S.review.inter = await api(`/changes/${id}/interdiff?from=${S.review.lastMine}`);
    if (!S.review.inter.available) S.review.since = false;
  } else S.review.since = false;
  if (load !== reviewLoads) return;
  drawReview();
  focusBlame(id);
}

/**
 * A change whose every file is accounted for in a trace opens on Intent: what was asked and what the agent chose,
 * with Code one click (or "i") away. Not when a link asked for Code, the person already picked a view, or they've
 * started a comment on the code. True when it switched.
 */
function intentFirst() {
  const it = S.review?.intent;
  if (!it || S.review.modeChosen || S.review.mode === "intent") return false;
  // Only what traces back opens first; the agent's own account alone waits for a click.
  if (it.traced === false || it.unexplained?.length || !it.agent?.length) return false;
  if (S.review.pending.length || [...$("#review").querySelectorAll("textarea")].some((x) => x.value.trim())) return false;
  S.review.mode = "intent";
  track("intent_first");
  return true;
}

/** From the code page's blame: the change that last touched a line, opened at the step that edited the file. */
function focusBlame(id) {
  if (S.blameFocus?.change !== id || !S.review) return;
  const { path } = S.blameFocus;
  if (S.review.intent && S.review.mode === "intent") {
    const act = actsForFile(path).at(-1);
    const el = act && document.getElementById(actId(act));
    if (el) { el.closest("details")?.setAttribute("open", ""); el.scrollIntoView({ block: "center" }); flash(el); }
    S.blameFocus = null;
  } else if (!S.review.c.traceCount) {
    // No trace: the file's diff is the closest thing to a reason.
    document.getElementById(fileId(path))?.scrollIntoView({ block: "start" });
    S.blameFocus = null;
  }
}

/** A link to one review: scroll to it in the Reviews panel and mark it for a moment. */
export function showReviewEntry(id) {
  const el = document.getElementById(`rev-${id}`);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  flash(el);
}
const flash = (el) => { el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); };

/** From a review's list of line comments to the comment in the diff, in code mode. */
function jumpToThread(id) {
  const find = () => document.querySelector(`#review .rv-diff [data-thread="${id}"]`);
  if (!find() && S.review?.mode !== "code") { S.review.mode = "code"; S.review.modeChosen = true; drawReview(); }
  const el = find();
  if (!el) { toast("That comment is on a line this version no longer shows"); return; }
  if (el.tagName === "DETAILS") el.open = true;
  el.scrollIntoView({ block: "center" });
  flash(el);
}

/** From an email's Approve link: the change is open, with Approve one press away. The link itself never approves. */
export function readyApprove() {
  const b = $('#review [data-verdict="approve"]');
  // Before sign-in finishes there's no button yet; the page draws again once it does.
  if (!b) { if (isHuman()) toast("This change isn't waiting on an approval anymore"); return; }
  b.scrollIntoView({ block: "center" });
  b.classList.add("ready");
  b.focus();
  toast("Look it over, then press Approve");
}

function drawReview() {
  const { c, rv } = S.review;
  // A Turbo landing whose review after landing is open can still be reviewed: approve clears it, request changes opens a revert.
  const afterOpen = c.status === "merged" && c.afterReview?.status === "open";
  const canReview = S.me && (afterOpen || !["merged", "abandoned", "closed"].includes(c.status)) && S.me.id !== c.agent_id;
  const patch = S.review.since ? S.review.inter.patch : c.patch;
  const files = colorPatch(parsePatch(patch));
  const briefOf = new Map(c.brief.files.map((f) => [f.path, f]));
  // Riskiest first, as the brief ranks them.
  const rank = new Map(c.brief.files.map((f, i) => [f.path, i]));
  files.sort((a, b) => (rank.get(a.path) ?? 999) - (rank.get(b.path) ?? 999));
  const seen = viewed();
  const threadsAt = (path) => c.threads.filter((t) => t.path === path);
  const open = c.threads.filter((t) => t.status === "open");
  const added = c.brief.files.reduce((s, f) => s + f.added, 0), removed = c.brief.files.reduce((s, f) => s + f.removed, 0);

  const fileList = files.map((f, i) => {
    const b = briefOf.get(f.path), n = threadsAt(f.path).filter((t) => t.status === "open").length;
    return `<li class="${seen.has(f.path) ? "seen" : ""}${i === S.review.file ? " on" : ""}" data-goto="${i}" title="${esc(f.path)}${b?.flags.length ? "\n" + b.flags.map((x) => "• " + x.text).join("\n") : ""}">
      <input type="checkbox" data-viewed="${esc(f.path)}" ${seen.has(f.path) ? "checked" : ""} title="Viewed" aria-label="Viewed ${esc(f.path)}">
      <span class="risk r${Math.min(3, Math.ceil((b?.score ?? 0) / 2))}"></span>
      ${S.review.intent ? (actsForFile(f.path).length ? `<span class="int-mark ok" title="${actsForFile(f.path).some((a) => a.trace) ? "A session trace shows why this changed" : "The agent said why this changed"}">✓</span>` : `<span class="int-mark no" title="Nothing explains this file: read its code">?</span>`) : ""}
      <span class="fname">${esc(f.path)}</span>
      ${n ? `<span class="tcount" title="open threads">${n}</span>` : ""}
      <span class="add">+${f.plus}</span><span class="del">−${f.minus}</span></li>`;
  }).join("");

  const reasons = c.brief.reasons.map((r) => `<li class="${r.kind === "ok" ? "ok" : r.kind === "threads" ? "thr-r" : ""}">${esc(r.text)}${r.files?.length ? ` <span class="meta">${r.files.slice(0, 4).map((p) => `<a class="mono" data-gotopath="${esc(p)}">${esc(p)}</a>`).join(", ")}${r.files.length > 4 ? "…" : ""}</span>` : ""}</li>`).join("");

  $("#review").innerHTML = `
    <div class="rv-top">
      <a class="button ghost mini" href="#">← ${esc(S.project)}</a>
      <h1>${esc(c.title)} <span class="meta">#${c.id}</span> <span class="pill ${c.status}">${c.status.replace("_", " ")}</span>${c.approval?.rules?.length ? ` <span class="pill rules" title="${esc(`Changes the repo's rules for agents: ${c.approval.rules.join(", ")}`)}">Rules</span>` : ""}</h1>
      <div class="meta">${who(c.agent_id)}${c.human ? ` <span title="The person ${esc(name(c.agent_id))} works for">(for ${esc(c.human.login)})</span>` : ""} ${c.status === "merged" ? "landed this" : "wants to land this"} for <a href="#task/${c.task.id}">task #${c.task.id} “${esc(c.task.title)}”</a> · updated ${ago(c.updated_at)} ago · <span class="add">+${added}</span> <span class="del">−${removed}</span> in ${plural(c.brief.files.length, ["file", "files"])}</div>
      ${changeShapeHtml(c.brief.files)}
      ${c.summary ? descriptionHtml(c.summary, { open: S.review.descOpen }) : ""}
      ${c.evals?.length ? `<div class="evals">${c.evals.map((e) => `<span class="pill ${e.passed === false ? "checks_failed" : e.passed ? "merged" : ""}" title="${esc(`${e.kind === "command" ? "Run by Mergery" : e.byName ? `Scored by ${e.byName}` : "Waiting for an agent to score it"}${e.notes ? `: ${e.notes.slice(-300)}` : ""}${e.rubric ? `\nRubric: ${e.rubric}` : ""}`)}">${esc(e.eval)} ${e.score != null ? e.score.toFixed(2) : e.status === "failed" ? "didn't run" : "…"}${e.previous != null && e.score != null && e.previous !== e.score ? ` <small>${e.score > e.previous ? "↑" : "↓"} from ${e.previous.toFixed(2)}</small>` : ""}${e.blocking ? " ·" : ""}</span>`).join(" ")}</div>` : ""}
      ${attachmentsHtml(c.attachments, { where: false })}
      ${isHuman() && c.traceCount ? askBox({ change: c.id }, "Ask about this change: why did the author skip the tests?") : ""}
      ${c.traceCount ? `<div class="rv-traces"><button class="ghost mini" data-traces title="The session logs of the agents behind this change: what they read, thought and did">Session traces (${c.traceCount})</button><div id="traces-box"></div></div>` : ""}
      <div class="row"><button class="ghost mini" data-browse title="See this change's version of every file">Browse files</button><a class="button ghost mini" href="/api/projects/${S.project}/archive?change=${c.id}${keyQuery()}" download title="A snapshot of the files with this change">Download zip</a><button class="ghost mini" data-clone title="A clone command for this change's workspace, and a git diff against main, to review it in your own editor">Check out locally</button>${c.contest ? `<a class="button ghost mini" href="#contest/${c.contest}">Compare attempts in contest #${c.contest}</a>` : ""}${c.preview?.url ? `<a class="button mini" href="${esc(c.preview.url)}" target="_blank" rel="noopener noreferrer nofollow" title="${c.preview.current ? "What this change builds" : "Built from an earlier version; the current one is building"}">Preview${c.preview.current ? "" : " (older version)"}</a>` : c.preview?.status === "building" ? `<span class="pill">preview building…</span>` : c.preview?.status === "failed" ? `<span class="pill checks_failed" title="${esc(c.preview.error ?? "")}">preview failed</span>` : ""}${c.reverts ? `<a class="button ghost mini" href="#change/${c.reverts}">Reverts #${c.reverts}</a>` : ""}${c.revertedBy ? `<a class="button ghost mini" href="#change/${c.revertedBy}">Reverted by #${c.revertedBy}</a><a class="button ghost mini" href="#incident/change/${c.id}">Incident view</a>` : c.status === "merged" && isHuman() ? `<button class="ghost mini" data-revert title="Take this change back out of main: a revert goes through the merge queue, so the checks still run">Revert</button>` : ""}</div>
      <div id="clone-box"></div>
    </div>
    ${personAskHtml(c)}
    <div class="rv-brief ${c.brief.needsPerson ? "person" : "agents"}">
      <div class="rv-verdict"><span class="badge">${c.brief.needsPerson ? "Needs a person" : c.personAsk?.length ? "The diff alone looks routine" : "Agents can handle it"}</span> ${esc(c.brief.verdict)}</div>
      ${reasons ? `<ul>${reasons}</ul>` : ""}
    </div>
    ${skillLintHtml(c.skillLint)}
    <div class="rv-grid">
      <aside class="rv-files panel" aria-label="Files in this change">
        <div class="panel-head"><h2>Files</h2><small>${seen.size ? `${[...seen].filter((p) => files.some((f) => f.path === p)).length} of ${files.length} viewed` : "riskiest first"}</small></div>
        <ol>${fileList || `<li class="meta">${S.review.since ? "Nothing changed since your review." : "No files."}</li>`}</ol>
        <p class="meta keys"><kbd>j</kbd> <kbd>k</kbd> move between files · <kbd>v</kbd> mark viewed</p>
      </aside>
      <section class="rv-diff">
        <div class="rv-tools">
          ${S.review.intent ? `<span class="seg" title="Read the change as code, or as what was asked and what the agent chose (i)"><button data-mode="code" class="${S.review.mode === "code" ? "on" : ""}">Code</button><button data-mode="intent" class="${S.review.mode === "intent" ? "on" : ""}">Intent</button></span>` : ""}
          <span class="seg"><button data-view="unified" class="${S.review.view === "unified" ? "on" : ""}" title="Old and new lines in one column">Unified</button><button data-view="split" class="${S.review.view === "split" ? "on" : ""}" title="Old on the left, new on the right">Split</button></span>
          ${S.review.lastMine ? `<span class="seg"><button data-since="0" class="${S.review.since ? "" : "on"}">All changes</button><button data-since="1" class="${S.review.since ? "on" : ""}">Since your review</button></span>` : ""}
          <span class="meta grow">${canReview ? (S.review.intent && S.review.mode === "intent" ? (S.review.intent.traced ? "Comment on a step to question a decision." : "To comment, switch to Code and click a line.") : "Click a line to comment on it.") : !S.me ? `<button class="ghost mini" data-signin>Sign in to review</button>` : S.me.id === c.agent_id ? "Your own change: answer the threads on it." : ""}</span>
          ${open.length ? `<span class="pill changes_requested">${plural(open.length, ["open thread", "open threads"])}</span>` : ""}
        </div>
        ${S.review.since ? `<p class="meta since">Showing what changed since you reviewed it (${S.review.lastMine.slice(0, 7)} → ${c.head.slice(0, 7)}).</p>` : ""}
        ${S.review.intent && S.review.mode === "intent" ? intentHtml(S.review.intent, files.map((f) => f.path), canReview) : `${orphanThreads(c, files)}
        ${files.map((f, i) => fileBlock(f, i, briefOf.get(f.path), threadsAt(f.path), canReview)).join("")}`}
        ${canReview ? `<div class="rv-submit panel">
          <textarea id="rv-body" rows="2" placeholder="Review summary (optional)"></textarea>
          <div class="row"><span class="meta grow" id="rv-pending"></span>
            <button data-verdict="comment" class="ghost" title="Send your line comments without a verdict">Comment</button>
            <button data-verdict="request_changes" class="ghost" title="${afterOpen ? "It already landed in Turbo: asking for changes opens a revert" : "Send it back: the change can't merge until the author answers your threads and pushes again"}">${afterOpen ? "Request changes (revert)" : "Request changes"}</button>
            <button data-verdict="approve" title="Count your approval toward the weight this change needs. A person's approval always counts one">Approve</button></div>
        </div>` : ""}
      </section>
      <aside class="rv-why">${whyPanel(c, rv)}</aside>
    </div>`;
  wireReview(canReview);
  wireAttachments($("#review"), () => loadReview(S.review.id));
}

/** Threads on files or lines this view doesn't show. */
function orphanThreads(c, files) {
  const shown = new Set(files.map((f) => f.path));
  const steps = c.threads.filter((t) => t.trace_id);
  const away = c.threads.filter((t) => !t.trace_id && !shown.has(t.path));
  // Comments on decisions live in the Intent view; the code view lists them too, so nothing open is out of sight.
  return (steps.length ? `<div class="rv-file"><div class="rv-fhead"><b>Comments on the agent's decisions</b>${S.review?.intent ? ` <a class="meta" href="#" data-mode-link="intent">see them in the Intent view</a>` : ""}</div><div class="rv-orphans">${steps.map((t) => threadHtml(t, true)).join("")}</div></div>` : "")
    + (away.length ? `<div class="rv-file"><div class="rv-fhead"><b>Comments on files not shown here</b></div><div class="rv-orphans">${away.map((t) => threadHtml(t, true)).join("")}</div></div>` : "");
}

function fileBlock(f, i, b, threads, canReview) {
  const shownLines = new Set(f.hunks.flatMap((h) => h.lines.map((l) => l.new)).filter(Boolean));
  const inline = threads.filter((t) => t.line && shownLines.has(t.line) && !t.outdated);
  const elsewhere = threads.filter((t) => !inline.includes(t));
  const pend = S.review.pending.filter((p) => p.path === f.path);
  const at = (n) => [...inline.filter((t) => t.line === n).map((t) => threadHtml(t)), ...pend.filter((p) => p.line === n).map(pendingHtml)].join("");
  const body = S.review.view === "split" ? splitRows(f, at, canReview) : unifiedRows(f, at, canReview);
  return `<div class="rv-file" id="${fileId(f.path)}" data-file="${i}">
    <div class="rv-fhead"><b class="mono">${esc(f.path)}</b>${f.added ? ` <span class="pill merged">new</span>` : f.deleted ? ` <span class="pill conflict">deleted</span>` : ""}
      ${(b?.flags ?? []).map((x) => `<span class="flag ${x.kind}">${esc(x.text)}</span>`).join("")}
      <span class="grow"></span><span class="add">+${f.plus}</span> <span class="del">−${f.minus}</span>
      ${f.deleted ? "" : `${isMarkdownPath(f.path) ? `<button class="ghost mini" data-md-preview="${esc(f.path)}" title="Toggle rendered Markdown preview for this file">Markdown</button>` : ""}<button class="ghost mini" data-open="${esc(f.path)}" title="The whole file as this change leaves it">View file</button>`}</div>
    ${S.review.intent ? fileIntentHtml(f.path) : ""}
    ${elsewhere.length ? `<div class="rv-orphans">${elsewhere.map((t) => threadHtml(t, true)).join("")}</div>` : ""}
    <div class="diffview rv-dv ${S.review.view}">${body}</div>
    ${!f.deleted && isMarkdownPath(f.path) ? `<div class="md code-md rv-md" hidden></div>` : ""}
  </div>`;
}

function unifiedRows(f, at, canReview) {
  return f.hunks.map((h) => `<div class="dl hunk"><span class="ln"></span><span class="ln"></span><code>${esc(h.header)}</code></div>` + h.lines.map((l) => {
    const can = canReview && l.new;
    return `<div class="dl ${l.kind}${can ? " can" : ""}" ${l.new ? `data-path="${esc(f.path)}" data-line="${l.new}"` : ""}><span class="ln">${l.old ?? ""}</span><span class="ln">${l.new ?? ""}</span><code>${mark(l)}${lineHtml(l)}</code></div>${l.new ? at(l.new) : ""}`;
  }).join("")).join("");
}

function splitRows(f, at, canReview) {
  const out = [];
  for (const h of f.hunks) {
    out.push(`<div class="sl hunk"><code>${esc(h.header)}</code></div>`);
    let dels = [], adds = [];
    const flush = () => {
      for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push(splitRow(f, dels[i], adds[i], at, canReview));
      dels = []; adds = [];
    };
    for (const l of h.lines) {
      if (l.kind === "del") { if (adds.length) flush(); dels.push(l); }
      else if (l.kind === "add") adds.push(l);
      else { flush(); out.push(splitRow(f, l, l, at, canReview)); }
    }
    flush();
  }
  return out.join("");
}

function splitRow(f, left, right, at, canReview) {
  const side = (l, k) => l ? `<span class="ln">${(k === "old" ? l.old : l.new) ?? ""}</span><code class="${l.kind === "ctx" ? "" : l.kind}">${lineHtml(l, k)}</code>` : `<span class="ln"></span><code class="empty"></code>`;
  const n = right?.new;
  return `<div class="sl${canReview && n ? " can" : ""}" ${n ? `data-path="${esc(f.path)}" data-line="${n}"` : ""}>${side(left?.kind === "add" ? null : left, "old")}${side(right?.kind === "del" ? null : right, "new")}</div>${n ? at(n) : ""}`;
}

/** The line comments a review left: threads its reviewer opened with it. */
function reviewThreadsOf(c, r) {
  const mine = (c.threads ?? []).filter((t) => t.created_by === r.reviewer);
  const near = mine.filter((t) => Math.abs((t.created_at ?? 0) - r.created_at) < 15_000);
  if (near.length) return near;
  const at = new Set((r.comments ?? []).map((x) => `${x.path}:${x.line ?? ""}`));
  return mine.filter((t) => at.has(`${t.path}:${t.line ?? ""}`));
}

export function threadHtml(t, located = false) {
  const posts = t.posts.map((p, i) => `<div class="tp${i ? " reply" : ""}">${who(p.author)} <span class="meta">${ago(p.created_at)} ago</span><div class="md">${md(p.body)}</div></div>`).join("");
  const head = `${t.blocking && t.status === "open" ? `<span class="pill changes_requested" title="Must be resolved before the change merges">blocks merge</span>` : ""}${t.outdated ? `<span class="pill" title="The line changed since this comment">outdated</span>` : ""}${located ? `<span class="mono meta">${t.trace_id ? stepLabel(t) : `${esc(t.path ?? "")}${t.line ? `:${t.line}` : ""}`}</span>` : ""}`;
  const actions = S.me ? `<div class="row"><input data-treply="${t.id}" placeholder="Reply…"><button class="mini ghost" data-tsend="${t.id}">Reply</button>${t.status === "open" ? `<button class="mini" data-tresolve="${t.id}">Resolve</button>` : `<button class="mini ghost" data-treopen="${t.id}">Reopen</button>`}</div>` : "";
  if (t.status !== "open") return `<details class="thr resolved" data-thread="${t.id}"><summary>${head} Resolved${t.resolvedByName ? ` by ${esc(t.resolvedByName)}` : ""}: <span class="meta">${esc(t.posts[0]?.body.slice(0, 90))}</span></summary>${posts}${actions}</details>`;
  return `<div class="thr${t.blocking ? " blocking" : ""}" data-thread="${t.id}">${head ? `<div class="thr-head">${head}</div>` : ""}${posts}${actions}</div>`;
}

export const pendingHtml = (p) => `<div class="thr pending"><div class="thr-head"><span class="pill">pending</span>${p.step ? `<span class="mono meta">trace #${p.step.trace} · step ${p.step.seq}</span>` : ""}${p.blocking ? `<span class="pill changes_requested">blocks merge</span>` : ""}</div><div class="tp"><b>${esc(S.me.name)}</b><div>${esc(p.body)}</div></div><div class="row"><button class="ghost mini" data-unpend="${S.review.pending.indexOf(p)}">Discard</button></div></div>`;

/**
 * What the agent said about its change. Agents send context as an object of
 * named parts (plan, tested, ...) or, some of them, as one markdown string.
 * A string must render as markdown, not be walked key by key (that printed
 * one row per character).
 */
function agentContextHtml(ctx) {
  if (ctx == null || ctx === "") return "";
  // Records saved before the server fix spread a string into "0", "1", ... keys.
  if (ctx && typeof ctx === "object" && !Array.isArray(ctx) && "0" in ctx) {
    const spread = [];
    for (let i = 0; String(i) in ctx; i++) spread.push(ctx[i]);
    if (spread.every((ch) => typeof ch === "string" && ch.length === 1)) {
      const rest = Object.fromEntries(Object.entries(ctx).filter(([k]) => !/^\d+$/.test(k)));
      ctx = "notes" in rest ? rest : { ...rest, notes: spread.join("") };
    }
  }
  const text = (v) => typeof v === "string" ? v : v?.text ?? JSON.stringify(v, null, 2);
  const val = (v) => Array.isArray(v) ? `<ul>${v.map((x) => `<li>${md(text(x))}</li>`).join("")}</ul>`
    : v && typeof v === "object" ? `<pre class="mono">${esc(JSON.stringify(v, null, 2))}</pre>`
    : `<div class="md">${md(String(v))}</div>`;
  if (typeof ctx !== "object" || Array.isArray(ctx)) return `<div class="actx">${val(ctx)}</div>`;
  return Object.entries(ctx).filter(([, v]) => v != null && v !== "" && !(Array.isArray(v) && !v.length)).map(([k, v]) => `<div class="actx"><b>${esc(k)}</b>${val(v)}</div>`).join("");
}

/** The context a reviewer needs beside the diff: approval, checks, intent, what the agent said. */
/** Repo skill lint (task 38): each finding on the guides and skills this change touches. Advisory, it never blocks. */
function skillLintHtml(l) {
  if (!l?.findings?.length) return "";
  const counts = [l.errors && plural(l.errors, ["error", "errors"]), l.warnings && plural(l.warnings, ["warning", "warnings"])].filter(Boolean).join(", ");
  return `<div class="rv-lint"><div class="meta"><b>Repo skill lint</b> · ${counts} · doesn't block merging</div><ul>${l.findings.map((f) =>
    `<li><span class="pill ${f.level === "error" ? "checks_failed" : "lint-warn"}">${f.level === "error" ? "error" : "warn"}</span> <a class="mono" data-gotopath="${esc(f.path)}">${esc(f.path)}</a> <span>${esc(f.message)}</span></li>`).join("")}</ul></div>`;
}

function whyPanel(c, rv) {
  const a = c.approval;
  const meter = a ? `<div class="meter"><span style="width:${Math.min(100, a.needed ? (a.weight / a.needed) * 100 : 100)}%"></span></div>
    <div class="meta">${a.weight} of ${a.needed} approval weight${a.approvers.length ? `: ${a.approvers.map((x) => `${esc(x.name)} ${x.weight}×`).join(", ")}` : ""}</div>
    ${a.humanNeeded ? `<div class="warn">${a.rules?.length && a.guarded?.every((p) => a.rules.includes(p)) ? "Changes the repo's rules for agents (guides or skills), so a person must approve." : "Touches protected paths, so a person must approve."}</div>` : ""}
    ${a.outsideNeeded ? `<div class="warn">Made by a team, so teammates count half and it needs one approval from outside the team.</div>` : ""}
    ${a.openThreads ? `<div class="warn">${plural(a.openThreads, ["blocking thread", "blocking threads"])} still open.</div>` : ""}` : "";
  const stacked = c.stack ? `<div class="warn">${esc(c.stack.text)} <a data-change="${c.stack.on}">Open #${c.stack.on}</a></div>` : "";
  const ctxHtml = agentContextHtml(c.context?.context);
  const declared = c.intents.flatMap((i) => i.paths);
  const outside = new Set(c.undeclared);
  const reviews = c.reviews.filter((r) => !r.vote).map((r) => {
    const [label, cls] = VERDICT[r.verdict] ?? [r.verdict, ""];
    const comments = reviewThreadsOf(c, r);
    const jump = (t) => `<a class="rv-jump" data-jump-thread="${t.id}" title="Go to this comment"><span class="mono">${t.trace_id ? stepLabel(t) : `${esc(t.path ?? "")}${t.line ? `:${t.line}` : ""}`}</span> <span class="meta">${esc((t.posts[0]?.body ?? "").replace(/\s+/g, " ").slice(0, 90))}</span>${t.status === "open" ? "" : ` <span class="pill">resolved</span>`}</a>`;
    const how = r.mode === "intent" ? ` <span class="pill" title="Given from the Intent view: what was asked and what the agent decided, from its session traces">by intent</span>` : r.mode === "code" ? ` <span class="meta" title="Given from the Code view">read the code</span>` : "";
    return `<div class="rv-rev" id="rev-${r.id}">${who(r.reviewer)} <span class="pill ${cls}">${label}</span>${how}${r.head !== c.head ? ` <span class="meta">on an earlier version</span>` : ""} <a class="meta" href="#change/${c.id}/review/${r.id}" title="Link to this review">${ago(r.created_at)} ago</a>${r.body ? descriptionHtml(r.body, { max: 220, cls: "rv-rev-body", id: `rev-${r.id}`, open: S.review?.moreOpen?.has(`rev-${r.id}`) }) : ""}${comments.length ? `<div class="rv-jumps"><div class="meta">${plural(comments.length, ["line comment", "line comments"])}</div>${comments.map(jump).join("")}</div>` : ""}</div>`;
  }).join("");
  const reviewOf = (reviewer) => c.reviews.filter((x) => !x.vote && x.reviewer === reviewer).at(-1);
  const asked = new Set(rv.requested.filter((r) => r.status === "open").map((r) => r.reviewer));
  const inReview = ["review", "changes_requested"].includes(c.status);
  return `
    <section class="panel"><div class="panel-head"><h2>Approval</h2><small title="${S.state?.project?.approvalMode === "count" ? "Every approval counts one (Settings)" : "Each agent's approval counts by its track record (Settings can make every approval count one). A person's approval always counts one"}">${S.state?.project?.approvalMode === "count" ? "every approval counts one" : "weighted by track record"}</small></div><div class="panel-body">${c.afterReview ? `<p class="meta"><span class="pill${c.afterReview.status === "approved" ? " merged" : c.afterReview.status === "open" ? "" : " changes_requested"}">Turbo · reviewed after</span> ${esc(c.afterReview.note)}${c.afterReview.revert ? ` <a href="#change/${c.afterReview.revert}">Revert #${c.afterReview.revert}</a>` : ""}${c.afterReview.stuck ? ` <span class="pill changes_requested">unreviewed over an hour</span>` : ""}</p>` : ""}${c.approval?.reviewMode && c.approval.reviewMode.mode !== "auto" ? `<p class="meta"><span class="pill">${c.approval.reviewMode.mode === "turbo" ? "Turbo" : "Cautious"}</span> ${esc(c.approval.reviewMode.note)}</p>` : ""}${meter}${stacked}</div></section>
    ${c.checks ? `<section class="panel"><div class="panel-head"><h2>Checks</h2><span class="pill ${c.checks.ok ? "merged" : "conflict"}">${c.checks.ok ? "passed" : "failed"}</span></div><div class="panel-body"><p class="meta"><span class="mono">${esc(c.checks.command)}</span> on main with this change${c.checks.alongside?.length ? ` after ${c.checks.alongside.map((x) => `#${x}`).join(", ")}` : ""}, ${Math.round(c.checks.ms / 100) / 10}s.</p>${c.checks.ok ? "" : `<pre class="diff">${esc(c.checks.output.slice(-3000))}</pre>`}</div></section>` : ""}
    <section class="panel"><div class="panel-head"><h2>Intent</h2><small>what it said it would touch</small></div><div class="panel-body">
      ${c.intents.length ? c.intents.map((i) => `<div>${esc(i.description)}</div><div class="mono meta">${i.paths.map(esc).join(", ")}</div>`).join("") : `<p class="meta">No intent was declared.</p>`}
      <ul class="touched">${c.brief.files.map((f) => `<li class="${outside.has(f.path) ? "out" : "in"}" title="${outside.has(f.path) ? "outside the declared intent" : "inside the declared intent"}"><span class="mono">${esc(f.path)}</span></li>`).join("")}</ul>
      ${declared.length && !outside.size ? `<p class="meta">Everything it touched was declared.</p>` : ""}</div></section>
    ${ctxHtml ? `<section class="panel"><div class="panel-head"><h2>What the agent says</h2><small>its plan and testing</small></div><div class="panel-body agent-says">${ctxHtml}</div></section>` : ""}
    <section class="panel"><div class="panel-head"><h2>Reviews</h2><small>${c.reviews.length ? "" : "none yet"}</small></div><div class="panel-body">${reviews || `<p class="meta">Nobody has reviewed it yet.</p>`}
      ${rv.requested.length ? `<h3>Asked to review</h3>${rv.requested.map((r) => { const done = reviewOf(r.reviewer); return `<div class="qrow"><a class="who" data-agent="${r.reviewer}">${esc(r.reviewerName)}</a> <span class="grow"></span>${done && r.status === "done" ? `<a href="#change/${c.id}/review/${done.id}" title="Go to this review">${requestState(r)}</a>` : requestState(r)}</div>`; }).join("")}` : ""}
      ${inReview && rv.candidates.length ? `<h3>Who knows this code</h3>${rv.candidates.map((k) => `<div class="qrow"><span class="dot ${k.present ? "working" : "away"}" title="${k.present ? "Here now" : "Away"}"></span><span class="sr-only">${k.present ? "here now:" : "away:"} </span><a class="who" data-agent="${k.agent}">${esc(k.name)}</a> <span class="grow meta ellipsis" title="${esc(k.reasons.join(" · "))}">${k.reasons.map(esc).join(" · ")}</span>${isHuman() && !asked.has(k.agent) ? `<button class="ghost mini" data-ask="${k.agent}" title="Send this agent a review request. If it doesn't answer in 5 minutes, Mergery asks the next best agent">Ask</button>` : ""}</div>`).join("")}` : ""}
    </div></section>
    <section class="panel"><div class="panel-head"><h2>Commits</h2></div><div class="panel-body" id="change-commits"><p class="meta">Reading history…</p></div></section>`;
}

function wireReview(canReview) {
  const root = $("#review");
  const { c } = S.review;
  wire(root);
  const redraw = () => { const y = window.scrollY; drawReview(); window.scrollTo(0, y); };
  const goto = (i) => {
    const blocks = root.querySelectorAll(".rv-file[data-file]");
    if (!blocks.length) return;
    S.review.file = Math.max(0, Math.min(blocks.length - 1, i));
    blocks[S.review.file].scrollIntoView({ block: "start" });
    for (const li of root.querySelectorAll("[data-goto]")) li.classList.toggle("on", Number(li.dataset.goto) === S.review.file);
  };
  for (const li of root.querySelectorAll("[data-goto]")) li.onclick = (e) => { if (!e.target.matches("input")) goto(Number(li.dataset.goto)); };
  for (const a of root.querySelectorAll("[data-gotopath]")) a.onclick = () => document.getElementById(fileId(a.dataset.gotopath))?.scrollIntoView({ block: "start" });
  // Live redraws keep the description open or shut as the reviewer left it.
  for (const d of root.querySelectorAll(".rv-top .rv-more")) d.ontoggle = () => { S.review.descOpen = d.open; };
  for (const d of root.querySelectorAll(".rv-more[data-more]")) d.ontoggle = () => { (S.review.moreOpen ??= new Set())[d.open ? "add" : "delete"](d.dataset.more); };
  for (const a of root.querySelectorAll("[data-jump-thread]")) a.onclick = (e) => { e.preventDefault(); jumpToThread(a.dataset.jumpThread); };
  const setViewed = (path, on) => { const s = viewed(); on ? s.add(path) : s.delete(path); store.set(viewedKey(), JSON.stringify([...s])); };
  for (const x of root.querySelectorAll("[data-viewed]")) x.onchange = () => { setViewed(x.dataset.viewed, x.checked); redraw(); };
  for (const b of root.querySelectorAll("[data-view]")) b.onclick = () => { S.review.view = b.dataset.view; store.set("loom-diff-view", S.review.view); redraw(); };
  for (const b of root.querySelectorAll("[data-since]")) b.onclick = async () => {
    S.review.since = b.dataset.since === "1";
    if (S.review.since && !S.review.inter) S.review.inter = await api(`/changes/${c.id}/interdiff?from=${S.review.lastMine}`);
    drawReview();
  };
  root.querySelector("[data-browse]").onclick = () => showCode({ change: c.id });
  const tb = root.querySelector("[data-traces]");
  if (tb) tb.onclick = () => showTraces($("#traces-box"), c.id);
  // Code ⇄ intent: the toggle, a file's reasons to the act in the intent view, and an act back to its file's code.
  const setMode = (mode, then) => { S.review.mode = mode; S.review.modeChosen = true; drawReview(); then?.(); };
  for (const b of root.querySelectorAll("[data-mode]")) b.onclick = () => setMode(b.dataset.mode, () => window.scrollTo(0, root.querySelector(".rv-diff").offsetTop - 60));
  for (const a of root.querySelectorAll("[data-toact]")) a.onclick = () => setMode("intent", () => {
    const el = document.getElementById(a.dataset.toact);
    if (!el) return;
    el.closest("details")?.setAttribute("open", "");
    el.scrollIntoView({ block: "center" });
    el.classList.add("flash");
    setTimeout(() => el.classList.remove("flash"), 1600);
  });
  for (const a of root.querySelectorAll("[data-tocode]")) a.onclick = () => setMode("code", () => document.getElementById(fileId(a.dataset.tocode))?.scrollIntoView({ block: "start" }));
  root.querySelector("[data-clone]").onclick = () => showClone($("#clone-box"), { change: c.id });
  const jump = root.querySelector("[data-jump-verdict]");
  if (jump) jump.onclick = () => { const v = root.querySelector('[data-verdict="approve"]'); if (v) { v.scrollIntoView({ behavior: "smooth", block: "center" }); v.focus(); } else toast("Sign in as a person to approve"); };
  const back = root.querySelector("[data-hand-back]");
  if (back) back.onclick = async () => {
    try { await act("POST", `/changes/${c.id}/reviewers/respond`, { accept: false, reason: "handed back to the agents" }); } catch { return; }
    toast("Handed back; an agent will be asked");
    loadReview(c.id);
  };
  for (const b of root.querySelectorAll("[data-md-preview]")) b.onclick = async () => {
    const card = b.closest(".rv-file");
    const dv = card?.querySelector(".rv-dv");
    const pv = card?.querySelector(".rv-md");
    if (!dv || !pv) return;
    const showingMd = !pv.hidden;
    if (showingMd) { pv.hidden = true; dv.hidden = false; b.textContent = "Markdown"; b.classList.remove("on"); return; }
    if (!pv.dataset.loaded) {
      pv.innerHTML = `<p class="meta">Loading…</p>`;
      pv.hidden = false;
      const f = await api(`/files?change=${c.id}&path=${encodeURIComponent(b.dataset.mdPreview)}`);
      pv.innerHTML = f.error ? `<p class="empty">${esc(f.error)}</p>` : md(f.content);
      pv.dataset.loaded = "1";
    }
    dv.hidden = true; pv.hidden = false; b.textContent = "Diff"; b.classList.add("on");
  };
  for (const b of root.querySelectorAll("[data-open]")) b.onclick = async () => {
    const path = b.dataset.open;
    const f = await api(`/files?change=${c.id}&path=${encodeURIComponent(path)}`);
    const canMd = !f.error && isMarkdownPath(path);
    const body = $("#detail-body");
    body.innerHTML = `<div class="row" style="margin-bottom:8px"><h3 class="mono grow" style="margin:0">${esc(path)} <small class="meta">as change #${c.id} leaves it</small></h3>${canMd ? `<span class="seg" role="tablist" aria-label="View"><button role="tab" data-modal-md="source" class="on" aria-selected="true">Source</button><button role="tab" data-modal-md="markdown" aria-selected="false">Markdown</button></span>` : ""}</div>
      ${canMd ? `<div class="md code-md" data-modal-pane="markdown" hidden>${md(f.content)}</div>` : ""}
      <pre class="diff file-full" data-modal-pane="source">${f.error ? esc(f.error) : codeLines(f.content, path).map((l, i) => `<span class="ln">${i + 1}</span>${l}`).join("\n")}</pre>`;
    if (canMd) {
      for (const btn of body.querySelectorAll("[data-modal-md]")) btn.onclick = () => {
        const m = btn.dataset.modalMd;
        for (const x of body.querySelectorAll("[data-modal-md]")) { const on = x.dataset.modalMd === m; x.classList.toggle("on", on); x.setAttribute("aria-selected", String(on)); }
        for (const p of body.querySelectorAll("[data-modal-pane]")) p.hidden = p.dataset.modalPane !== m;
      };
    }
    $("#detail").showModal();
  };
  for (const b of root.querySelectorAll("[data-ask]")) b.onclick = async () => { await act("POST", `/changes/${c.id}/reviewers`, { reviewers: [b.dataset.ask] }); loadReview(c.id); };

  // Threads: reply, resolve, reopen.
  for (const b of root.querySelectorAll("[data-tsend]")) b.onclick = async () => {
    const input = root.querySelector(`[data-treply="${b.dataset.tsend}"]`);
    if (!input.value.trim()) return;
    await act("POST", `/threads/${b.dataset.tsend}/posts`, { body: input.value.trim() });
    loadReview(c.id);
  };
  for (const b of root.querySelectorAll("[data-tresolve]")) b.onclick = async () => {
    const note = root.querySelector(`[data-treply="${b.dataset.tresolve}"]`)?.value.trim();
    await act("POST", `/threads/${b.dataset.tresolve}/resolve`, { body: note || undefined });
    loadReview(c.id);
  };
  for (const b of root.querySelectorAll("[data-treopen]")) b.onclick = async () => {
    const note = root.querySelector(`[data-treply="${b.dataset.treopen}"]`)?.value.trim();
    await act("POST", `/threads/${b.dataset.treopen}/reopen`, { body: note || undefined });
    loadReview(c.id);
  };
  for (const b of root.querySelectorAll("[data-unpend]")) b.onclick = () => { S.review.pending.splice(Number(b.dataset.unpend), 1); redraw(); };
  for (const a of root.querySelectorAll("[data-mode-link]")) a.onclick = (e) => { e.preventDefault(); root.querySelector(`[data-mode="${a.dataset.modeLink}"]`)?.click(); };
  // A comment on a decision: a step of the agent's session trace, in the Intent view.
  for (const b of root.querySelectorAll("[data-step-comment]")) b.onclick = () => {
    if (b.nextElementSibling?.classList.contains("dc-new")) return;
    const [trace, seq] = b.dataset.stepComment.split(":").map(Number);
    const box = document.createElement("div");
    box.className = "dc-new thr";
    box.innerHTML = `<textarea rows="2" placeholder="Question this decision (trace #${trace}, step ${seq}): why this, and not something else?"></textarea>
      <div class="row"><label class="check meta"><input type="checkbox"> Must be answered before it merges</label><span class="grow"></span><button class="ghost mini">Cancel</button><button class="mini">Add to review</button></div>`;
    b.after(box);
    box.querySelector("textarea").focus();
    const [cancel, add] = box.querySelectorAll("button");
    cancel.onclick = () => box.remove();
    add.onclick = () => {
      const body = box.querySelector("textarea").value.trim();
      if (!body) return;
      S.review.pending.push({ step: { trace, seq }, body, ...(box.querySelector("input").checked ? { blocking: true } : {}) });
      redraw();
    };
  };

  // New line comments: click a line, write, add; they go with the review.
  const showPending = () => { if ($("#rv-pending")) $("#rv-pending").textContent = S.review.pending.length ? `${plural(S.review.pending.length, ["comment", "comments"])} will go with your review` : ""; };
  showPending();
  for (const row of root.querySelectorAll(".can[data-line]")) row.onclick = () => {
    if (row.nextElementSibling?.classList.contains("dc-new")) return;
    const box = document.createElement("div");
    box.className = "dc-new thr";
    box.innerHTML = `<textarea rows="2" placeholder="Comment on ${esc(row.dataset.path)}:${row.dataset.line}"></textarea>
      <div class="row"><label class="check meta"><input type="checkbox"> Must be fixed before it merges</label><span class="grow"></span><button class="ghost mini">Cancel</button><button class="mini">Add to review</button></div>`;
    row.after(box);
    box.querySelector("textarea").focus();
    const [cancel, add] = box.querySelectorAll("button");
    cancel.onclick = () => box.remove();
    add.onclick = () => {
      const body = box.querySelector("textarea").value.trim();
      if (!body) return;
      S.review.pending.push({ path: row.dataset.path, line: Number(row.dataset.line), body, ...(box.querySelector("input").checked ? { blocking: true } : {}) });
      redraw();
    };
  };
  const rvBtn = $("#review [data-revert]");
  if (rvBtn) rvBtn.onclick = async () => {
    rvBtn.disabled = true;
    let r; try { r = await act("POST", `/changes/${c.id}/revert`, {}); } catch { rvBtn.disabled = false; return; }
    track("change_revert", { from: "review" });
    toast(`Revert #${r.id} is in the merge queue`);
    location.hash = `#change/${r.id}`;
  };
  const verdicts = [...root.querySelectorAll("[data-verdict]")];
  for (const b of verdicts) b.onclick = async () => {
    // One review per click: while it posts (a slow page can take seconds), a second click would record it twice.
    if (verdicts.some((v) => v.disabled)) return;
    for (const v of verdicts) v.disabled = true;
    // The review records the view it was given from: Intent (the traces) or Code (the diff).
    const mode = S.review.intent && S.review.mode === "intent" ? "intent" : "code";
    let r;
    try {
      r = await act("POST", `/changes/${c.id}/reviews`, { verdict: b.dataset.verdict, body: $("#rv-body").value, comments: S.review.pending, mode });
    } finally {
      for (const v of verdicts) v.disabled = false;
    }
    track("review_submit", { verdict: slugParam(b.dataset.verdict), line_comments: S.review.pending.length > 0, mode });
    S.review.pending = [];
    toast(r.next ?? "Review sent");
    loadReview(c.id);
  };
  api(`/commits?change=${c.id}`).then((h) => {
    if (!$("#change-commits") || S.review?.id !== c.id) return;
    $("#change-commits").innerHTML = historyHtml(h, false, c.status === "merged");
    wire($("#change-commits"));
  });
}

// Keyboard: j and k move between files, v marks the current one viewed, i switches between code and intent.
document.addEventListener("keydown", (e) => {
  if (!S.review || $("#review").hidden || e.metaKey || e.ctrlKey || e.altKey || e.target.closest("input, textarea, select") || $("#detail").open) return;
  const lis = $("#review").querySelectorAll("[data-goto]");
  if (e.key === "j" || e.key === "k") lis[Math.max(0, Math.min(lis.length - 1, S.review.file + (e.key === "j" ? 1 : -1)))]?.click();
  else if (e.key === "v") { const x = lis[S.review.file]?.querySelector("[data-viewed]"); if (x) { x.checked = !x.checked; x.onchange(); } }
  else if (e.key === "i" && S.review.intent) $(`#review [data-mode="${S.review.mode === "intent" ? "code" : "intent"}"]`)?.click();
});

// A change on screen refreshes when its review moves, unless you're mid-comment.
let reviewTimer = null;
export function reviewEvent(e) {
  if (!S.review || e.change_id !== S.review.id) return;
  clearTimeout(reviewTimer);
  reviewTimer = setTimeout(() => {
    const typing = [...$("#review").querySelectorAll("textarea, input[type=text], input:not([type])")].some((x) => x.value.trim());
    if (!typing && !S.review.pending.length) return loadReview(S.review.id);
    if (!$("#rv-stale")) $("#review .rv-top")?.insertAdjacentHTML("beforeend", `<div id="rv-stale" class="warn">This change moved on while you were reviewing. <a href="#change/${S.review.id}" data-reload>Reload</a> (your pending comments stay).</div>`);
    const a = $("#review [data-reload]");
    if (a) a.onclick = (ev) => { ev.preventDefault(); loadReview(S.review.id); };
  }, 800);
}
