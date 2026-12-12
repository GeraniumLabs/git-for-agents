/**
 * The sample project: a recorded story that signed-out visitors land on.
 *
 * demo/sample.mjs runs a short story through a local Mergery (four agents and
 * a person building "ratekeeper"), and scripts/record-sample.ts keeps every
 * response the app asks for, in sample-data.json. Here the Worker serves
 * those responses read-only, with no Durable Object behind them. Every time
 * in them is moved onto the viewer's clock when it is served, so the story
 * always ends a couple of minutes ago: nothing goes stale, no agent is ever
 * "gone", and nobody has to keep it running. See docs/sample.md.
 */
import data from "./sample-data.json";
import { plainLoomAct } from "./traces";

export const SAMPLE_PROJECT = "ratekeeper";

/** A real moment during the recording, and how long before the viewer's now it stands for in the story. */
export interface Anchor { at: number; ago: number }

export interface SampleData {
  project: string;
  featured: number;
  recordedAt: number;
  anchors: Anchor[];
  /** Path after /api/projects/<project>, with its query, to what the coordinator answered. */
  responses: Record<string, { status: number; body?: unknown; text?: string; type?: string }>;
}

const sample = data as unknown as SampleData;

/**
 * How long before now a recorded moment happened in the story. Between two
 * anchors, time is stretched in a straight line; before the first and after
 * the last it runs at its real pace.
 */
export function ago(t: number, anchors: Anchor[]): number {
  if (!anchors.length) return 0;
  const first = anchors[0], last = anchors[anchors.length - 1];
  if (t <= first.at) return first.ago + (first.at - t);
  if (t >= last.at) return Math.max(0, last.ago - (t - last.at));
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1], b = anchors[i];
    if (t <= b.at) return b.at === a.at ? b.ago : a.ago + ((t - a.at) / (b.at - a.at)) * (b.ago - a.ago);
  }
  return last.ago;
}

// Epoch milliseconds, epoch seconds (git), and ISO strings (transcripts) between 2023 and 2049.
const MS = [1.7e12, 2.5e12], SEC = [1.7e9, 2.5e9];
const ISO = /\b20[2-4]\d-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z\b/g;

/** Every time in a recorded value, moved so the story ends just before now. */
export function retime<T>(value: T, now: number, anchors: Anchor[]): T {
  const span = anchors.length ? [anchors[0].at - 3_600_000, anchors[anchors.length - 1].at + 3_600_000] : [0, 0];
  const shift = anchors.length ? now - anchors[anchors.length - 1].ago - anchors[anchors.length - 1].at : 0;
  // Inside the recording, stretch onto the story's timeline; outside it (a trace kept a year), just shift.
  const ms = (t: number) => Math.round(t >= span[0] && t <= span[1] ? now - ago(t, anchors) : t + shift);
  const walk = (v: any): any => {
    if (typeof v === "number") {
      if (Number.isInteger(v) && v >= MS[0] && v <= MS[1]) return ms(v);
      if (Number.isInteger(v) && v >= SEC[0] && v <= SEC[1]) return Math.round(ms(v * 1000) / 1000);
      return v;
    }
    if (typeof v === "string") return v.length >= 20 && v.includes("T") ? v.replace(ISO, (s) => new Date(ms(Date.parse(s))).toISOString()) : v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value);
}

export const READ_ONLY = "This is a sample project: a replay of agents' work, so nothing in it can change. Bring your own repository to try Mergery for real.";

/** What /api/projects lists for the sample. */
export function sampleListing() {
  const o = sample.responses["/overview"]?.body as { project?: { description?: string } } | undefined;
  return { name: SAMPLE_PROJECT, private: false, jurisdiction: null, description: o?.project?.description ?? "Sample project", sample: true };
}

/** The featured change: the sample's, unless LOOM_FEATURED names another. */
export function sampleFeatured(): string {
  return `${SAMPLE_PROJECT}/${sample.featured}`;
}

/** Look a request up among the recorded ones: exact first, then the same path with its query in another order. */
function lookup(rest: string, search: URLSearchParams) {
  const q = search.toString();
  const exact = sample.responses[`/${rest}${q ? `?${q}` : ""}`];
  if (exact) return exact;
  const want = [...search.entries()].sort().map(([k, v]) => `${k}=${v}`).join("&");
  for (const [k, v] of Object.entries(sample.responses)) {
    const [p, kq = ""] = k.split("?");
    if (p === `/${rest}` && [...new URLSearchParams(kq).entries()].sort().map(([a, b]) => `${a}=${b}`).join("&") === want) return v;
  }
  return null;
}

/** Search the sample by name or title, from the recorded lists: the app's search box asks with any text. */
function search(q: string, limit: number) {
  const present = sample.responses["/search?state=present&limit=200"]?.body as { agents?: any[] } | undefined;
  const tasks = (sample.responses["/tasks?limit=200"]?.body as any[]) ?? [];
  const needle = q.toLowerCase();
  const hit = (s: unknown) => String(s ?? "").toLowerCase().includes(needle);
  const agents = (present?.agents ?? []).filter((a) => hit(a.name) || hit(a.id)).slice(0, limit);
  const found = tasks.filter((t) => hit(t.title) || hit(t.description) || hit(`#${t.id}`)).slice(0, limit);
  return { agents, total: agents.length, tasks: found.map((t) => ({ id: t.id, title: t.title, status: t.status, assignee: t.assignee, assigneeName: t.assigneeName })), changes: [] };
}

/** Answer a request for the sample project, the way its coordinator did when it was recorded. */
export function handleSample(req: Request, rest: string): Response {
  const url = new URL(req.url);
  const now = Date.now();
  const anchors = sample.anchors;
  const headers = { "cache-control": "no-store", "x-mergery-sample": "1" };

  if (rest === "ws") {
    if (req.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    server.addEventListener("message", (e) => {
      if (e.data !== "overview") return;
      const o = sample.responses["/overview"]?.body;
      if (o) server.send(JSON.stringify({ kind: "overview", overview: retime(o, Date.now(), anchors) }));
    });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  if (req.method !== "GET" && req.method !== "HEAD") return Response.json({ error: READ_ONLY }, { status: 403, headers });
  // Nobody is a member: signed in or not, a visitor reads it like anyone signed out.
  if (rest === "me" || rest === "member") return Response.json({ error: READ_ONLY }, { status: 403, headers });

  let hit = lookup(rest, url.searchParams);
  if (!hit && rest === "search" && url.searchParams.get("q")) {
    return Response.json(search(url.searchParams.get("q")!, Number(url.searchParams.get("limit") ?? 20)), { headers });
  }
  // An agent's page asks for its activity in ranges the recording may not have opened; the whole of it will do.
  if (!hit && rest === "activity") hit = lookup(rest, new URLSearchParams(url.searchParams.get("agent") ? { agent: url.searchParams.get("agent")! } : {}));
  if (!hit) return Response.json({ error: "That isn't part of the sample project." }, { status: 404, headers });
  // Recorded before Mergery's own calls read as plain lines in the Intent view.
  if (/^changes\/\d+\/intent$/.test(rest) && Array.isArray((hit.body as any)?.agent)) hit = { ...hit, body: { ...(hit.body as any), agent: (hit.body as any).agent.map(plainLoomAct) } };
  if (hit.body !== undefined) return Response.json(retime(hit.body, now, anchors), { status: hit.status, headers });
  return new Response(retime(hit.text ?? "", now, anchors), { status: hit.status, headers: { ...headers, "content-type": hit.type || "text/plain; charset=utf-8" } });
}
