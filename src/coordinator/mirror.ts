// Main out to GitHub and release tags: the mirror that keeps up after each
// landing, one-off exports, and annotated tags sent to Mergery's repository and
// the mirror. Moved out of ProjectCoordinator as plain functions over the
// coordinator (see ./context.ts). The mirror's state (mirrorConfig, mirrorLast,
// tagsGone…) stays on the class as getters. Git goes through ./git.ts; URL and
// error shapes with no storage are in ../mirror.ts and ../releases.ts.

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { mainRemote, openMain, openRepo, remote, token } from "./git";
import { HttpError } from "./shared";
import { MIRROR_OUTSTANDING_MS, pending, queued, sendEffect } from "./effects";
import type { EffectReport, MirrorPushRun } from "../effects";
import { DivergedError, type TagObject, type TagUpdate, Workspace, pushTags, remoteTags, tagOid } from "../gitops";
import { type MirrorConfig, type MirrorRun, mirrorBranch, mirrorName, mirrorStopped, mirrorUrl, plausibleToken, pushError, pushRefused } from "../mirror";
import { MAX_TAG_NOTES, draftNotes, validTagName } from "../releases";
import { seal, sealer, unseal } from "../secrets";

/** How long one push to the mirror may take before it counts as stuck and is tried again. */
const MIRROR_PUSH_MS = 120_000;


export async function mirrorToken(co: Coord): Promise<string | null> {
  const row = JSON.parse(co.meta("mirror_token") ?? "null");
  return row ? unseal(co.env, co.project, row) : null;
}

/**
 * Save where main is mirrored: { url, branch?, auto?, token? }. A new token
 * is checked by asking the host to accept a push (nothing is sent) and kept
 * sealed. Changing the repository without a new token keeps the old one.
 */
