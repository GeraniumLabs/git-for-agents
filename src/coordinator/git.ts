// Git: Mergery's remotes and tokens, main's objects, the reads and writes agents
// and pages make on main and workspaces, and push events. Moved out of
// ProjectCoordinator as plain functions over the coordinator (see ./context.ts).
//
// This is the seam the git service will replace: the rest of the coordinator
// reaches Artifacts through these functions (openMain, mainRemote, remote,
// token), not through Workspace.open or the store directly. The Workspace
// itself (isomorphic-git over a MemoryFS) stays in ../gitops.ts.

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { assertInScope } from "./quotas";
import { HttpError, json } from "./shared";
import { traceCount } from "./traces";
import { sessionTrailer } from "../traces";
import { type Push, subscribePushes } from "../events";
import { FilesShapeError, normalizeFiles } from "../files";
import { aliasUrl } from "../gitalias";
import { loginCommands } from "../gitlogin";
import { type FileChange, type GitRepo, HISTORY, MERGE_HISTORY, type Remote, Workspace } from "../gitops";
import { RemoteWorkspace, gitCaller } from "../gitservice";
import { readKey } from "../readcache";
import { readSymbol, sliceLines } from "../readrange";
import { summary as skillSummary } from "../reposkills";
import { artifactsNamespace } from "../residency";
import { tokenSecret } from "../store";
import { zip } from "../zip";

/** Past this many bytes of objects, the next main checkout starts fresh instead of from the last one. */
const SEED_BYTES = 64 * 1024 * 1024;

/**
 * The `Mergery-Submit:` trailer of a commit message (or the older
 * `Loom-Submit:`), if it has one: the title (the trailer's value, or the
 * subject), the summary (the body without trailers) and an optional
 * `Mergery-Approach:` (or `Loom-Approach:`).
 */
