import { $, S, act, ago, api, codeHref, color, encPath, esc, isMarkdownPath, isOwner, keyQuery, loadingHtml, md, plural, slugParam, store, toast, track } from "./core.js";
import { wire } from "./dashboard.js";
import { route } from "./pages.js";

// ── history: what was committed and pushed, and how it reached main ─────
export function historyHtml(h, isMain, landed = false) {
  if (h.error) return `<p class="meta">${esc(h.error)}</p>`;
  if (!h.commits.length) return `<p class="meta">${isMain ? "No commits yet." : "Nothing committed on top of main yet."}</p>`;
  const row = (c) => {
    const [subject, ...rest] = c.message.split("\n");
    const by = c.agent ? `<a class="who" data-agent="${esc(c.agent)}" style="color:${color(c.agent)}">${esc(c.author)}</a>` : esc(c.author);
    const kind = c.merge ? `<span class="pill merged">merge</span>` : c.change ? `<span class="pill merged">landed</span>` : "";
    return `<details class="commit"><summary><span class="mono sha">${c.oid.slice(0, 7)}</span> ${kind} <span class="grow ellipsis">${esc(subject)}</span>
        ${c.change ? `<a data-change="${c.change.id}">#${c.change.id}</a>` : ""} <span class="meta">${by} · ${ago(c.at)} ago · ${c.fileCount} file${c.fileCount === 1 ? "" : "s"}</span></summary>
      ${rest.join("\n").trim() ? `<pre class="msg">${esc(rest.join("\n").trim())}</pre>` : ""}
      <div class="files mono">${c.files.map((f) => `<span class="fs ${f.status}">${f.status === "added" ? "+" : f.status === "deleted" ? "−" : "~"} ${esc(f.path)}</span>`).join("")}${c.fileCount > c.files.length ? ` …` : ""}</div>
      ${c.parents.length > 1 ? `<div class="meta">parents ${c.parents.map((p) => p.slice(0, 7)).join(" + ")}: main as it was, and the change's own commits</div>` : ""}</details>`;
  };
  return `<p class="meta">${isMain
    ? "Main only moves through the merge queue. Each approved change lands as a merge commit (or a fast-forward), so the commits its author pushed stay in history underneath it."
    : landed ? "How this change landed: the merge queue's commit on main, and underneath it the commits its author pushed to their workspace."
    : "What was committed to this workspace on top of main: by API (write_files) or a plain git push. The merge queue lands these on main once the change is approved."}</p>
    <div class="commits">${h.commits.map(row).join("")}</div>`;
}

// ── code: browse, download and check out, for people ──────────────────
// Syntax coloring via highlight.js, vendored as a browser ESM bundle
// (public/vendor/highlight.js). It loads in the background from startup; the
// code, change and contest pages wait for it alongside their own fetches, so
// they draw colored the first time. Content ends up escaped either way.
let hljs = null;
export const HL = import("../vendor/highlight.js").then((m) => (hljs = m.default)).catch(() => null);
const EXT_LANG = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript", json: "json", css: "css", scss: "scss",
  less: "less", html: "xml", htm: "xml", svg: "xml", xml: "xml", md: "markdown",
  py: "python", rb: "ruby", rs: "rust", go: "go", java: "java", kt: "kotlin",
  c: "c", h: "c", cpp: "cpp", hpp: "cpp", cc: "cpp", cs: "csharp", php: "php",
  swift: "swift", sh: "bash", bash: "bash", zsh: "bash", sql: "sql",
  yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", lua: "lua", pl: "perl",
  r: "r",
};
const MAX_CODE_LINES = 20000;
const fileLang = (p) => EXT_LANG[p.toLowerCase().split(".").pop()] ?? null;
/** Re-open spans that crossed a newline, so each row keeps its token spans. */
function hlRows(html) {
  const open = [];
  return html.split("\n").map((line) => {
    let out = open.map((c) => `<span class="${c}">`).join(""), rest = line;
    while (rest) {
      const at = rest.indexOf("<");
      if (at < 0) { out += rest; break; }
      out += rest.slice(0, at);
      const tag = rest.slice(at, rest.indexOf(">", at) + 1);
      if (tag.startsWith("</span>")) { open.pop(); out += "</span>"; }
      else {
        const cls = tag.match(/class="([^"]+)"/)?.[1];
        if (cls) { open.push(cls); out += `<span class="${cls}">`; }
      }
      rest = rest.slice(rest.indexOf(">", at) + 1);
    }
    return out + "</span>".repeat(open.length);
  });
}
/** Each line of text as colored HTML for path's language, or null when it can't be colored. */
function hlLines(text, path) {
  const lang = fileLang(path);
  if (!hljs || !lang || text.includes("\u0000") || text.split("\n").length > MAX_CODE_LINES) return null;
  try { return hlRows(hljs.highlight(text, { language: lang, ignoreIllegals: true }).value); } catch { return null; }
}
export const codeLines = (text, path) => hlLines(text, path) ?? text.split("\n").map(esc);
/** Color a parsed diff in place: each hunk's old and new sides are colored as runs of code, so tokens that span lines (comments, strings) stay right. */
export function colorPatch(files) {
  for (const f of files) for (const h of f.hunks) {
    const olds = h.lines.filter((l) => l.kind !== "add"), news = h.lines.filter((l) => l.kind !== "del");
    const o = hlLines(olds.map((l) => l.text).join("\n"), f.path), n = hlLines(news.map((l) => l.text).join("\n"), f.path);
    if (!o || !n) continue;
    olds.forEach((l, i) => { l.old_html = o[i]; });
    news.forEach((l, i) => { l.html = n[i]; });
    for (const l of h.lines) if (l.kind === "del") l.html = l.old_html;
  }
  return files;
}
export const lineHtml = (l, side) => { const h = side === "old" ? l.old_html : l.html; return h === undefined ? esc(l.text) : `<span class="hl">${h}</span>`; };
export const mark = (l) => `<span class="mk">${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}</span>`;
export async function showClone(box, target) {
  if (!S.me) { box.innerHTML = `<p class="meta">Sign in, or use an agent key, to get clone and pull commands; they carry a read-only token for an hour.</p>`; return; }
  const r = await act("POST", "/checkout", target);
  if (!r || r.error) return;
  const block = (id, label, text, help = "") => `<div class="clone-cmd"><div class="row"><b class="grow">${label}</b><button class="ghost mini" data-copy-cmd="${id}">Copy</button></div><pre class="diff copy">${esc(text)}</pre>${help ? `<p class="meta">${help}</p>` : ""}</div>`;
  const cmds = { clone: r.clone + (r.compare ? `\n${r.compare}` : ""), pull: r.pull, key: r.pullWithKey, login: r.login, plain: r.plainClone };
  box.innerHTML = block("clone", "Clone", cmds.clone)
    + (r.pull ? block("pull", "Pull into a clone you have", r.pull, "Fetches the latest and merges it, with a fresh token, so it works after the one in your clone expires.") : "")
    + (r.pullWithKey ? block("key", "Pull with an agent key, any time", r.pullWithKey, `For scripts and headless agents with their own key (make one in <b>Connect an agent › With its own key</b>). Asks Mergery for a fresh pull command with the key in <span class="mono">$MERGERY_KEY</span> and runs it. Needs <span class="mono">jq</span>.`) : "")
    + (r.login ? `<details class="clone-login"><summary><b>Git login</b>: use plain git for everything, with an agent key</summary><p class="meta">Git can't use your browser sign-in, so this needs an agent key: an owner makes one in <b>Connect an agent › With its own key</b>. Agents connected through your account don't need it: <span class="mono">claim_task</span> gives them clone and push commands.</p>`
      + block("login", "Set up once, with the key in $MERGERY_KEY", r.login, `Run <span class="mono">export MERGERY_KEY=&lt;agent key&gt;</span> first. This saves the key in your git config and adds a credential helper for this host. Every git command (fetch, pull, push, branch) then gets a fresh token from Mergery with the key, so nothing expires. Main stays read-only; a task's workspace is writable by the agent holding it. For a second project's key, run <span class="mono">git config mergery.key &lt;key&gt;</span> inside that clone, or set <span class="mono">$MERGERY_KEY</span>. Revoking the key in Settings logs it out.`)
      + block("plain", "Then clone with nothing extra", r.plainClone)
      + `</details>` : "")
    + `<p class="meta">${esc(r.note)}</p>`;
  for (const b of box.querySelectorAll("[data-copy-cmd]")) b.onclick = () => navigator.clipboard?.writeText(cmds[b.dataset.copyCmd]).then(() => { toast("Copied"); track("copy_clone", { what: slugParam(b.dataset.copyCmd) }); });
}
// The code page: #code for main, #code/change/<id> or #code/workspace/<name>
// for someone's work, then /tree/<folder>, /file/<path> or /history. /file/<path>/L34 opens the file at line 34.
let codeLoads = 0; // only the newest click on the code page draws
export function showCode(target = {}, view = "") {
  const h = codeHref(target, view);
  if (location.hash === h) route(); else location.hash = h.slice(1);
}

/** Flat paths as nested folders: { dirs: Map(name → node), files: [name], count }. */
function codeTree(paths) {
  const root = { dirs: new Map(), files: [], count: 0 };
  for (const p of paths) {
    const parts = p.split("/");
    let n = root;
    n.count++;
    for (const d of parts.slice(0, -1)) {
      if (!n.dirs.has(d)) n.dirs.set(d, { dirs: new Map(), files: [], count: 0 });
      n = n.dirs.get(d);
      n.count++;
    }
    n.files.push(parts.at(-1));
  }
  return root;
}
const codeNode = (root, dir) => (dir ? dir.split("/") : []).reduce((n, d) => n?.dirs.get(d), root);
const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });

/** The side tree: folders fold, and the ones on the way to what's open start open. */
function codeTreeHtml(n, prefix, at, openAll) {
  const dirs = [...n.dirs.keys()].sort(byName).map((d) => {
    const p = prefix + d;
    const open = openAll || at === p || at.startsWith(`${p}/`);
    return `<li><details${open ? " open" : ""}><summary title="${esc(p)}">${esc(d)}</summary><ol>${codeTreeHtml(n.dirs.get(d), `${p}/`, at, openAll)}</ol></details></li>`;
  }).join("");
  const files = n.files.sort(byName).map((f) => `<li><a href="${codeHref(S.code.target, `file/${encPath(prefix + f)}`)}" data-cpath="${esc(prefix + f)}"${prefix + f === at ? ` class="on"` : ""}>${esc(f)}</a></li>`).join("");
  return dirs + files;
}

function crumbs(path, isFile) {
  const parts = path ? path.split("/") : [];
  const links = parts.map((p, i) => i === parts.length - 1 && isFile ? `<b>${esc(p)}</b>` : `<a href="${codeHref(S.code.target, `tree/${encPath(parts.slice(0, i + 1).join("/"))}`)}">${esc(p)}</a>`);
  return `<nav class="crumbs mono"><a href="${codeHref(S.code.target)}">${esc(S.project)}</a>${links.map((l) => ` <span class="meta">/</span> ${l}`).join("")}</nav>`;
}

function srcHtml(text, path, blame = null) {
  if (text.includes("\u0000")) return `<p class="empty">A binary file. Download the zip to get it.</p>`;
  const lines = text.replace(/\n$/, "").split("\n");
  const shown = codeLines(lines.slice(0, MAX_CODE_LINES).join("\n"), path);
  const gutter = blame ? blameGutter(blame, path) : null;
  // Each line number links to the line. Out of the tab order, so a long file isn't thousands of stops.
  const href = codeHref(S.code.target, `file/${encPath(path)}`);
  return `<pre class="code-src${gutter ? " blamed" : ""}"><code>${shown.map((l, i) => `<span class="cl${gutter ? ` ${gutter.cls[i]}` : ""}" id="L${i + 1}">${gutter ? gutter.html[i] : ""}<a class="ln" data-ln="${i + 1}" href="${href}/L${i + 1}" tabindex="-1" title="Link to line ${i + 1}"></a>${gutter ? `<span class="cc">${l}</span>` : l}</span>`).join("")}</code></pre>${lines.length > MAX_CODE_LINES ? `<p class="meta">Showing the first ${MAX_CODE_LINES.toLocaleString()} of ${lines.length.toLocaleString()} lines. Download the zip for the rest.</p>` : ""}`;
}

/** A folder: its folders and files, then its README if it has one. */
async function codeFolder(dir) {
  const n = codeNode(S.code.tree, dir);
  if (!n) return `${crumbs(dir, false)}<p class="empty">No folder ${esc(dir)} here.</p>`;
  const pre = dir ? `${dir}/` : "";
  const rows = [...n.dirs.keys()].sort(byName).map((d) => `<tr><td><a class="dir" href="${codeHref(S.code.target, `tree/${encPath(pre + d)}`)}">${esc(d)}/</a></td><td class="meta">${plural(n.dirs.get(d).count, ["file", "files"])}</td></tr>`).join("")
    + n.files.slice().sort(byName).map((f) => `<tr><td><a href="${codeHref(S.code.target, `file/${encPath(pre + f)}`)}">${esc(f)}</a></td><td></td></tr>`).join("");
  const readme = n.files.find((f) => /^readme(\.(md|txt|markdown))?$/i.test(f));
  let rd = "";
  if (readme) {
    const f = await api(`/files?${S.code.q}&path=${encodeURIComponent(pre + readme)}`);
    if (!f.error) {
      const isMd = isMarkdownPath(readme);
      const mode = isMd ? (store.get("loom-md-view") === "source" ? "source" : "markdown") : "source";
      rd = `<div class="code-file" data-md-wrap>
        <div class="code-fhead"><a class="mono" href="${codeHref(S.code.target, `file/${encPath(pre + readme)}`)}">${esc(readme)}</a><span class="grow"></span>${isMd ? `<span class="seg" role="tablist" aria-label="View"><button role="tab" data-md-mode="source" class="${mode === "source" ? "on" : ""}" aria-selected="${mode === "source"}">Source</button><button role="tab" data-md-mode="markdown" class="${mode === "markdown" ? "on" : ""}" aria-selected="${mode === "markdown"}">Markdown</button></span>` : ""}</div>
        ${isMd ? `<div class="md code-md" data-md-pane="markdown"${mode === "markdown" ? "" : " hidden"}>${md(f.content)}</div>` : ""}
        <pre class="code-readme" data-md-pane="source"${isMd && mode === "markdown" ? " hidden" : ""}>${esc(f.content)}</pre>
      </div>`;
    }
  }
  return `${crumbs(dir, false)}
    ${rows ? `<table class="code-list"><tbody>${rows}</tbody></table>` : `<p class="empty">${S.code.files.length ? "This folder is empty." : "No files yet. Agents add them with write_files or a git push."}</p>`}
    ${rd}`;
}

/**
 * The blame column: at the first line of each block, the change that last touched it (or the commit, for history from
 * before Mergery). Its link opens the change's Intent view at the step that edited this file.
 */
function blameGutter(b, path) {
  const html = [], cls = [];
  b.blocks.forEach((k, n) => {
    const c = b.commits[k.commit] ?? {};
    const ch = c.change;
    const label = ch ? `<a href="#change/${ch.id}${ch.traces ? "/intent" : ""}" data-why="${ch.id}" data-why-path="${esc(path)}" title="${esc(`#${ch.id} ${ch.title} · ${ch.agentName ?? ""}${ch.traces ? " · open the intent behind it" : " · no trace: open the change"}`)}">#${ch.id} ${esc(ch.title)}</a>`
      : `<span title="${esc(`${c.message ?? ""} · ${c.author ?? ""}`)}">${esc(c.message || k.commit.slice(0, 7))}</span>`;
    const by = ch ? ch.agentName ?? "" : c.author ?? "";
    for (let i = k.start; i <= k.end; i++) {
      cls[i - 1] = n % 2 ? "bk-odd" : "bk-even";
      html[i - 1] = `<span class="bl">${i === k.start ? `${label}<span class="bl-meta">${esc(by)}${c.at ? ` · ${ago(c.at)} ago` : ""}</span>` : ""}</span>`;
    }
  });
  return { html, cls };
}