export async function setMirror(co: Coord, actor: Agent, body: { url?: string; repo?: string; branch?: string; auto?: boolean; token?: string }) {
  const prev = co.mirrorConfig;
  let url: string, branch: string;
  try {
    url = body.url !== undefined || body.repo !== undefined ? mirrorUrl(body.url ?? body.repo ?? "") : prev?.url ?? mirrorUrl("");
    branch = body.branch !== undefined ? mirrorBranch(body.branch) : prev?.branch ?? "main";
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  let token: string | null = null;
  if (body.token !== undefined && body.token !== null && body.token !== "") {
    try { token = plausibleToken(body.token); } catch (e: any) { throw new HttpError(400, e.message); }
    if (!sealer(co.env)) throw new HttpError(503, "set LOOM_SECRET_KEY on the Worker first, so the token can be kept encrypted");
  } else if (!co.meta("mirror_token")) {
    throw new HttpError(400, "add a token that can push to that repository: on GitHub, a fine-grained token with Contents: read and write on it");
  }
  const check = token ?? (await mirrorToken(co));
  if (!check) throw new HttpError(400, "the saved token can't be read any more (the Worker secret that sealed it changed); paste it again");
  // Is the token good for pushing there? The host's push advertisement answers that without sending anything.
  try {
    await Workspace.remoteHead(url, check, branch);
  } catch (e: any) {
    throw new HttpError(400, pushError(url, e));
  }
  if (token) {
    const sealed = await seal(co.env, co.project, token);
    co.setMeta("mirror_token", JSON.stringify({ ct: sealed.ct, iv: sealed.iv, sealed_by: sealed.by, last4: token.slice(-4), set_by: actor.id, set_at: Date.now() }));
  }
  const auto = body.auto !== undefined ? !!body.auto : prev?.auto ?? true;
  const config: MirrorConfig = { url, branch, auto, setBy: actor.id, setAt: Date.now() };
  co.setMeta("mirror", JSON.stringify(config));
  // The token was just checked against the host: a refusal recorded before no longer holds, so keeping up resumes.
  const last = co.mirrorLast;
  if (last?.refused) co.setMeta("mirror_last", JSON.stringify({ ...last, refused: undefined }));
  co.emit("mirror.set", { actor: actor.id, data: { repo: mirrorName(url), branch, auto, newToken: !!token } });
  // Catch the copy up now, rather than at the next landing.
  if (auto) mirrorSoon(co);
  return co.mirrorStatus;
}

export function removeMirror(co: Coord, actor: Agent) {
  const c = co.mirrorConfig;
  co.setMeta("mirror", null);
  co.setMeta("mirror_token", null);
  if (c) co.emit("mirror.removed", { actor: actor.id, data: { repo: mirrorName(c.url) } });
  return co.mirrorStatus;
}

/**
 * Push main somewhere now. With no url, to the saved mirror with its token.
 * With a url (and token), a one-off export: the token is used for this push
 * and not kept. `force` overwrites a copy someone pushed to directly.
 */
export async function exportMain(co: Coord, actor: Agent, body: { url?: string; repo?: string; branch?: string; token?: string; force?: boolean }) {
  const saved = co.mirrorConfig;
  const target = body.url ?? body.repo;
  let url: string, branch: string, token: string | null;
  try {
    url = target ? mirrorUrl(target) : saved?.url ?? mirrorUrl("");
    branch = body.branch !== undefined ? mirrorBranch(body.branch) : !target || url === saved?.url ? saved?.branch ?? "main" : "main";
    token = body.token ? plausibleToken(body.token) : url === saved?.url ? await mirrorToken(co) : null;
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  if (!token) throw new HttpError(400, url === saved?.url ? "the saved token can't be read any more; save it again under Settings" : "add a token that can push to that repository: on GitHub, a fine-grained token with Contents: read and write on it");
  const run = await serialMirror(co, () => pushMain(co, url, branch, token!, !!body.force, actor.id));
  if (!run.ok) throw new HttpError(run.diverged ? 409 : 502, run.error!);
  return { ...run, repo: mirrorName(url) };
}

/** The mirror keeping up: after a landing, push main if the mirror is on. Landings close together share one push. */
export function mirrorSoon(co: Coord) {
  const c = co.mirrorConfig;
  if (!c?.auto || mirrorStopped(c, co.mirrorLast)) return;
  if (queued(co)) return void queueMirror(co).catch((e) => console.error("mirror", e));
  if (co.mirrorQueued) return;
  co.mirrorQueued = true;
  const run = serialMirror(co, async () => {
    co.mirrorQueued = false;
    const now = co.mirrorConfig;
    if (!now?.auto || mirrorStopped(now, co.mirrorLast)) return null;
    const token = await mirrorToken(co);
    if (!token) return recordMirror(co, { url: now.url, branch: now.branch, commit: co.meta("main_head"), before: null, ok: false, error: "the saved token can't be read any more (the Worker secret that sealed it changed); save it again under Settings", by: null, at: Date.now() });
    return pushMain(co, now.url, now.branch, token, false, null);
  });
  co.waitUntil(run.catch((e) => console.error("mirror", e)));
}

/**
 * The mirror behind main: a push that was cut off, or never started, because the object was stopped once the merge
 * pass ended (Dec 12: #27 landed at 19:51Z and never reached GitHub; pushes for #24 and #26 did, but neither was
 * recorded, so no failure ever showed). Runs at the end of every alarm, awaited so the object stays up for it, with
 * a time limit, and says when to come back if it didn't take. A diverged copy waits for a person.
 */
export async function mirrorCatchUp(co: Coord): Promise<number | null> {
  const c = co.mirrorConfig;
  const head = co.meta("main_head");
  const last = co.mirrorLast;
  // A diverged copy or a refused token waits for a person: trying on every alarm only repeats the failure.
  if (!c?.auto || !head || mirrorStopped(c, last) || (last?.ok && last.commit === head)) { co.setMeta("mirror_catchup_tries", null); return null; }
  const tries = Number(co.meta("mirror_catchup_tries") ?? 0);
  const later = Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(tries, 5));
  if (queued(co)) {
    // On the queue: one push on its way is enough; otherwise send one. The alarm looks again later either way.
    if (!pending(co, "mirror", "mirror", Date.now() - MIRROR_OUTSTANDING_MS)) await queueMirror(co);
    co.setMeta("mirror_catchup_tries", String(tries + 1));
    return later;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), MIRROR_PUSH_MS); });
  const push = serialMirror(co, async () => {
    const token = await mirrorToken(co);
    return token ? pushMain(co, c.url, c.branch, token, false, null) : null;
  });
  const run = await Promise.race([push, timedOut]).catch(() => null);
  if (timer !== undefined) clearTimeout(timer);
  if (run === "timeout") {
    // A push that hangs would hold every later one behind it: start the queue afresh.
    co.mirrorChain = Promise.resolve();
    co.mirrorQueued = false;
    recordMirror(co, { url: c.url, branch: c.branch, commit: head, before: null, ok: false, by: null, at: Date.now(), error: `the push to ${mirrorName(c.url)} took longer than ${MIRROR_PUSH_MS / 1000}s; trying again` });
  }
  const now = co.mirrorLast;
  if (now?.ok && now.commit === head) { co.setMeta("mirror_catchup_tries", null); return null; }
  co.setMeta("mirror_catchup_tries", String(tries + 1));
  return later;
}

