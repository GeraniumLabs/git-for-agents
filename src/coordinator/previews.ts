// Previews: a link per change to see what it builds, before it lands. Moved out
// of ProjectCoordinator as plain functions over the coordinator (see
// ./context.ts). The preview settings stay on the class as a getter; git goes
// through ./git.ts.

import type { Agent } from "../coordinator";
import type { Coord } from "./context";
import { secretsFor } from "./checks";
import { openMain, remote, token } from "./git";
import { chargeChecks } from "./quotas";
import { HttpError, MERGE_IDENTITY } from "./shared";
import { typeOf } from "../attachments";
import { runCheck, untar } from "../checks";
import { type GitRepo, WS_DEPTH } from "../gitops";

const WEB_TYPES: Record<string, string> = { js: "text/javascript", mjs: "text/javascript", css: "text/css", html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", map: "application/json", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", txt: "text/plain; charset=utf-8", webmanifest: "application/manifest+json" };
const previewType = (path: string) => WEB_TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? typeOf(path);
/** A preview is at most this big. */
const MAX_PREVIEW_FILES = 2000;
const MAX_PREVIEW_BYTES = 50 * 1024 * 1024;

export function setPreview(co: Coord, p: any) {
  if (!p) { co.sql.exec("DELETE FROM meta WHERE key = 'preview'"); return; }
  const command = typeof p.command === "string" && p.command.trim() ? p.command.trim().slice(0, 2000) : null;
  const dir = String(p.dir ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (dir.split("/").includes("..")) throw new HttpError(400, "the preview folder is a path inside the repository");
  if (command && !co.checks) throw new HttpError(409, "a preview with a build command runs in the check container: set a check command first");
  co.setMeta("preview", JSON.stringify({ command, dir }));
}

/** The link's token: who has the link can see the preview, as with an unlisted page. */
export async function previewToken(co: Coord, id: number): Promise<string> {
  const secret = co.env.LOOM_SECRET_KEY ?? co.env.LOOM_ADMIN_TOKEN ?? "loom-dev";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`preview:${co.project}:${id}`)));
  return [...mac.subarray(0, 10)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function previewUrl(co: Coord, id: number): Promise<string> {
  const origin = co.env.LOOM_PREVIEW_ORIGIN ?? co.meta("origin") ?? "";
  return `${origin}/preview/${co.project}/${id}/${await previewToken(co, id)}/`;
}

export async function previewView(co: Coord, id: number) {
  const r = co.sql.exec("SELECT * FROM previews WHERE change_id = ?", id).toArray()[0] as any;
  if (!r) return co.previewSettings ? { status: "none" } : null;
  return { status: r.status, head: r.head, files: r.files, bytes: r.bytes, error: r.error, ms: r.ms, builtAt: r.built_at, url: r.status === "ready" ? await previewUrl(co, id) : null, current: r.head === co.change(id).head };
}

export async function requestPreview(co: Coord, actor: Agent, id: number) {
  if (!co.previewSettings) throw new HttpError(409, "this project has no previews; an owner turns them on in Settings");
  const ch = co.change(id);
  if (["merged", "closed", "abandoned"].includes(ch.status as string)) throw new HttpError(409, `change ${id} is ${ch.status}`);
  queuePreview(co, id);
  return { ...(await previewView(co, id)), note: "Building; preview.ready says when it's up" };
}

export function queuePreview(co: Coord, id: number) {
  const ch = co.change(id);
  co.sql.exec("INSERT INTO previews (change_id, head, status) VALUES (?, ?, 'building') ON CONFLICT (change_id) DO UPDATE SET head = excluded.head, status = 'building', error = NULL", id, ch.head);
  co.evalChain = co.evalChain.then(() => buildPreview(co, id, ch.head as string)).catch((e) => {
    co.sql.exec("UPDATE previews SET status = 'failed', error = ? WHERE change_id = ?", String(e?.message ?? e).slice(0, 500), id);
  });
  co.waitUntil(co.evalChain);
}

/** What a change would land as: main with its workspace merged in (or the workspace alone when they conflict). */
export async function landingCommit(co: Coord, w: GitRepo, ch: any): Promise<string> {
  const main = (await w.head())!;
  const fetched = await w.fetchFrom("ws", remote(co, ch.workspace, await token(co, ch.workspace, "read")), "main", WS_DEPTH);
  const merged = await w.isAncestor(main, fetched) ? null : await w.merge(main, fetched);
  return merged?.tree ? w.commit(merged.tree, [main, fetched], "preview", MERGE_IDENTITY) : fetched;
}

export async function buildPreview(co: Coord, id: number, head: string) {
  const ch = co.change(id);
  const settings = co.previewSettings;
  if (!settings || ch.head !== head) return;
  const started = Date.now();
  const w = await openMain(co, "read");
  const commit = await landingCommit(co, w, ch);
  const flat = await w.flatten(commit);
  let files = new Map<string, Uint8Array>();
  if (settings.command) {
    const all = new Map<string, { bytes: Uint8Array; mode: string }>();
    for (const [path, { oid, mode }] of flat) all.set(path, { bytes: await w.readBytes(oid), mode });
    const pool = await co.meter("checks", { gate: true });
    if (pool && !pool.ok) throw new Error(co.poolEmpty("checks", pool, "previews don't build"));
    const r = await runCheck(co.env, co.project, all, settings.command, co.checks?.timeoutSec ?? 600, await secretsFor(co, true), settings.dir || ".", co.checkSize, `preview:${id}`);
    chargeChecks(co, [ch.agent_id], r.ms);
    await co.meter("checks", { add: co.checkMinutesOf(r.ms) });
    if (!r.ok || !r.archive) throw new Error(`the build failed:\n${r.output.slice(-1200)}`);
    files = untar(r.archive);
  } else {
    const pre = settings.dir ? `${settings.dir}/` : "";
    for (const [path, { oid }] of flat) if (!pre || path.startsWith(pre)) files.set(path.slice(pre.length), await w.readBytes(oid));
  }
  let bytes = 0;
  for (const b of files.values()) bytes += b.byteLength;
  if (files.size > MAX_PREVIEW_FILES) throw new Error(`a preview is at most ${MAX_PREVIEW_FILES} files; this one has ${files.size}`);
  if (bytes > MAX_PREVIEW_BYTES) throw new Error(`a preview is at most ${MAX_PREVIEW_BYTES / 1024 / 1024} MB; this one is ${(bytes / 1024 / 1024).toFixed(1)} MB`);
  const base = `${co.project}/previews/${id}/${head}/`;
  for (const [path, b] of files) await co.context.put(base + path, b, { httpMetadata: { contentType: previewType(path) } });
  if (co.change(id).head !== head) return; // a newer version is on its way
  // The previous version's files go.
  const old = await co.context.list({ prefix: `${co.project}/previews/${id}/` });
  const stale = old.objects.map((o) => o.key).filter((k) => !k.startsWith(base));
  if (stale.length) await co.context.delete(stale.slice(0, 1000));
  co.sql.exec("UPDATE previews SET status = 'ready', head = ?, files = ?, bytes = ?, error = NULL, ms = ?, built_at = ? WHERE change_id = ?", head, files.size, bytes, Date.now() - started, Date.now(), id);
  co.emit("preview.ready", { change: id, task: ch.task_id, to: ch.agent_id, data: { url: await previewUrl(co, id), files: files.size } });
}

/**
 * Serve a preview's file. It's code an agent wrote, so it gets an opaque
 * origin (a sandbox CSP): it can't read Mergery's cookies or act as the viewer.
 * Set LOOM_PREVIEW_ORIGIN to serve previews from a separate domain as well.
 */
export async function servePreview(co: Coord, id: number, token: string, path: string): Promise<Response> {
  if (!id || token !== (await previewToken(co, id))) return new Response("no such preview", { status: 404 });
  const r = co.sql.exec("SELECT head, status FROM previews WHERE change_id = ?", id).toArray()[0] as any;
  if (!r || r.status !== "ready") return new Response(r?.status === "building" ? "This preview is still building; reload in a moment." : "no preview for this change yet", { status: r?.status === "building" ? 503 : 404, headers: { "retry-after": "5" } });
  const base = `${co.project}/previews/${id}/${r.head}/`;
  const clean = decodeURIComponent(path).replace(/^\/+/, "");
  if (clean.split("/").includes("..")) return new Response("bad path", { status: 400 });
  const tries = !clean || clean.endsWith("/") ? [`${clean}index.html`] : [clean, `${clean}/index.html`, `${clean}.html`];
  let obj: R2ObjectBody | null = null;
  for (const t of tries) if ((obj = await co.context.get(base + t))) break;
  // A single-page app routes on the client: unknown paths get its index.html.
  if (!obj && !/\.[a-z0-9]+$/i.test(clean)) obj = await co.context.get(`${base}index.html`);
  if (!obj) return new Response("not found in this preview", { status: 404 });
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
      "x-robots-tag": "noindex, nofollow, noarchive, nosnippet", "referrer-policy": "no-referrer", "cache-control": "private, max-age=30", "x-content-type-options": "nosniff",
    },
  });
}