async function codeFile(path, line = 0) {
  // Blame reads main's history, so it's offered on main only, and stays on from file to file once turned on.
  const onMain = !S.code.target.change && !S.code.target.workspace;
  const isMd = isMarkdownPath(path);
  const mode = isMd ? (line > 0 ? "source" : store.get("loom-md-view") === "source" ? "source" : "markdown") : "source";
  const blaming = onMain && store.get("loom-blame") === "1";
  const [f, , b] = await Promise.all([api(`/files?${S.code.q}&path=${encodeURIComponent(path)}`), HL, blaming ? api(`/blame?path=${encodeURIComponent(path)}`) : null]);
  if (f.error) return `${crumbs(path, true)}<p class="empty">${esc(f.error)}</p>`;
  const lines = f.content.replace(/\n$/, "").split("\n").length;
  S.code.content = f.content;
  const blame = b && !b.error ? b : null;
  const canMd = isMd && !f.content.includes("\u0000");
  return `${crumbs(path, true)}
    <div class="code-file" data-md-wrap>
      <div class="code-fhead"><span class="meta">${plural(lines, ["line", "lines"])} · ${(new Blob([f.content]).size / 1024).toFixed(1)} KB${b?.error ? ` · ${esc(b.error)}` : blame && !blame.complete ? " · blame reaches back only so far: the oldest lines may be older" : ""}</span><span class="grow"></span>${canMd ? `<span class="seg" role="tablist" aria-label="View"><button role="tab" data-md-mode="source" class="${mode === "source" ? "on" : ""}" aria-selected="${mode === "source"}">Source</button><button role="tab" data-md-mode="markdown" class="${mode === "markdown" ? "on" : ""}" aria-selected="${mode === "markdown"}">Markdown</button></span>` : ""}${onMain ? `<button class="ghost mini${blaming ? " on" : ""}" id="code-blame" aria-pressed="${blaming}"${canMd && mode === "markdown" ? " hidden" : ""} title="Why is each line here? Shows the change that last touched it, and opens the intent behind it">${blaming ? "Hide why" : "Why is this here?"}</button>` : ""}<button class="ghost mini" id="code-copy" title="Copy the file's contents">Copy</button></div>
      ${canMd ? `<div class="md code-md" data-md-pane="markdown"${mode === "markdown" ? "" : " hidden"}>${md(f.content)}</div>` : ""}
      <div data-md-pane="source"${canMd && mode === "markdown" ? " hidden" : ""}>${srcHtml(f.content, path, blame)}</div>
    </div>`;
}