/**
 * Push main out through the effects queue: the checkout and the push run in
 * the Worker, not here. One push at a time: while one is on its way, a newer
 * landing only marks that another is wanted, and onMirrorRun sends it. The
 * consumer pushes main's head as it is when it runs.
 */
export async function queueMirror(co: Coord) {
  const c = co.mirrorConfig;
  if (!c?.auto || mirrorStopped(c, co.mirrorLast)) return;
  if (pending(co, "mirror", "mirror", Date.now() - MIRROR_OUTSTANDING_MS)) { co.setMeta("mirror_again", "1"); return; }
  co.setMeta("mirror_again", null);
  const sealed = JSON.parse(co.meta("mirror_token") ?? "null");
  if (!sealed) return recordMirror(co, { url: c.url, branch: c.branch, commit: co.meta("main_head"), before: null, ok: false, error: "no token is saved for the mirror; save one under Settings", by: null, at: Date.now() });
  // A token of its own, good for the hour the queue may spend trying (the cached one may have minutes left).
  sendEffect(co, { kind: "mirror", url: c.url, branch: c.branch, token: { ct: sealed.ct, iv: sealed.iv, sealed_by: sealed.sealed_by }, main: remote(co, co.mainRepo, await co.store.token(co.mainRepo, "read", 3600)), by: null }, "mirror");
}

/** What a queued push did: recorded as pushMain would, then the tags, then the push a later landing asked for. */
export async function onMirrorRun(co: Coord, b: { url: string; branch: string; by: string | null }, r: EffectReport, finished: boolean) {
  const run = (r.result ?? null) as MirrorPushRun | null;
  const base = { url: b.url, branch: b.branch, by: b.by, at: Date.now() };
  if (run?.ok) recordMirror(co, { ...base, commit: run.commit, before: run.before, ok: true, upToDate: run.upToDate, forced: run.forced });
  else if (run?.diverged) recordMirror(co, { ...base, commit: run.commit, before: run.before, ok: false, diverged: true, error: divergedError(b.url, b.branch) });
  else if (run?.refused) recordMirror(co, { ...base, commit: run.commit ?? co.meta("main_head"), before: null, ok: false, refused: true, error: run.error });
  else {
    // The dead-letter report carries no push of its own, only "gave up after 6 tries": keep the last try's reason,
    // which says what's wrong, rather than hiding it behind the count.
    const prev = co.mirrorLast;
    const error = run?.error ?? (!r.ok && r.dead && prev && !prev.ok && prev.url === b.url && prev.error ? prev.error : r.ok ? "the push said nothing" : r.error);
    recordMirror(co, { ...base, commit: run?.commit ?? co.meta("main_head"), before: null, ok: false, error });
  }
  if (!finished) return;
  if (run?.ok && b.url === co.mirrorConfig?.url && tagsPending(co, "mirror")) co.waitUntil(serialTags(co, () => syncTags(co, "mirror")).catch((e) => console.error("tags", e)));
  // Landed while this one was on its way: push again, for the newer head.
  if (co.meta("mirror_again") && !run?.diverged && !run?.refused) await queueMirror(co);
}

