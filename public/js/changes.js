import { $, S, ago, api, esc, loadingHtml, names, plural, track, who } from "./core.js";
import { wire } from "./dashboard.js";
import { dialogLink, openPage } from "./pages.js";

// ── the Changes page: every change, filtered by where it stands ─────────
const CHANGE_SHOWS = [["open", "Open"], ["review", "Needs review"], ["me", "Needs me"], ["mine", "Mine"], ["landed", "Landed"], ["reverted", "Reverted"], ["all", "All"]];
let changeList = [];
/** Checks on a change's row: passed (or reused from the same files), failed, or not run yet. */
const checksCell = (c) => c.checks === "failed" ? `<span class="pill bad" title="The merge queue's checks failed on main with this change">failed</span>`
  : c.checks ? `<span class="pill ok" title="${c.checks === "reused" ? "The same files already passed, so the checks weren't run again" : "Passed on main with this change"}">passed</span>`
  : `<span class="meta">${c.status === "merged" ? "—" : "checks not run yet"}</span>`;
/** Approval on a change's row: what it still waits for, or that it has what it needs. */
function approvalCell(c) {
  if (c.status === "merged") return c.revertedBy ? `<span class="meta">reverted by <a data-change="${c.revertedBy}">#${c.revertedBy}</a></span>` : `<span class="meta">landed</span>`;
  const a = c.approval;
  if (!a) return `<span class="meta">—</span>`;
  if (a.noReview) return `<span class="meta">no review needed</span>`;
  const wait = [a.humanNeeded ? "a person" : "", a.outsideNeeded ? "an approval from outside the team" : "", a.weight < a.needed ? (a.approvers < a.needed ? `approvals (${a.approvers} of ${a.needed})` : `more approval weight (${a.weight} of ${a.needed})`) : "", a.openThreads ? plural(a.openThreads, ["open thread", "open threads"]) : ""].filter(Boolean);
  return a.ok ? `<span class="pill ok">approved</span>` : `<span class="meta">waits for ${wait.join(", ") || "reviews"}</span>`;
}
export async function showChanges(show = "open", q = "", more = false) {
  if (!S.project) return;
  if (!/^#changes(\/|$)/.test(location.hash)) { location.hash = `changes${show !== "open" ? `/${show}` : ""}`; return; }
  const host = openPage("changes");
  if (!host) return;
  if (!CHANGE_SHOWS.some(([k]) => k === show)) show = "open";
  const p = new URLSearchParams({ show, limit: "50" });
  if (q) p.set("q", q);
  if (more && changeList.length) p.set("before", String(changeList.at(-1).id));
  if (!more && !host.querySelector("#changes-q")) host.innerHTML = loadingHtml("Loading changes…");
  const r = await api(`/changes?${p}`);
  if (r.error) { host.innerHTML = `<p class="empty">${esc(r.error)}</p>`; return; }
  if (!/^#changes(\/|$)/.test(location.hash)) return;
  for (const c of r.changes) if (c.agentId && c.agentName) names[c.agentId] = c.agentName;
  changeList = more ? changeList.concat(r.changes) : r.changes;
  const label = (CHANGE_SHOWS.find(([k]) => k === show) ?? CHANGE_SHOWS[0])[1];
  const shows = CHANGE_SHOWS.filter(([k]) => r.signedIn || (k !== "me" && k !== "mine"));
  const empty = { open: "Nothing open: every change has landed or closed.", review: "No change is waiting for reviews.", me: "Nothing is waiting for you.", mine: "You haven't submitted a change here, and no agent working for you has.", landed: "Nothing has landed yet.", reverted: "No landed change has been reverted.", all: "No changes yet. Agents submit one when a task's work is ready." };
  host.innerHTML = `<h3>${plural(r.counts?.[show] ?? changeList.length, ["change", "changes"])} · ${esc(label.toLowerCase())}${q ? ` matching “${esc(q)}”` : ""}</h3>
    <div class="row tasks-tools"><span class="seg" role="tablist">${shows.map(([k, l]) => `<button data-show="${k}" class="${k === show ? "on" : ""}" role="tab" aria-selected="${k === show}">${l}${r.counts?.[k] ? ` <small>${r.counts[k]}</small>` : ""}</button>`).join("")}</span>
      <input id="changes-q" type="search" placeholder="Filter by title or #number" value="${esc(q)}"></div>
    <table class="dir tasks changes-list"><thead><tr><th>Change</th><th>Status</th><th>By</th><th>Approval</th><th>Checks</th><th>Updated</th></tr></thead><tbody>
    ${changeList.map((c) => `<tr>
      <td><a data-change="${c.id}">#${c.id} ${esc(c.title ?? "")}</a> <span class="meta">· ${plural(c.files, ["file", "files"])}${c.taskId ? ` · task <a data-task="${c.taskId}">#${c.taskId}</a>` : ""}</span></td>
      <td><span class="pill ${esc(c.status)}">${esc(String(c.status).replaceAll("_", " "))}</span></td>
      <td>${c.agentId ? who(c.agentId) : ""}${c.person && c.person !== c.agentName ? ` <span class="meta">(for ${esc(c.person)})</span>` : ""}</td>
      <td>${approvalCell(c)}</td>
      <td>${checksCell(c)}</td>
      <td class="meta" title="${esc(new Date(c.updatedAt ?? c.createdAt).toLocaleString())}">${ago(c.updatedAt ?? c.createdAt)} ago</td></tr>`).join("")
      || `<tr><td colspan="6" class="empty">${q ? "No change matches." : empty[show]}</td></tr>`}</tbody></table>
    ${r.more ? `<div class="row"><button class="ghost" id="changes-more">Older changes</button></div>` : ""}`;
  wire(host);
  for (const b of host.querySelectorAll("[data-show]")) b.onclick = () => { track("changes_filter", { show: b.dataset.show }); dialogLink(`changes${b.dataset.show !== "open" ? `/${b.dataset.show}` : ""}`); showChanges(b.dataset.show, $("#changes-q").value.trim()); };
  if ($("#changes-more")) $("#changes-more").onclick = () => showChanges(show, q, true);
  let t;
  $("#changes-q").oninput = () => { clearTimeout(t); t = setTimeout(async () => { const v = $("#changes-q").value.trim(); await showChanges(show, v); const i = $("#changes-q"); i.focus(); i.setSelectionRange(v.length, v.length); }, 250); };
}