export function submitTrailers(message: string): { title: string; summary: string; approach?: string } | null {
  const lines = message.replace(/\r/g, "").trimEnd().split("\n");
  let end = lines.length;
  while (end > 1 && /^[A-Za-z][\w-]*:\s?.*$/.test(lines[end - 1])) end--;
  const trailers = lines.slice(end);
  const get = (name: string) => trailers.find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`))?.slice(name.length + 1).trim();
  const submit = get("Mergery-Submit") ?? get("Loom-Submit");
  if (submit === undefined) return null;
  const subject = lines[0]?.trim() ?? "";
  const title = (submit && !/^(yes|true|1)$/i.test(submit) ? submit : subject).slice(0, 200);
  const summary = lines.slice(1, end).join("\n").trim() || subject;
  const approach = get("Mergery-Approach") ?? get("Loom-Approach");
  return { title: title || "Change", summary, ...(approach ? { approach } : {}) };
}


export function remote(co: Coord, repo: string, token: string): Remote {
  return { url: remoteUrl(co, repo), token };
}

export function remoteUrl(co: Coord, repo: string): string {
  return co.meta(`remote:${repo}`) ?? "";
}

export async function token(co: Coord, repo: string, scope: "read" | "write"): Promise<string> {
  const key = `${repo}:${scope}`;
  const hit = co.tokens.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const token = await co.store.token(repo, scope, 3600);
  co.tokens.set(key, { token, until: Date.now() + 50 * 60_000 });
  return token;
}

export async function mainRemote(co: Coord, scope: "read" | "write"): Promise<Remote> {
  return remote(co, co.mainRepo, await token(co, co.mainRepo, scope));
}

/** Main's last objects to start from, unless they've piled up past a few hundred files. */
export function seed(co: Coord): Workspace | null {
  // Past either cap start fresh: the seed carries every pack fetched into it, workspaces' included.
  return co.mainSeed && co.mainSeed.objectFiles() < 400 && co.mainSeed.objectBytes() < SEED_BYTES ? co.mainSeed : null;
}

/**
 * Which engine runs a project's git: "off" keeps everything on isomorphic-git
 * in this object; "reads" sends reads (file and commit lists, blame, archives,
 * reading a pushed commit) to the git service; "all" sends merges, workspace
 * writes and mirror pushes there too. Set by an owner (settings.gitService).
 */
export type GitServiceMode = "off" | "reads" | "all";
/** What a checkout is for: the mode decides which go to the git service. */
export type GitPurpose = "read" | "write" | "mirror";

export function gitServiceMode(co: Coord): GitServiceMode {
  const v = co.meta("git_service");
  return v === "reads" || v === "all" ? v : "off";
}

export function setGitServiceMode(co: Coord, mode: unknown) {
  if (mode !== "off" && mode !== "reads" && mode !== "all") throw new HttpError(400, "gitService is off, reads or all");
  if (mode !== "off" && !gitCaller(co.env, co.project)) throw new HttpError(409, "this server has no git service: it needs the GIT container binding");
  co.setMeta("git_service", mode === "off" ? null : mode);
}

/** The git service's state for settings and the admin: the mode, and the last time it fell back. */
export function gitServiceStatus(co: Coord) {
  return { mode: gitServiceMode(co), available: !!gitCaller(co.env, co.project), lastFallback: fallbackOf(co) };
}

function fallbackOf(co: Coord): { at: number; purpose: string; error: string } | null {
  try { return JSON.parse(co.meta("git_service_fallback") ?? "null"); } catch { return null; }
}

/**
 * A checkout of `origin` for `purpose`, from whichever engine the project's
 * gitService mode picks. When the git service can't open it (no container,
 * a failed start), isomorphic-git does the job and the fallback is recorded,
 * so a bad service slows a project down rather than stopping it.
 */
export async function openRepo(co: Coord, origin: Remote, purpose: GitPurpose, depth = MERGE_HISTORY): Promise<GitRepo> {
  const mode = gitServiceMode(co);
  if (mode === "all" || (mode === "reads" && purpose === "read")) {
    const call = gitCaller(co.env, co.project);
    if (call) {
      try {
        return await RemoteWorkspace.open(call, origin);
      } catch (e: any) {
        console.error("git service: falling back to isomorphic-git", purpose, e);
        co.setMeta("git_service_fallback", JSON.stringify({ at: Date.now(), purpose, error: String(e?.message ?? e).slice(0, 300) }));
      }
    }
  }
  return Workspace.open(origin, "main", seed(co), depth);
}

/**
 * A workspace on main. Each operation gets its own (refs are per
 * operation), but on isomorphic-git it starts from the objects the last one
 * fetched, so only what changed since comes over the network; the git
 * service keeps its objects itself.
 *
 * Main, MERGE_HISTORY deep unless the caller needs history (blame, the
 * commit list, bisect). A cold checkout at HISTORY ran the object out of
 * memory, and after every merge pass there is no seed, so the next page
 * read was cold too (Dec 23: resets kept coming after merges went shallow).
 * Reads of an older commit deepen as needed (Workspace.ensure).
 */
export async function openMain(co: Coord, mode: "read" | "write", remote?: Remote, depth = MERGE_HISTORY): Promise<GitRepo> {
  const w = await openRepo(co, remote ?? (await mainRemote(co, mode)), mode === "write" ? "write" : "read", depth);
  if (w instanceof Workspace) co.mainSeed = w;
  return w;
}

export function workspaceFor(co: Coord, actor: Agent, name: string) {
  const ws = co.sql.exec("SELECT * FROM workspaces WHERE name = ?", name).toArray()[0];
  if (!ws) throw new HttpError(404, `workspace ${name} not found`);
  if (ws.agent_id !== actor.id && actor.id !== "admin") throw new HttpError(403, `workspace ${ws.name} belongs to ${co.agentName(ws.agent_id as string)}; you are calling as ${actor.name} (check your key, and the agent name you send with it)`);
  return ws as any;
}

export async function commitToWorkspace(co: Coord, actor: Agent, name: string, body: { files: unknown; message: string }) {
  const ws = workspaceFor(co, actor, name);
  const files = fileWrites(co, body.files);
  assertInScope(co, actor, Object.keys(files), "write");
  const wsRemote = remote(co, name, await token(co, name, "write"));
  const w = await openRepo(co, wsRemote, "write");
  const parent = await w.head();
  const task = ws.task_id ? co.sql.exec("SELECT title FROM tasks WHERE id = ?", ws.task_id).toArray()[0] : null;
  const message = body.message?.trim() || (task ? `${task.title} (task #${ws.task_id})` : `Update ${Object.keys(files).slice(0, 3).join(", ")}${Object.keys(files).length > 3 ? ` and ${Object.keys(files).length - 3} more` : ""}`);
  const commit = await w.commitFiles(parent, files, message, { name: actor.name, email: `${actor.id}@agents.mergery.dev` });
  co.setMeta(`pushed:${name}`, commit);
  await w.push(wsRemote, commit);
  co.emit("workspace.committed", { actor: actor.id, task: ws.task_id, data: { workspace: name, commit, files: Object.keys(files), message: body.message } });
  return { commit, files: Object.keys(files) };
}

export function fileWrites(co: Coord, input: unknown) {
  try {
    return normalizeFiles(input);
  } catch (e) {
    if (e instanceof FilesShapeError) throw new HttpError(400, e.message);
    throw e;
  }
}

/**
 * main, a named workspace, or the workspace behind a change. A merged
 * change is read from main at the commit that landed it (`at`), because its
 * workspace is deleted once it has landed.
 */
export function repoFor(co: Coord, q: { workspace?: string | null; change?: string | number | null }): { repo: string; label: string; at: string | null } {
  if (q.change) {
    const ch = co.change(Number(q.change));
    if (ch.status === "merged" && ch.merged_commit) return { repo: co.mainRepo, label: `change-${ch.id}`, at: ch.merged_commit };
    liveWorkspace(co, ch.workspace);
    return { repo: ch.workspace, label: `change-${ch.id}`, at: null };
  }
  if (q.workspace && q.workspace !== co.mainRepo) {
    liveWorkspace(co, q.workspace);
    return { repo: q.workspace, label: q.workspace, at: null };
  }
  return { repo: co.mainRepo, label: "main", at: null };
}

export function liveWorkspace(co: Coord, name: string) {
  const ws = co.sql.exec("SELECT status FROM workspaces WHERE name = ?", name).toArray()[0];
  if (!ws) throw new HttpError(404, `no workspace ${name}`);
  if (ws.status === "deleted") throw new HttpError(410, `workspace ${name} was deleted after its work landed or was closed; read main instead`);
}

/**
 * A read-only clone of main, an agent's workspace, or a change, for anyone on
 * the project: people review locally with their own tools. Writing still goes
 * through a claimed task's workspace, and main only through the merge queue.
 */
export async function checkout(co: Coord, actor: Agent, body: { workspace?: string; change?: number }, origin = "") {
  const { repo, label, at } = repoFor(co, body);
  const ttl = 3600;
  const token = await co.store.token(repo, "read", ttl);
  const remote = remoteUrl(co, repo);
  const dir = `${co.project}-${label}`;
  return {
    repo, remote, token, expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    clone: `git -c http.extraHeader="Authorization: Bearer ${token}" clone ${remote} ${dir}${at ? ` && git -C ${dir} checkout --detach ${at}` : ""}`,
    ...(at ? { compare: `cd ${dir} && git diff ${at}^1 ${at}` } : {}),
    ...(repo !== co.mainRepo ? { compare: `cd ${dir} && git -c http.extraHeader="Authorization: Bearer ${await co.store.token(co.mainRepo, "read", ttl)}" fetch ${remoteUrl(co, co.mainRepo)} main:mergery-main && git diff mergery-main...HEAD` } : {}),
    // Bring a clone you already have up to date. The token in it expires, so the remote and a fresh token go on the command itself.
    ...(at ? {} : { pull: `git -C ${dir} -c http.extraHeader="Authorization: Bearer ${token}" pull ${remote} main` }),
    // For keys and scripts: a fresh pull command whenever you need one, no browser.
    ...(at || !origin ? {} : { pullWithKey: `curl -fsS -X POST -H "Authorization: Bearer $MERGERY_KEY" -H "content-type: application/json" -d '${JSON.stringify(body.workspace ? { workspace: body.workspace } : body.change ? { change: body.change } : {})}' ${origin}/api/projects/${co.project}/checkout | jq -r .pull | sh` }),
    // Set up once, then plain git works on every repository here: the helper fetches a fresh token per command.
    // Cloned at Mergery's own address (/git/<repo>.git), the same repository as the Artifacts one (/git/loom/…);
    // the helper answers for both hosts, so claim_task's workspace remotes work with the same login.
    ...(origin && remote ? { login: loginCommands(origin, remote, aliasUrl(origin, repo)), plainClone: `git clone ${aliasUrl(origin, repo)} ${dir}${at ? ` && git -C ${dir} checkout --detach ${at}` : ""}` } : {}),
    note: "Read-only, valid for an hour. To change code, claim a task: its workspace is yours to push to.",
    // The repo's guides and skills, for harnesses that don't look inside the clone (or clone into a subfolder).
    skills: await co.skillIndex().then((i) => i.entries.map(skillSummary)).catch(() => []),
  };
}

/**
 * A git credential for one repository, for the "git login" helper. Main is
 * read-only; a workspace is writable by the agent holding it (unless paused),
 * the same rule as pushing over the API; other workspaces are readable.
 */
export async function gitCredential(co: Coord, actor: Agent, repo: string) {
  let scope: "read" | "write" = "read";
  if (repo !== co.mainRepo) {
    const ws = co.sql.exec("SELECT agent_id, status FROM workspaces WHERE name = ?", repo).toArray()[0];
    if (!ws) throw new HttpError(404, `no repository ${repo} in ${co.project}`);
    if (ws.status === "deleted") throw new HttpError(410, `workspace ${repo} was deleted after its work landed or was closed`);
    if ((ws.agent_id === actor.id || actor.id === "admin") && !actor.paused) scope = "write";
  }
  const ttl = 3600;
  const token = await co.store.token(repo, scope, ttl);
  return { repo, scope, username: "x", password: tokenSecret(token), expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
}

export async function readCommits(co: Coord, repo: string, limit: number, merged: Record<string, SqlStorageValue> | null) {
  // A change's own commits are a few; 20 deep keeps a cold checkout small (at HISTORY it ran the object out of memory).
  const w = await openRepo(co, remote(co, repo, await token(co, repo, "read")), "read", Math.min(limit, 20) + 1);
  let head = await w.head();
  if (!head) return { repo, commits: [] };
  let mainHead: string | null = null;
  if (merged) {
    head = merged.merged_commit as string;
    await w.ensure(head);
    const top = (await w.log(head, 1))[0];
    mainHead = top.parents.length > 1 ? top.parents[0] : (merged.base as string);
  } else if (repo !== co.mainRepo) mainHead = await w.fetchFrom("loom-main", await mainRemote(co, "read"), "main", MERGE_HISTORY);
  const byCommit = new Map(co.sql.exec("SELECT id, title, merged_commit FROM changes WHERE merged_commit IS NOT NULL").toArray().map((c) => [c.merged_commit as string, c]));
  const agentByEmail = (email: string) => {
    const m = /^(.+)@agents\.(?:mergery|loom)\.dev$/.exec(email);
    return m ? m[1] : null;
  };
  const out = [];
  for (const c of await w.log(head, limit)) {
    if (mainHead && (await w.isAncestor(c.oid, mainHead))) break;
    const parent = c.parents[0] ?? null;
    // The oldest commit fetched may have its parent outside the history a workspace keeps.
    const files = await w.changes(parent, c.oid).catch(() => [] as FileChange[]);
    const landed = byCommit.get(c.oid);
    const agent = agentByEmail(c.author.email);
    out.push({
      oid: c.oid, message: c.message.trim(), at: c.author.at, parents: c.parents,
      author: agent ? co.agentName(agent) ?? c.author.name : c.author.name, agent, merge: c.parents.length > 1,
      change: landed ? { id: landed.id, title: landed.title } : null,
      files: files.slice(0, 30), fileCount: files.length,
    });
  }
  return { repo, head, base: mainHead, commits: out };
}

/**
 * "Why is this line here?": main's file in blocks of lines, each with the landing that last changed it and, through
 * that change, the intent behind it (the dashboard opens the change's Intent view at the step that edited the file).
 */
export async function blame(co: Coord, path: string) {
  path = path.replace(/^\/+/, "");
  if (!path) throw new HttpError(400, "path is required");
  const w = await openRepo(co, await mainRemote(co, "read"), "read", HISTORY);
  const head = await w.head();
  if (!head) throw new HttpError(404, "main has no commits yet");
  const b = await w.blame(head, path);
  if (!b) throw new HttpError(404, `${path} isn't on main`);
  const byCommit = new Map(co.sql.exec("SELECT id, title, agent_id, task_id, merged_commit FROM changes WHERE merged_commit IS NOT NULL").toArray().map((c) => [c.merged_commit as string, c]));
  const commits: Record<string, unknown> = {};
  for (const oid of new Set(b.lines)) {
    const c = (await w.log(oid, 1).catch(() => []))[0];
    const ch = byCommit.get(oid);
    const traces = ch ? traceCount(co, ch.id as number) : 0;
    commits[oid] = {
      oid, message: c?.message.trim().split("\n")[0] ?? "", at: c?.author.at ?? null, author: c?.author.name ?? null,
      change: ch ? { id: ch.id, title: ch.title, task: ch.task_id, agent: ch.agent_id, agentName: co.agentName(ch.agent_id as string), traces } : null,
    };
  }
  const blocks: { start: number; end: number; commit: string }[] = [];
  b.lines.forEach((oid, i) => {
    const last = blocks.at(-1);
    if (last && last.commit === oid) last.end = i + 1; else blocks.push({ start: i + 1, end: i + 1, commit: oid });
  });
  return { path, head, complete: b.complete, blocks, commits };
}

/** The files of main, a workspace or a change as a zip. */
export async function archive(co: Coord, q: URLSearchParams) {
  const { repo, label, at } = repoFor(co, { workspace: q.get("workspace"), change: q.get("change") });
  const w = await openRepo(co, remote(co, repo, await token(co, repo, "read")), "read");
  const flat = await w.flatten(at ?? (await w.head()));
  const files: { path: string; data: Uint8Array }[] = [];
  let size = 0;
  for (const [path, e] of flat) {
    const data = await w.readBytes(e.oid);
    size += data.length;
    if (size > 64 * 1024 * 1024) throw new HttpError(413, "too big to zip here; clone it with git instead");
    files.push({ path: `${co.project}-${label}/${path}`, data });
  }
  return new Response(zip(files), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${co.project}-${label}.zip"` } });
}

/**
 * The part of a file a read asked for: a line range (start, end), a cap (max),
 * or one declaration (symbol, with line to pick among several). With none of
 * them the whole file comes back as before, which the web Code page relies on.
 */
function part(path: string, content: string, q: URLSearchParams, where: string) {
  const symbol = q.get("symbol");
  const numbers = q.get("numbers") !== "false";
  try {
    if (symbol) {
      const r = readSymbol(path, content, symbol, { line: q.get("line"), numbers });
      if (!r) throw new HttpError(404, `no declaration named ${symbol} in ${path} (${where}); find_symbol says where it is declared`);
      return r;
    }
    if (!q.has("start") && !q.has("end") && !q.has("max")) return { content };
    return sliceLines(content, { start: q.get("start"), end: q.get("end"), max: q.get("max"), numbers });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, (e as Error).message);
  }
}

export async function readFiles(co: Coord, q: URLSearchParams) {
  const change = q.get("change");
  const { repo, at, label } = repoFor(co, { workspace: q.get("workspace"), change });
  const ref = at ?? q.get("ref") ?? "main";
  // Say which version was read, so a reviewer can't mistake main's file for the change's.
  const where = change ? `change #${Number(change)} (${at ? `landed as ${at.slice(0, 7)}` : `workspace ${repo}`})` : repo === co.mainRepo ? (ref === "main" ? "main" : ref) : `workspace ${repo}${ref === "main" ? "" : ` at ${ref}`}`;
  const read = { repo, ref: change ? label.replace(/^change-/, "change:") : ref, readFrom: where };
  const path = q.get("path");
  if (path && at) {
    // A landed change: read the file as main had it at that commit.
    const w = await openRepo(co, remote(co, repo, await token(co, repo, "read")), "read");
    const e = (await w.flatten(at)).get(path);
    if (!e) throw new HttpError(404, `${path} not found in ${where}`);
    return { ...read, path, ...part(path, await w.readText(e.oid), q, where) };
  }
  if (path) {
    const content = await co.store.readFile(repo, ref, path);
    if (content === null) throw new HttpError(404, change ? `${path} not found in ${where}; the change may delete it (get_change lists its files)` : `${path} not found in ${where}`);
    return { ...read, path, ...part(path, content, q, where) };
  }
  const key = at ? readKey(`landed:${at}`) : readKey(await co.headOf(repo));
  const files = await co.readCache.through(repo, "files", key, async () => {
    const w = await openRepo(co, remote(co, repo, await token(co, repo, "read")), "read");
    const flat = await w.flatten(at ?? (await w.head()));
    return [...flat.keys()].sort();
  });
  return { ...read, files };
}

/** Subscribe to the workspace's pushes (see events.ts). Agents can still call update_change without it. */
export async function watchPushes(co: Coord, ws: string) {
  try {
    const id = await subscribePushes(co.env, artifactsNamespace(co.env, co.jurisdiction), ws);
    if (id) co.sql.exec("UPDATE workspaces SET subscription = ? WHERE name = ?", id, ws);
  } catch (e) {
    console.error("subscribing to pushes", ws, e);
  }
}

/**
 * Artifacts says someone pushed to a workspace. Mergery's own pushes (API
 * commits, syncs) are already handled where they happen; any other push
 * shows in the activity, and an open change follows its workspace.
 */
export async function onPush(co: Coord, p: Push) {
  const ws = co.sql.exec("SELECT * FROM workspaces WHERE name = ?", p.repo).toArray()[0] as any;
  if (!ws || ws.status === "deleted") return { ignored: "not a workspace of this project" };
  if (p.ref && p.ref !== "refs/heads/main") return { ignored: `only pushes to main count (got ${p.ref})` };
  if (p.after && co.meta(`pushed:${p.repo}`) === p.after) return { ignored: "Mergery's own push" };
  co.readCache.drop(p.repo);
  co.emit("workspace.pushed", { actor: ws.agent_id, task: ws.task_id, data: { workspace: p.repo, head: p.after, before: p.before, commits: p.commits } });
  const ch = co.sql.exec("SELECT id, agent_id, head, session_url FROM changes WHERE task_id = ? AND workspace = ? AND status NOT IN ('merged','merging','abandoned','closed')", ws.task_id, p.repo).toArray()[0];
  if (!ch) return await submitOnPush(co, ws, p);
  if (!ch.session_url) await sessionFromPush(co, ws, p);
  if (p.after && ch.head === p.after) return { change: ch.id, unchanged: true };
  const owner = co.sql.exec("SELECT id, name, role FROM agents WHERE id = ?", ch.agent_id).toArray()[0] as unknown as Agent | undefined;
  if (!owner) return { change: ch.id, ignored: "its author is gone" };
  try {
    const updated = await co.updateChange(owner, ch.id as number, {}, "push");
    return { change: ch.id, status: updated.status };
  } catch (e) {
    // Merging meanwhile, or nothing against main any more: the push stays in the activity.
    if (e instanceof HttpError) return { change: ch.id, ignored: e.message };
    throw e;
  }
}

/**
 * A pushed commit can name the run that made it (an `Agent-Session:` trailer, or Claude Code's `Claude-Session:`): the task's change links to it,
 * so reviewers can open the whole session. Remembered per task, so a change submitted after the push finds it too.
 */
export function noteSession(co: Coord, taskId: number, message: string) {
  const session = sessionTrailer(message);
  if (!session || co.meta(`session_url:t${taskId}`) === session) return;
  co.setMeta(`session_url:t${taskId}`, session);
  co.sql.exec("UPDATE changes SET session_url = ? WHERE task_id = ? AND status NOT IN ('merged','abandoned','closed') AND session_url IS NULL", session, taskId);
}

/**
 * A push to a change that has no session link yet: read the pushed commit's message for one. Only the first few
 * pushes of a task are read, so an agent that never writes the trailer costs nothing after them.
 */
async function sessionFromPush(co: Coord, ws: any, p: Push) {
  const tries = Number(co.meta(`session_tries:t${ws.task_id}`) ?? "0");
  if (!p.after || tries >= 3 || co.meta(`session_url:t${ws.task_id}`)) return;
  co.setMeta(`session_tries:t${ws.task_id}`, String(tries + 1));
  try {
    const w = await openRepo(co, remote(co, ws.name, await token(co, ws.name, "read")), "read");
    noteSession(co, ws.task_id, (await w.log(p.after, 1))[0]?.message ?? "");
  } catch (e) {
    console.error("reading the pushed commit for its session", ws.name, e);
  }
}

/**
 * Submit on push: a pushed commit whose message carries a `Loom-Submit:`
 * trailer opens the task's change, so an agent with only git and a shell
 * needs no MCP or HTTP call to submit. The trailer's value (or the commit's
 * subject) is the title, the rest of the message the summary, and an
 * optional `Loom-Approach:` trailer explains a contest attempt.
 */
export async function submitOnPush(co: Coord, ws: any, p: Push) {
  if (!ws.task_id || !p.after) return { change: null };
  const task = co.sql.exec("SELECT assignee FROM tasks WHERE id = ?", ws.task_id).toArray()[0];
  const owner = task?.assignee ? co.sql.exec("SELECT id, name, role, paused FROM agents WHERE id = ?", task.assignee).toArray()[0] as unknown as Agent | undefined : undefined;
  if (!owner) return { change: null };
  let message = "";
  try {
    const w = await openRepo(co, remote(co, ws.name, await token(co, ws.name, "read")), "read");
    message = (await w.log(p.after, 1))[0]?.message ?? "";
  } catch (e) {
    console.error("reading the pushed commit", ws.name, e);
    return { change: null };
  }
  noteSession(co, ws.task_id, message);
  const sub = submitTrailers(message);
  if (!sub) return { change: null };
  try {
    const ch = await co.submitChange(owner, { taskId: ws.task_id, title: sub.title, summary: sub.summary, approach: sub.approach, context: { via: "git push", commit: p.after } });
    return { change: ch.id, submitted: true, status: ch.status };
  } catch (e) {
    // Can't submit (out of scope, a contest attempt with no approach…): say why where the agent will look.
    if (!(e instanceof HttpError)) throw e;
    co.emit("change.submit_failed", { actor: owner.id, task: ws.task_id, to: owner.id, data: { via: "git push", commit: p.after, error: e.message } });
    return { change: null, error: e.message };
  }
}