function divergedError(url: string, branch: string) {
  return `${mirrorName(url)} has commits on ${branch} that aren't on Mergery's main, so nothing was pushed. Someone pushed to the copy directly. An owner can overwrite it with Push now › Overwrite, or point the mirror at another branch`;
}

/** One push at a time, in order, so two never race to move the copy. */
export function serialMirror<T>(co: Coord, work: () => Promise<T>): Promise<T> {
  const next = co.mirrorChain.then(work, work);
  co.mirrorChain = next.catch(() => {});
  return next;
}

/** Push main's head as it is now. Never throws: the outcome is recorded and returned. */
export async function pushMain(co: Coord, url: string, branch: string, token: string, force: boolean, by: string | null): Promise<MirrorRun> {
  const commit = co.meta("main_head");
  const base = { url, branch, commit, by, at: Date.now() };
  if (!commit) return recordMirror(co, { ...base, before: null, ok: false, error: "main has no commits yet" });
  let pushing = false;
  try {
    const w = await openRepo(co, await mainRemote(co, "read"), "mirror");
    pushing = true;
    const r = await w.pushOut(url, token, commit, branch, force);
    const run = recordMirror(co, { ...base, before: r.before, ok: true, upToDate: !r.pushed, forced: r.forced || undefined, at: Date.now() });
    // The mirror's tags follow main: a tag made since, or one whose commit only just got there.
    if (url === co.mirrorConfig?.url && tagsPending(co, "mirror")) await serialTags(co, () => syncTags(co, "mirror"));
    return run;
  } catch (e: any) {
    if (e instanceof DivergedError) {
      return recordMirror(co, { ...base, before: e.theirs, ok: false, diverged: true, at: Date.now(), error: divergedError(url, branch) });
    }
    return recordMirror(co, { ...base, before: null, ok: false, error: pushError(url, e), ...(pushing && pushRefused(e) ? { refused: true } : {}), at: Date.now() });
  }
}

export function recordMirror(co: Coord, run: MirrorRun): MirrorRun {
  const prev = co.mirrorLast;
  co.setMeta("mirror_last", JSON.stringify(run));
  const data = { repo: mirrorName(run.url), branch: run.branch, commit: run.commit, before: run.before, forced: run.forced ?? false, by: run.by };
  if (run.ok && !run.upToDate) co.emit("mirror.pushed", { actor: run.by, data });
  // A failure is news once, not on every landing that fails the same way.
  else if (!run.ok && (prev?.ok !== false || prev.error !== run.error || run.by)) co.emit("mirror.failed", { actor: run.by, data: { ...data, error: run.error, diverged: run.diverged ?? false } });
  return run;
}

/** The landed history of main, oldest first: one entry per commit that moved it. */
/** Tags on main, newest first: the version and commit each marks, its notes, and how many changes landed in it. */
export function listTags(co: Coord) {
  const rows = co.sql.exec("SELECT name, version, commit_sha, notes, created_by, created_at, git_oid, git_error, mirror_oid, mirror_error FROM tags ORDER BY version DESC, created_at DESC").toArray();
  const mirror = co.mirrorConfig;
  const mirrorCurrent = !!mirror && co.meta("tags_mirror_url") === mirror.url;
  return {
    mainVersion: co.mainVersion,
    mirror: mirror ? mirrorName(mirror.url) : null,
    tags: rows.map((t, i) => {
      const prev = (rows.slice(i + 1).find((r) => (r.version as number) < (t.version as number))?.version as number | undefined) ?? 0;
      return {
        name: t.name, version: t.version, commit: t.commit_sha, notes: t.notes ?? "", createdBy: t.created_by, createdByName: t.created_by ? co.agentName(t.created_by as string) : null, createdAt: t.created_at,
        changes: co.sql.exec("SELECT COUNT(*) AS n FROM changes WHERE status = 'merged' AND merged_version > ? AND merged_version <= ?", prev, t.version).one().n as number,
        // In git: on Mergery's repository, and on the mirror when there is one. A failure is shown here and tried again after the next landing.
        git: { ok: !!t.git_oid, error: (t.git_error as string | null) ?? null },
        mirror: mirror ? { repo: mirrorName(mirror.url), ok: mirrorCurrent && !!t.mirror_oid, error: mirrorCurrent ? (t.mirror_error as string | null) ?? null : null } : null,
      };
    }),
  };
}

