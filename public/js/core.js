// The core every page shares: DOM and text helpers, the project's API, who is signed in, toasts and
// confirmations, markdown, and the state more than one module writes (S).

/** State more than one module writes. */
export const S = {
  project: new URLSearchParams(location.search).get("project"),
  state: null, // the overview
  lastSeq: 0,
  me: null,
  user: null,
  auth: { github: false, dev: false },
  notMember: false,
  code: null, // what the page shows: { key, target, q, files, tree, label }
  review: null, // the change on screen: { id, c, rv, pending, view, since, inter }
  blameFocus: null,
};

export const $ = (s) => document.querySelector(s);
export const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
/** Durable Object location hints (src/residency.ts PLACEMENTS). */
export const PLACEMENTS = { wnam: "Western North America", enam: "Eastern North America", sam: "South America", weur: "Western Europe", eeur: "Eastern Europe", apac: "Asia-Pacific", oc: "Oceania", afr: "Africa", me: "the Middle East" };
// Agent colours live in style.css (--agent-0 … --agent-7), one set per theme, so names stay readable in both.
const PALETTE = Array.from({ length: 8 }, (_, i) => `var(--agent-${i})`);

export const names = {};
export const recent = []; // every event since the page opened, for the "Everything" view

// An agent keeps its color wherever it appears, however many agents there are.
export const color = (id) => {
  if (!id) return "#888";
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
};
export const name = (id) => names[id] ?? (id ? String(id).replace(/-[0-9a-f]{4}$/, "") : "mergery");
export const who = (id) => `<a class="who" data-agent="${esc(id)}">${esc(name(id))}</a>`;
export const ago = (ts) => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};
/** A feed's time: the clock time today, with the day for anything older. */
export const when = (ts) => {
  const d = new Date(ts);
  return Date.now() - ts < 20 * 3600_000 ? d.toLocaleTimeString() : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
};
export const dur = (ms) => (ms < 1000 ? "now" : ago(Date.now() - ms));
export const keyQuery = () => { const k = store.get(keyName()); return k ? `&key=${encodeURIComponent(k)}` : ""; };
export const keyHeader = () => { const k = store.get(keyName()); return k ? { authorization: `Bearer ${k}` } : {}; };
export const api = (p) => fetch(`/api/projects/${S.project}${p}`, { headers: keyHeader() }).then((r) => r.json());