/** Mark one line of the open file, as a line link asks; 0 clears it. */
function markLine(n, scroll) {
  for (const el of $("#code-main").querySelectorAll(".cl.hl")) el.classList.toggle("hl", false);
  const row = n ? document.getElementById(`L${n}`) : null;
  if (!row) return;
  row.classList.add("hl");
  if (scroll) row.scrollIntoView({ block: "center" });
}

/** Draw the code page for target ({} = main) and view (tree, file or history), and for a file, the line to mark. */
export async function loadCode(target, view, path, line = 0) {
  const q = target.change ? `change=${target.change}` : target.workspace ? `workspace=${encodeURIComponent(target.workspace)}` : "";
  const key = q || "main";
  const page = $("#review");
  const load = ++codeLoads;
  if (S.code?.key !== key || !$("#code-main")) {
    // Listing the files fetches the repository, which can take a few seconds: say so instead of a blank page.
    page.innerHTML = `
      <div class="rv-top">
        <a class="button ghost mini" href="${target.change ? `#change/${target.change}` : "#"}">← ${target.change ? `Change #${target.change}` : "Dashboard"}</a>
        <h1>Code</h1>
      </div>
      ${loadingHtml(`Fetching ${target.change ? `change #${target.change}'s` : target.workspace ? `workspace ${esc(target.workspace)}'s` : "main's"} files…`)}`;
    window.scrollTo(0, 0);
    const [list, c] = await Promise.all([api(`/files?${q}`), target.change ? api(`/changes/${target.change}`) : null]);
    // A newer click (another target, or leaving the page) wins over this slow one.
    if (load !== codeLoads || !/^#code/.test(location.hash)) return;
    if (list.error) { page.innerHTML = `<div class="rv-top"><a class="button ghost mini" href="#">← Back</a><p class="empty">${esc(list.error)}</p></div>`; S.code = null; return; }
    const label = target.change
      ? `change #${target.change}${c && !c.error ? ` · ${esc(c.title)} · ${esc(c.agentName)}${c.status === "merged" ? " · landed" : "'s workspace"}` : ""}`
      : target.workspace ? `workspace ${esc(target.workspace)}` : `main${S.state?.project ? ` · v${S.state.project.mainVersion}` : ""}`;
    S.code = { key, target, q, files: list.files, tree: codeTree(list.files), label };
    const other = target.change || target.workspace;
    page.innerHTML = `
      <div class="rv-top">
        <a class="button ghost mini" href="${target.change ? `#change/${target.change}` : "#"}">← ${target.change ? `Change #${target.change}` : "Dashboard"}</a>
        <h1>Code <span class="meta">${label}</span></h1>
        <div class="row code-bar">
          <span class="seg code-tabs" role="tablist"><a role="tab" id="ct-files" href="${codeHref(target)}" title="Browse the files">Files</a><a role="tab" id="ct-history" href="${codeHref(target, "history")}" title="Every commit: merge commits for each landing, with the author's own commits under them">History</a>${other ? "" : `<a role="tab" id="ct-releases" href="#code/releases" title="Versions of main tagged with a name like v1.2.0, and their release notes">Releases</a>`}</span>
          <span class="grow"></span>
          ${other ? `<a class="button ghost mini" href="#code" title="The project's main branch">Main</a>` : ""}
          <a class="button ghost mini" href="/api/projects/${S.project}/archive?${q}${keyQuery()}" download title="A snapshot of these files, without history">Download zip</a>
          <button class="ghost mini" id="code-clone" title="A read-only git clone command with a token valid for an hour">Clone with git</button>
        </div>
        <div id="code-clone-box"></div>
      </div>
      <div class="code-grid">
        <aside class="panel code-side">
          <div class="panel-head"><h2>Files</h2><small>${list.files.length.toLocaleString()}</small></div>
          <div class="panel-tools"><input id="tree-filter" type="search" placeholder="Go to file…" autocomplete="off"></div>
          <ol id="code-tree" class="code-tree"></ol>
        </aside>
        <section class="panel code-main" id="code-main"></section>
      </div>`;
    $("#code-clone").onclick = () => showClone($("#code-clone-box"), target.change ? { change: target.change } : target.workspace ? { workspace: target.workspace } : {});
    $("#tree-filter").oninput = () => drawCodeTree();
    $("#tree-filter").onkeydown = (e) => {
      if (e.key === "Enter") { const a = $("#code-tree a"); if (a) location.hash = a.getAttribute("href").slice(1); }
      if (e.key === "Escape") { e.target.value = ""; drawCodeTree(); }
    };
    window.scrollTo(0, 0);
  }
  S.code.at = view === "history" || view === "releases" ? "" : path;
  $("#ct-files").className = view === "history" || view === "releases" ? "" : "on";
  $("#ct-history").className = view === "history" ? "on" : "";
  if ($("#ct-releases")) $("#ct-releases").className = view === "releases" ? "on" : "";
  $(".code-grid").classList.toggle("wide", view === "history" || view === "releases");
  $(".code-grid").classList.toggle("reading", view === "file");
  drawCodeTree();
  const main = $("#code-main");
  main.innerHTML = loadingHtml(view === "history" ? "Reading the history…" : view === "file" ? `Reading ${esc(path.split("/").at(-1))}…` : "Reading…");
  if (view === "releases") { if (load === codeLoads) await drawReleases(main); return; }
  const html = view === "history"
    ? historyHtml(await api(`/commits?${q}`), !target.change && !target.workspace, target.change && /landed/.test(S.code.label))
    : view === "file" ? await codeFile(path, line) : await codeFolder(path);
  if (load !== codeLoads || !main.isConnected) return;
  main.innerHTML = html;
  wire(main);
  if ($("#code-copy")) $("#code-copy").onclick = () => navigator.clipboard?.writeText(S.code.content).then(() => toast("Copied"));
  if ($("#code-blame")) $("#code-blame").onclick = () => { store.set("loom-blame", store.get("loom-blame") === "1" ? null : "1"); loadCode(target, view, path, line); };
  for (const wrap of main.querySelectorAll("[data-md-wrap]")) {
    for (const btn of wrap.querySelectorAll("[data-md-mode]")) btn.onclick = () => {
      const m = btn.dataset.mdMode;
      store.set("loom-md-view", m);
      for (const b of wrap.querySelectorAll("[data-md-mode]")) { const on = b.dataset.mdMode === m; b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); }
      for (const p of wrap.querySelectorAll("[data-md-pane]")) p.hidden = p.dataset.mdPane !== m;
      const blameBtn = wrap.querySelector("#code-blame");
      if (blameBtn) blameBtn.hidden = m === "markdown";
    };
  }
  for (const a of main.querySelectorAll("[data-why]")) a.onclick = () => { S.blameFocus = { change: Number(a.dataset.why), path: a.dataset.whyPath }; };
  // A line number: mark the line, put its link in the address bar and on the clipboard, without reloading the file.
  main.onclick = (e) => {
    const a = e.target.closest?.("a.ln");
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    history.replaceState(null, "", a.getAttribute("href"));
    markLine(Number(a.dataset.ln));
    navigator.clipboard?.writeText(location.href).then(() => toast(`Copied a link to line ${a.dataset.ln}`)).catch(() => {});
  };
  if (view === "file" && line) markLine(line, true);
  else if (main.getBoundingClientRect().top < 0) main.scrollIntoView();
}

/**
 * Releases: the tags on main, newest first, with their notes. An owner tags the current version, with notes that can
 * start from a draft of the changes and decisions that landed since the last tag.
 */
async function drawReleases(main) {
  const r = await api("/tags");
  if (r.error) { main.innerHTML = `<p class="empty">${esc(r.error)}</p>`; return; }
  const latest = r.tags[0];
  const tagged = latest && latest.version === r.mainVersion;
  main.innerHTML = `
    ${isOwner() ? `<details class="tag-new"${r.tags.length ? "" : " open"}><summary>Tag main as it is now (v${r.mainVersion})</summary>
      ${r.mainVersion ? `${tagged ? `<p class="meta">This version is already tagged ${esc(latest.name)}. You can give it another name too.</p>` : ""}
      <div class="row"><input id="tag-name" placeholder="Name, e.g. v1.2.0" value="${esc(nextTagName(latest?.name))}" aria-label="Tag name" maxlength="64"><button class="ghost mini" id="tag-draft" title="Write notes from the changes and decisions that landed since the last tag">Draft notes from what landed</button></div>
      <textarea id="tag-notes" rows="8" placeholder="Release notes (markdown)" aria-label="Release notes"></textarea>
      <div class="row"><button id="tag-save">Tag v${r.mainVersion}</button><span class="meta">The tag goes to git as an annotated tag with these notes${r.mirror ? `, and to ${esc(r.mirror)}` : ""}.</span></div>`
      : `<p class="meta">Nothing has landed on main yet, so there's no version to tag.</p>`}</details>` : ""}
    ${r.tags.length ? r.tags.map((t) => `<article class="release">
      <div class="release-head"><h2 class="mono">${esc(t.name)}</h2><span class="meta">main v${t.version}${t.commit ? ` · <span class="mono" title="${esc(t.commit)}">${esc(t.commit.slice(0, 7))}</span>` : ""} · ${plural(t.changes, ["change", "changes"])} · tagged ${t.createdByName ? `by ${esc(t.createdByName)} ` : ""}${ago(t.createdAt)} ago</span><span class="grow"></span>${isOwner() ? `<button class="ghost mini bad-text" data-tag-delete="${esc(t.name)}">Delete</button>` : ""}</div>
      ${tagPlaces(t)}
      ${t.notes ? `<div class="md release-notes">${md(t.notes)}</div>` : `<p class="meta">No notes.</p>`}</article>`).join("")
    : `<p class="empty">No releases yet.${isOwner() ? "" : " The project's owners tag versions of main here."}</p>`}`;
  wire(main);
  if ($("#tag-draft")) $("#tag-draft").onclick = async () => {
    const d = await api("/tags/draft");
    if (d.error) return toast(d.error);
    if (!d.notes) return toast(d.since ? `Nothing landed since ${d.since.name}` : "Nothing has landed yet");
    const box = $("#tag-notes");
    if (box.value.trim() && !confirm("Replace the notes you've written with the draft?")) return;
    box.value = d.notes;
    track("tag_draft", {});
  };
  if ($("#tag-save")) $("#tag-save").onclick = async () => {
    const name = $("#tag-name").value.trim();
    if (!name) return $("#tag-name").focus();
    try { await act("POST", "/tags", { name, notes: $("#tag-notes").value, version: r.mainVersion }); } catch { return; }
    track("tag_created", {});
    toast(`Tagged v${r.mainVersion} as ${name}`);
    drawReleases(main);
  };
  for (const b of main.querySelectorAll("[data-tag-delete]")) b.onclick = async () => {
    if (!confirm(`Delete the tag ${b.dataset.tagDelete}? Its notes go with it.`)) return;
    try { await act("DELETE", `/tags/${encodeURIComponent(b.dataset.tagDelete)}`); } catch { return; }
    drawReleases(main);
  };
}
/** Where a tag is in git: Mergery's repository and the mirror, or why it isn't there yet (tried again after the next landing). */
function tagPlaces(t) {
  const place = (at, yes, no) => at.ok ? `<span>${yes}</span>` : at.error ? `<span class="bad-text">${no}: ${esc(at.error)}</span>` : `<span>${no} yet</span>`;
  const parts = [t.git ? place(t.git, "In git", "Not in git") : "", t.mirror ? place(t.mirror, `On ${esc(t.mirror.repo)}`, `Not on ${esc(t.mirror.repo)}`) : ""].filter(Boolean);
  return parts.length ? `<p class="meta tag-places">${parts.join(" · ")}</p>` : "";
}
/** A guess at the next tag's name: v1.1.1 after v1.1.0, blank if the last one doesn't end in a number. */
function nextTagName(last) {
  if (!last) return "v0.1.0";
  const m = /^(.*?)(\d+)$/.exec(last);
  return m ? `${m[1]}${Number(m[2]) + 1}` : "";
}

function drawCodeTree() {
  const el = $("#code-tree");
  if (!el) return;
  const f = $("#tree-filter").value.trim().toLowerCase();
  if (f) {
    const hits = S.code.files.filter((p) => p.toLowerCase().includes(f));
    el.innerHTML = hits.slice(0, 300).map((p) => `<li><a class="flat${p === S.code.at ? " on" : ""}" href="${codeHref(S.code.target, `file/${encPath(p)}`)}">${esc(p)}</a></li>`).join("")
      + (hits.length > 300 ? `<li class="meta">${hits.length - 300} more: keep typing</li>` : hits.length ? "" : `<li class="meta">No file matches “${esc(f)}”.</li>`);
    return;
  }
  el.innerHTML = codeTreeHtml(S.code.tree, "", S.code.at ?? "", S.code.files.length <= 40);
  // Scroll the tree, not the page, to the open file.
  const on = el.querySelector("a.on");
  if (on && (on.offsetTop < el.scrollTop || on.offsetTop > el.scrollTop + el.clientHeight)) el.scrollTop = on.offsetTop - el.clientHeight / 2;
}