/** What landed after the newest tag below version (default main) up to it, and release notes drafted from it. */
export function tagDraft(co: Coord, at: string | null) {
  const version = at ? Math.trunc(Number(at)) : co.mainVersion;
  if (!Number.isFinite(version) || version < 0 || version > co.mainVersion) throw new HttpError(400, `version is a version of main, 0 to ${co.mainVersion}`);
  const since = co.sql.exec("SELECT name, version FROM tags WHERE version < ? ORDER BY version DESC LIMIT 1", version).toArray()[0] ?? null;
  const from = (since?.version as number | undefined) ?? 0;
  const changes = co.sql.exec("SELECT id, title, task_id, merged_version FROM changes WHERE status = 'merged' AND merged_version > ? AND merged_version <= ? ORDER BY merged_version DESC, id DESC LIMIT 500", from, version).toArray()
    .map((c) => ({ id: c.id as number, title: c.title as string, taskId: (c.task_id as number) ?? null, version: c.merged_version as number }));
  const changeIds = changes.map((c) => c.id), taskIds = [...new Set(changes.map((c) => c.taskId).filter((t): t is number => !!t))];
  const decisions = changeIds.length ? co.sql.exec(`SELECT id, question, decision, change_id, task_id FROM decisions WHERE retired_at IS NULL AND (change_id IN (${changeIds.map(() => "?").join(",")})${taskIds.length ? ` OR task_id IN (${taskIds.map(() => "?").join(",")})` : ""}) ORDER BY id`, ...changeIds, ...taskIds).toArray()
    .map((d) => ({ id: d.id as number, question: d.question as string | null, decision: d.decision as string, changeId: d.change_id as number | null, taskId: d.task_id as number | null })) : [];
  return { version, since: since ? { name: since.name, version: since.version } : null, changes, decisions, notes: draftNotes(changes, decisions) };
}

/** Owners only (checked by the caller): mark a version of main (default the current one) with a name and notes. */
export async function createTag(co: Coord, actor: Agent, body: { name?: unknown; notes?: unknown; version?: unknown }) {
  const name = validTagName(body?.name);
  if (!name) throw new HttpError(400, "a tag name is letters, digits, dots, dashes and underscores, like v1.2.0");
  if (co.sql.exec("SELECT 1 FROM tags WHERE name = ?", name).toArray().length) throw new HttpError(409, `there's already a tag ${name}; delete it first to move it`);
  const notes = String(body?.notes ?? "").trim();
  if (notes.length > MAX_TAG_NOTES) throw new HttpError(400, `release notes are at most ${MAX_TAG_NOTES.toLocaleString()} characters`);
  const version = body?.version === undefined || body?.version === null || body?.version === "" ? co.mainVersion : Math.trunc(Number(body.version));
  if (!Number.isFinite(version) || version < 1 || version > co.mainVersion) throw new HttpError(400, co.mainVersion ? `version is a version of main, 1 to ${co.mainVersion}` : "nothing has landed on main yet, so there's no version to tag");
  let commit: string | null = null;
  if (version === co.mainVersion) commit = await (await openMain(co, "read")).head().catch(() => null) ?? null;
  if (!commit) commit = (co.sql.exec("SELECT merged_commit FROM changes WHERE status = 'merged' AND merged_version = ? AND merged_commit IS NOT NULL ORDER BY id DESC LIMIT 1", version).toArray()[0]?.merged_commit as string | undefined) ?? null;
  const at = Date.now();
  const tagger = { name: actor.name, email: `${actor.id}@agents.mergery.dev`, at };
  co.sql.exec("INSERT INTO tags (name, version, commit_sha, notes, created_by, created_at, tagger) VALUES (?, ?, ?, ?, ?, ?, ?)", name, version, commit, notes, actor.id, at, JSON.stringify(tagger));
  co.emit("tag.created", { actor: actor.id, data: { name, version } });
  // The tag is kept whatever git says: a failure shows on it and is tried again after the next landing.
  await serialTags(co, () => syncTags(co, "git"));
  mirrorTagsSoon(co);
  return listTags(co).tags.find((t) => t.name === name);
}