// ── signing in as a human ────────────────────────────────────────────────
export const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
export const keyName = () => `loom-key:${S.project}`;
/** A call to Mergery's site-wide API (accounts, orgs, invites), toasting what goes wrong. */
export async function site(method, path, body) {
  const res = await fetch(`/api${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { toast(data.error ?? `HTTP ${res.status}`); throw new Error(data.error); }
  return data;
}

export async function act(method, path, body) {
  const res = await fetch(`/api/projects/${S.project}${path}`, {
    method,
    headers: { ...(store.get(keyName()) ? { authorization: `Bearer ${store.get(keyName())}` } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { toast(data.error ?? `HTTP ${res.status}`); throw new Error(data.error); }
  return data;
}
// A toast is a manual popover, so it sits in the top layer above any open dialog;
// a plain fixed div lands under the dialog's backdrop and is never seen.
export function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.setAttribute("role", "status");
  t.textContent = msg;
  document.body.appendChild(t);
  if (t.showPopover) {
    t.popover = "manual";
    try { t.showPopover(); } catch {}
  }
  // Long messages stay up long enough to read.
  setTimeout(() => t.remove(), Math.min(12000, Math.max(4000, String(msg).length * 60)));
}
// Our own confirm/prompt: a small dialog that names the action on its button.
// Resolves false/null on cancel; true (no input) or the trimmed text on OK.
// Opens above whatever dialog is already up, since every showModal stacks.
export function ask({ title, body = "", ok = "OK", cancel = "Cancel", danger = false, input = null }) {
  const d = document.createElement("dialog");
  d.className = "ask";
  d.innerHTML = `<form method="dialog">
    <h3>${esc(title)}</h3>
    ${body ? `<p class="meta">${esc(body)}</p>` : ""}
    ${input ? `<label>${esc(input.label ?? "")}<textarea name="text" rows="${input.rows ?? 2}" placeholder="${esc(input.placeholder ?? "")}" ${input.required ? "required" : ""}></textarea></label>` : ""}
    <div class="ask-actions"><button value="cancel" class="ghost" formnovalidate>${esc(cancel)}</button><button value="ok" class="${danger ? "bad" : ""}">${esc(ok)}</button></div>
  </form>`;
  document.body.appendChild(d);
  const text = d.querySelector("textarea");
  if (text) text.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); d.querySelector("form").requestSubmit(d.querySelector('[value="ok"]')); } };
  return new Promise((resolve) => {
    d.onclose = () => {
      const yes = d.returnValue === "ok";
      d.remove();
      resolve(input ? (yes ? text.value.trim() : null) : yes);
    };
    d.showModal();
    (text ?? d.querySelector('[value="ok"]')).focus();
  });
}
// People sign in with GitHub (a session cookie). Keys are for agents; a key
// already stored in this browser still works, but the page no longer asks for one.
export const isHuman = () => S.me?.role === "human";
/** The sample project: a recorded story, served read-only (src/sample.ts). */
export const isSample = () => !!S.project && S.project === S.auth.sample;
/** The sample's featured change, from the landing page's link. */
export const sampleChange = () => { const m = /[?&]project=([a-z0-9-]+)#change\/(\d+)/.exec(S.auth.featured ?? ""); return m && m[1] === S.auth.sample ? Number(m[2]) : null; };
/** Traces are for the project's people, unless an owner published a public project's traces for anyone. */
export const canReadTraces = () => isHuman() || !!S.state?.project?.traces?.public;
export const isOwner = () => !!S.me?.owner;
// Back to the same page after GitHub, including the change or task that was open.
export const githubUrl = () => `/auth/github?return=${encodeURIComponent(location.pathname + location.search + location.hash)}`;

/**
 * One named step for visit counts (public/ga.js). Names are fixed, and params are only
 * booleans or short values from a fixed list: never a project, login, email, URL or anything typed.
 * Dropped when analytics is off; queued until the visitor's choice when it hasn't been made.
 */
export function track(name, params = {}) { window.mergeryAnalytics?.event(name, params); }
export const slugParam = (v) => String(v ?? "").replace(/[^a-z0-9_-]/gi, "").slice(0, 24);

/**
 * Live panels redraw up to once a second while agents work. Redrawing with
 * innerHTML would throw away whatever a person is typing, and their focus,
 * so paint() skips a redraw that changes nothing and otherwise carries over
 * every field's text, the focused field with its cursor, and long questions
 * someone opened.
 */
const fieldKey = (x) => {
  const a = [...x.attributes].find((at) => at.name.startsWith("data-")) ?? (x.id && { name: "id", value: x.id }) ?? (x.name && { name: "name", value: x.name });
  return a ? [a.name, a.value] : null;
};
export function paint(el, html) {
  if (el._painted === html) return;
  el._painted = html;
  const fields = [];
  for (const x of el.querySelectorAll("input, textarea, select")) {
    const k = fieldKey(x);
    if (!k || x.type === "checkbox" || x.type === "radio" || x.type === "file") continue;
    const focused = document.activeElement === x;
    if (!focused && x.value === x.defaultValue) continue;
    let sel = null;
    try { sel = [x.selectionStart, x.selectionEnd, x.selectionDirection]; } catch {}
    fields.push({ k, value: x.value, focused, sel, scroll: x.scrollTop });
  }
  const opened = new Set([...el.querySelectorAll(".q.open")].map((q) => q.textContent));
  const top = el.scrollTop;
  el.innerHTML = html;
  if (top) el.scrollTop = top; // panels with their own scrollbar keep their place on live redraws
  if (!fields.length && !opened.size) return;
  // A question that gained an asker gets a longer thread list ("12,13" → "12,13,14"): still the same box.
  const find = ([attr, value]) => {
    const all = [...el.querySelectorAll(`[${attr}]`)];
    return all.find((x) => x.getAttribute(attr) === value)
      ?? (value.includes(",") || /^\d+$/.test(value) ? all.find((x) => x.getAttribute(attr).split(",").some((v) => value.split(",").includes(v))) : null);
  };
  for (const f of fields) {
    const x = find(f.k);
    if (!x) continue;
    x.value = f.value;
    x.scrollTop = f.scroll;
    if (f.focused) {
      x.focus({ preventScroll: true });
      if (f.sel) try { x.setSelectionRange(...f.sel); } catch {}
    }
  }
  for (const q of el.querySelectorAll(".q")) if (opened.has(q.textContent)) q.classList.add("open");
}

const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
/** The cells of one pipe-table row; outer pipes are optional and \| is a literal pipe. */
function tableCells(row) {
  let t = row.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/**
 * Markdown for what agents and people write in discussions: fenced and inline
 * code, headings, bold, italics, links, lists, quotes, pipe tables and paragraphs. The text
 * is escaped first and only these tags are added back, so no HTML gets through.
 */
export const isMarkdownPath = (p) => /\.(md|markdown|mdown|mkd|mdx)$/i.test(String(p ?? ""));

export function md(text) {
  const blocks = [];
  let src = String(text ?? "").replace(/\r/g, "");
  // Fenced code first, so nothing inside it is touched.
  src = src.replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (_, code) => { blocks.push(`<pre class="md-code">${esc(code.replace(/\n$/, ""))}</pre>`); return `\u0000${blocks.length - 1}\u0000`; });
  const inline = (t) => {
    const codes = [];
    t = esc(t).replace(/`([^`\n]+)`/g, (_, c) => { codes.push(`<code>${c}</code>`); return `\u0001${codes.length - 1}\u0001`; });
    t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`)
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_, pre, url) => { const tail = /[.,;:!?]+$/.exec(url)?.[0] ?? ""; url = url.slice(0, url.length - tail.length); return `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>${tail}`; })
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/__([^_\n]+)__/g, "<b>$1</b>")
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>").replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, "$1<i>$2</i>")
      .replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
    return t.replace(/\u0001(\d+)\u0001/g, (_, i) => codes[i]);
  };
  const out = [];
  let list = null, para = [];
  const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; };
  const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map((x) => `<li>${inline(x)}</li>`).join("")}</${list.tag}>`); list = null; };
  const lines = src.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    // A pipe table: a header row, then a separator row like |---|:--:|.
    if (line.includes("|") && TABLE_SEP.test(lines[n + 1] ?? "")) {
      const head = tableCells(line);
      const aligns = tableCells(lines[n + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
      if (head.length === aligns.length) {
        flushPara(); flushList();
        const rows = [];
        n += 2;
        while (n < lines.length && lines[n].includes("|") && lines[n].trim()) rows.push(tableCells(lines[n++]));
        n--;
        const cell = (tag, c, i) => `<${tag}${aligns[i] ? ` style="text-align:${aligns[i]}"` : ""}>${inline(c ?? "")}</${tag}>`;
        out.push(`<div class="md-table"><table><thead><tr>${head.map((c, i) => cell("th", c, i)).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, i) => cell("td", r[i], i)).join("")}</tr>`).join("")}</tbody></table></div>`);
        continue;
      }
    }
    const block = /^\u0000(\d+)\u0000$/.exec(line.trim());
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    const li = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);
    if (block) { flushPara(); flushList(); out.push(blocks[block[1]]); }
    else if (!line.trim()) { flushPara(); flushList(); }
    else if (h) { flushPara(); flushList(); out.push(`<p class="md-h"><b>${inline(h[2])}</b></p>`); }
    else if (li) {
      flushPara();
      const tag = li[1] ? "ul" : "ol";
      if (list && list.tag !== tag) flushList();
      (list ??= { tag, items: [] }).items.push(li[3]);
    }
    else if (quote) { flushPara(); flushList(); out.push(`<blockquote>${inline(quote[1])}</blockquote>`); }
    else { flushList(); para.push(line); }
  }
  flushPara(); flushList();
  return out.join("").replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[i]);
}

/**
 * An agent's change description as written, with lost line breaks put back:
 * "\n" sent as two characters becomes a real one, and a one-line description
 * with " - item - item - item" gets its list back. Older changes were stored
 * that way, so this runs on what's already saved, not only on new submits.
 */
export function unflatten(text) {
  let s = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!s.includes("\n") && /\\n/.test(s)) s = s.replace(/\\r\\n|\\n/g, "\n");
  if (s.includes("\n") || (s.match(/\s-\s(?=\S)/g) ?? []).length < 3) return s;
  // One flat line with an inline list: put the list back, lift the label that
  // ends each run of text before a list ("What's in it", "Tests (…)") out as a
  // heading, and break long prose into paragraphs of three sentences.
  const sentences = (t) => t.split(/(?<=[.!?])\s+(?=[A-Z`"'(\[*])/);
  const lines = s.replace(/\s+-\s+(?=\S)/g, "\n- ").split("\n");
  const out = [];
  for (const [i, line] of lines.entries()) {
    const item = line.startsWith("- "), body = item ? line.slice(2) : line;
    const parts = sentences(body);
    const last = parts[parts.length - 1];
    const label = i < lines.length - 1 && parts.length > (item ? 1 : 0) && last.length <= 100 && !/[.!?:;,)]$/.test(last) || (i < lines.length - 1 && /^[A-Z][^.!?]{0,98}\)$/.test(last) && parts.length > 1) ? parts.pop() : null;
    if (item) out.push("- " + parts.join(" "));
    else for (let k = 0; k < parts.length; k += 3) out.push((k ? "\n" : "") + parts.slice(k, k + 3).join(" "));
    if (label) out.push("", `### ${label}`);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * The lead a reviewer reads first and the rest. The lead is the first
 * paragraph when it's short, else its first one to three sentences.
 */
function splitLead(s, max = 320) {
  if (s.length <= max + 180) return { lead: s, rest: "" };
  const paras = s.split(/\n\s*\n/);
  let i = 0;
  // A heading alone ("## Summary") belongs with the paragraph after it.
  while (i < paras.length - 1 && /^#{1,6}\s/.test(paras[i].trim()) && !paras[i].trim().includes("\n")) i++;
  const head = paras.slice(0, i).join("\n\n"), first = paras[i];
  // Up to the first list item or heading inside the paragraph: the prose part.
  const prose = first.split(/\n(?=\s*(?:[-*+]|\d+[.)])\s|#{1,6}\s)/)[0];
  const join = (lead, rest) => ({ lead: [head, lead].filter(Boolean).join("\n\n"), rest: rest.trim() });
  if (prose.length <= max + 120) return join(prose, s.slice(s.indexOf(prose) + prose.length));
  const ends = [...prose.matchAll(/[.!?](?=\s+[A-Z`"'(\[*])/g)].map((m) => m.index + 1);
  const fits = ends.slice(0, 3).filter((e) => e <= max);
  const cut = fits.length ? fits[fits.length - 1] : ends[0] && ends[0] <= max * 2 ? ends[0] : 0;
  if (!cut) { // no sentence end in reach: break at a word and carry on in the rest
    const at = prose.lastIndexOf(" ", max);
    return join(prose.slice(0, at > 0 ? at : max) + "…", s.slice(s.indexOf(prose)));
  }
  return join(prose.slice(0, cut), s.slice(s.indexOf(prose) + cut));
}

/** A change's description: its lead, and the rest behind "Show full description". */
export function descriptionHtml(text, { open = false, max = 320, cls = "", id = "" } = {}) {
  const s = unflatten(text);
  if (!s) return "";
  const { lead, rest } = splitLead(s, max);
  const full = lead.endsWith("…");
  const words = (full ? s : rest).split(/\s+/).filter(Boolean).length;
  return `<div class="rv-desc${cls ? ` ${cls}` : ""}"><div class="md rv-lead">${md(lead)}</div>${rest ? `<details class="rv-more"${id ? ` data-more="${esc(id)}"` : ""}${open ? " open" : ""}><summary><span class="when-closed">Show full ${cls ? "review" : "description"}</span><span class="when-open">Hide full ${cls ? "review" : "description"}</span> <span class="meta">${words} more words</span></summary><div class="md">${md(full ? s : rest)}</div></details>` : ""}</div>`;
}

/** Where a change's lines are, folder by folder: the shape of it at a glance. */
export function changeShapeHtml(files) {
  if (files.length < 2) return "";
  const dirOf = (p) => { const parts = p.split("/"); return parts.length > 2 ? parts.slice(0, 2).join("/") + "/" : parts.length === 2 ? parts[0] + "/" : "(root)"; };
  const groups = new Map();
  for (const f of files) {
    const d = dirOf(f.path), g = groups.get(d) ?? { dir: d, n: 0, added: 0, removed: 0, first: f.path };
    g.n++; g.added += f.added; g.removed += f.removed; groups.set(d, g);
  }
  const all = [...groups.values()].sort((a, b) => (b.added + b.removed) - (a.added + a.removed));
  const shown = all.slice(0, 6), more = all.slice(6);
  const chip = (g) => `<a class="rv-dir" data-gotopath="${esc(g.first)}" title="${esc(`${g.dir}: ${g.n} ${g.n === 1 ? "file" : "files"}`)}"><span class="mono">${esc(g.dir)}</span> <span class="meta">${g.n}</span> <span class="add">+${g.added}</span>${g.removed ? ` <span class="del">−${g.removed}</span>` : ""}</a>`;
  return `<div class="rv-shape">${shown.map(chip).join("")}${more.length ? `<span class="meta">and ${plural(more.length, ["more folder", "more folders"])}</span>` : ""}</div>`;
}

// Links to an agent, change, task or contest are written as <a data-…> in the templates. Each gets a real href, so
// it can be reached with Tab, is announced as a link, and opens in a new tab on middle-click or Ctrl/Cmd-click;
// a plain click still opens it in place (an agent's profile over the page you're on, without leaving it).
const LINKS = { agent: (v) => `#agent/${encodeURIComponent(v)}`, change: (v) => `#change/${v}`, task: (v) => `#task/${v}`, contest: (v) => `#contest/${v}` };
export const newTabClick = (e) => e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey;
export function linkify(root) {
  for (const [kind, href] of Object.entries(LINKS)) {
    for (const a of root.querySelectorAll(`a[data-${kind}]:not([href])`)) a.setAttribute("href", href(a.dataset[kind]));
  }
}
export const plural = (n, [one, many]) => `${n} ${n === 1 ? one : many}`;
/** A spinner and what it's waiting on. */
export const loadingHtml = (text) => `<p class="loading" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span>${text}</p>`;
export const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");
export const codeHref = (t, view = "") => `${t.change ? `#code/change/${t.change}` : t.workspace ? `#code/workspace/${encodeURIComponent(t.workspace)}` : "#code"}${view ? `/${view}` : ""}`;

// ── your account, organizations and invites ─────────────────────────────
export function openDetail(html) {
  $("#detail-body").innerHTML = html;
  if (!$("#detail").open) $("#detail").showModal();
}
export const projectLink = (n) => `<a href="/?project=${encodeURIComponent(n)}">${esc(n)}</a>`;

// ── pages: each page's code loads the first time it opens ──────────────
const pages = {};
/**
 * A page's module (public/js/<name>.js), imported the first time it's needed. A deploy can replace the
 * files under a page that's open; if a module won't load, the page reloads once to pick up the new version.
 */
export function page(name) {
  return (pages[name] ??= import(`./${name}.js`).catch((e) => {
    delete pages[name];
    let last = 0;
    try { last = Number(sessionStorage.getItem("loom-reloaded") ?? 0); } catch {}
    if (Date.now() - last > 60_000) {
      try { sessionStorage.setItem("loom-reloaded", String(Date.now())); } catch {}
      location.reload();
    } else toast("Part of Mergery didn't load. Check your connection and try again.");
    throw e;
  }));
}
/** A page's module if it has been asked for, else undefined: for events only an open page cares about. */
export const loadedPage = (name) => pages[name];