export async function deleteTag(co: Coord, actor: Agent, name: string) {
  const row = co.sql.exec("SELECT * FROM tags WHERE name = ?", name).toArray()[0];
  if (!row) throw new HttpError(404, `no tag ${name}`);
  // Remember what the tag object was, so git and the mirror lose it too, and only it: a tag of that name someone else made stays.
  const tag = tagObject(co, row);
  if (tag) {
    const gone = co.tagsGone;
    gone[name] = { oid: await tagOid(tag), git: true, mirror: !!co.mirrorConfig || undefined };
    co.setMeta("tags_gone", JSON.stringify(gone));
  }
  co.sql.exec("DELETE FROM tags WHERE name = ?", name);
  co.emit("tag.deleted", { actor: actor.id, data: { name, version: row.version } });
  if (tag) {
    await serialTags(co, () => syncTags(co, "git"));
    mirrorTagsSoon(co);
  }
  return { ok: true, name };
}

/** One tag sync at a time, so two never race over what's pending. */
export function serialTags<T>(co: Coord, work: () => Promise<T>): Promise<T> {
  const next = co.tagChain.then(work, work);
  co.tagChain = next.catch(() => {});
  return next;
}

/** The annotated tag a row stands for. Tags from before tags went to git get their tagger fixed now, so the object stays the same. */
export function tagObject(co: Coord, row: Record<string, any>): TagObject | null {
  if (!row.commit_sha) return null;
  let tagger = row.tagger ? JSON.parse(row.tagger as string) : null;
  if (!tagger) {
    const by = row.created_by as string | null;
    tagger = { name: (by && co.agentName(by)) || "Mergery", email: `${by ?? "mergery"}@agents.mergery.dev`, at: row.created_at as number };
    co.sql.exec("UPDATE tags SET tagger = ? WHERE name = ? AND created_at = ?", JSON.stringify(tagger), row.name, row.created_at);
  }
  return { name: row.name as string, commit: row.commit_sha as string, notes: (row.notes as string) ?? "", tagger };
}

/** Whether git or the mirror has tag work waiting. Asked before any network call, so a landing with nothing to do costs nothing. */
export function tagsPending(co: Coord, target: "git" | "mirror"): boolean {
  if (target === "mirror") {
    const c = co.mirrorConfig;
    if (!c) return false;
    if (co.meta("tags_mirror_url") !== c.url) return !!co.sql.exec("SELECT 1 FROM tags LIMIT 1").toArray().length;
  }
  return !!co.sql.exec(`SELECT 1 FROM tags WHERE ${target}_oid IS NULL AND commit_sha IS NOT NULL LIMIT 1`).toArray().length || Object.values(co.tagsGone).some((g) => g[target]);
}

/** After a tag is made or deleted: the mirror follows, if it keeps up by itself. */
export function mirrorTagsSoon(co: Coord) {
  if (!co.mirrorConfig?.auto) return;
  co.waitUntil(serialMirror(co, () => serialTags(co, () => syncTags(co, "mirror"))).catch((e) => console.error("mirror tags", e)));
}

/**
 * Bring git's or the mirror's tags in line with Mergery's: send the tags it lacks, remove the ones that were deleted.
 * A tag of the same name that Mergery didn't make is left alone. Never throws: each tag records how it went.
 */
export async function syncTags(co: Coord, target: "git" | "mirror"): Promise<void> {
  const mirror = co.mirrorConfig;
  if (target === "mirror") {
    if (!mirror) return;
    // A new mirror starts from nothing: every tag goes to it, and deletes meant for the old one are dropped.
    if (co.meta("tags_mirror_url") !== mirror.url) {
      co.sql.exec("UPDATE tags SET mirror_oid = NULL, mirror_error = NULL");
      const gone = co.tagsGone;
      for (const g of Object.values(gone)) delete g.mirror;
      co.setMeta("tags_gone", JSON.stringify(gone));
      co.setMeta("tags_mirror_url", mirror.url);
    }
  }
  const rows = co.sql.exec("SELECT * FROM tags").toArray();
  const mark = (row: Record<string, any>, oid: string | null, error: string | null) =>
    co.sql.exec(`UPDATE tags SET ${target}_oid = ?, ${target}_error = ? WHERE name = ? AND created_at = ?`, oid, error ? error.slice(0, 500) : null, row.name, row.created_at);
  let url = "", username = "x", token: string | null = null;
  try {
    if (target === "git") {
      ({ url, token } = await mainRemote(co, "write"));
    } else {
      url = mirror!.url;
      username = "x-access-token";
      token = await mirrorToken(co);
    }
    if (!token) throw new Error("the saved token can't be read any more (the Worker secret that sealed it changed); save it again under Settings");
    const there = await remoteTags(url, username, token);
    const gone = co.tagsGone;
    const updates: TagUpdate[] = [];
    const want = new Map<string, { row: Record<string, any>; oid: string }>();
    const settled = new Map<string, string>();
    for (const row of rows) {
      const tag = tagObject(co, row);
      if (!tag) { mark(row, null, "no commit was recorded for this tag, so it can't go to git"); continue; }
      const oid = await tagOid(tag);
      const have = there.get(tag.name) ?? null;
      if (have === oid) { mark(row, oid, null); settled.set(tag.name, oid); continue; }
      if (have && have !== gone[tag.name]?.oid) { mark(row, null, `there's already a tag ${tag.name} there that Mergery didn't make, so it was left alone`); continue; }
      updates.push({ name: tag.name, old: have, tag });
      want.set(tag.name, { row, oid });
    }
    const removing = new Map<string, string>();
    for (const [name, g] of Object.entries(gone)) {
      if (!g[target] || want.has(name)) continue;
      // Only the tag Mergery made goes; missing there, or someone else's tag now, there's nothing to remove.
      if (there.get(name) === g.oid) updates.push({ name, old: g.oid, tag: null });
      removing.set(name, g.oid);
    }
    const results = await pushTags(url, username, token, updates);
    for (const [name, { row, oid }] of want) {
      const error = results.get(name);
      mark(row, error ? null : oid, error ? `turned away: ${error}` : null);
      if (!error) settled.set(name, oid);
    }
    // Done with a delete once it's gone there, or a new tag of the name replaced it. Read again: a tag may have been deleted meanwhile.
    const now = co.tagsGone;
    for (const [name, oid] of removing) if (!results.get(name) && now[name]?.oid === oid) delete now[name][target];
    // (A delete of the tag just sent, made while this ran, names that tag's own oid and stays.)
    for (const [name, oid] of settled) if (now[name] && now[name].oid !== oid) delete now[name][target];
    for (const [name, g] of Object.entries(now)) if (!g.git && !g.mirror) delete now[name];
    co.setMeta("tags_gone", Object.keys(now).length ? JSON.stringify(now) : null);
  } catch (e: any) {
    console.error(`tags to ${target}`, e);
    const error = target === "mirror" ? pushError(url, e) : `couldn't reach Mergery's repository: ${String(e?.message ?? e).slice(0, 300)}`;
    for (const row of rows) if (!row[`${target}_oid`]) mark(row, null, error);
  }
}
