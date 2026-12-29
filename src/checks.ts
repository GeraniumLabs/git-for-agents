// Checks: run a project's test command against the code that would land.
//
// On Cloudflare, each run happens in a container started by the CheckRunner
// Durable Object (one per project), so agents' code never runs in the Worker.
// In local development the Artifacts shim runs the command in a temp
// directory instead.

import { maskSecrets } from "./mask";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export interface CheckResult {
  ok: boolean;
  exitCode: number;
  /** The end of stdout and stderr together, which is where test runners put the failures. */
  output: string;
  ms: number;
  /** "container" or "local". */
  runner: string;
  /** The command that ran. */
  command: string;
  /** With collect: the folder it named, as a tar, when the command passed. */
  archive?: Uint8Array;
  /** With a source: getting the code failed, so nothing ran. The caller can send the files instead. */
  fetchFailed?: boolean;
  /** A newer run from the same caller (see runCheck's caller) took this one's place, so it was stopped. */
  replaced?: boolean;
}

/** What a run that gave way to a newer run from the same caller returns: not a failure of the code. */
export const REPLACED_EXIT = 143;
export const replacedResult = () => ({ ok: false, exitCode: REPLACED_EXIT, replaced: true as const, output: "[Mergery] Stopped: a newer run from the same caller replaced this one before it finished. This says nothing about the code." });

/**
 * Raised when a run waited its whole time limit for other callers' runs and
 * never started. The project's one machine was busy, the code wasn't tested.
 */
export class CheckBusyError extends Error {
  constructor(waitedSec: number, ahead: number) {
    super(`the check runner stayed busy with other runs for ${waitedSec}s (${ahead} ahead), so these checks never started; try again`);
    this.name = "CheckBusyError";
  }
}

/**
 * Where a run gets its code: a branch the runner fetches itself with git.
 * Shipping the files instead means reading every file into the project's
 * Durable Object, tarring it and copying it over RPC, tens of megabytes on
 * top of the merge itself; on Mergery's own project that ran the object out
 * of memory mid-merge and every page and review waiting on it failed (Dec 6).
 */
export interface CheckSource {
  url: string;
  /** A read token for the repository, sent as a Bearer header. */
  token: string;
  branch: string;
}

/** Fetch the source's branch into the current directory, with no history and no .git left behind: the same fresh copy a tar gave. */
export const FETCH_SOURCE = `git init -q . && git -c http.extraHeader="Authorization: Bearer $MERGERY_GIT_TOKEN" fetch -q --depth 1 --no-tags "$MERGERY_GIT_URL" "refs/heads/$MERGERY_GIT_BRANCH" && git -c advice.detachedHead=false checkout -q FETCH_HEAD && rm -rf .git`;
export const sourceEnv = (s: CheckSource) => ({ MERGERY_GIT_URL: s.url, MERGERY_GIT_TOKEN: s.token, MERGERY_GIT_BRANCH: s.branch });
const isSource = (x: unknown): x is CheckSource => !!x && !(x instanceof Map) && typeof (x as CheckSource).url === "string";

/**
 * The machine a project's checks run on. basic (1 GiB, 1/4 vCPU) is enough
 * for most test suites and costs about a third of standard (4 GiB, 1/2 vCPU).
 */
export type CheckSize = "basic" | "standard";
// workers-types doesn't list "basic" yet; ctx.container.start() takes it (developers.cloudflare.com/containers/platform/limits).
const INSTANCE = { basic: "basic", standard: "standard-1" } as unknown as Record<CheckSize, "standard-1">;
/** How long an idle container stays up for the next run. Each minute it idles is paid for. */
const WARM_MS = 2 * 60_000;

/** How much output to keep: the tail, where failures and summaries are. */
const OUTPUT_TAIL = 8000;
const tail = (s: string) => (s.length > OUTPUT_TAIL ? `…\n${s.slice(-OUTPUT_TAIL)}` : s);

/** True when a check run was killed for memory (exit 137) before producing any output beyond the `[Mergery]` header line(s). */
export function isOomKill(r: Pick<CheckResult, "ok" | "exitCode" | "output">): boolean {
  if (r.ok || r.exitCode !== 137) return false;
  const lines = r.output.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && (lines[i].trim() === "" || lines[i].startsWith("[Mergery]"))) i++;
  return i === lines.length;
}

/**
 * Run `command` over `code` (the files, or a branch the runner fetches) and
 * report. `secrets` become environment variables in the run; their values
 * are masked in the output it returns.
 *
 * `caller` says whose run this is (the merge queue, or one agent on one
 * task). A new run from the same caller is a replacement: the caller has
 * moved on, so its older run stops. Runs from different callers are separate
 * and run side by side on their own machines (up to CHECK_LANES, then they
 * wait their turn); none stops another. With no caller a run is separate.
 */
export async function runCheck(env: Env, project: string, code: Map<string, { bytes: Uint8Array; mode: string }> | CheckSource, command: string, timeoutSec: number, secrets: Record<string, string> = {}, collect?: string, size: CheckSize = "basic", caller?: string): Promise<CheckResult> {
  const source = isSource(code) ? code : null;
  const archive = source ? null : tar(code as Map<string, { bytes: Uint8Array; mode: string }>);
  const masked = source ? { ...secrets, MERGERY_GIT_TOKEN: source.token } : secrets;
  const started = Date.now();
  if (env.CHECKS) {
    const r = await env.CHECKS.getByName(project).run(archive ?? source!, command, timeoutSec * 1000, secrets, collect, size, caller, project).catch((e: any) => {
      // RPC errors lose their class: bring a busy runner back as one, so callers can tell it from a broken one.
      const m = /stayed busy with other runs for (\d+)s \((\d+) ahead\)/.exec(String(e?.message ?? e));
      throw m ? new CheckBusyError(Number(m[1]), Number(m[2])) : e;
    });
    return { ...r, output: tail(maskSecrets(r.output, masked)), ms: Date.now() - started, runner: "container", command };
  }
  if (env.ARTIFACTS_SHIM_URL) {
    const res = await fetch(`${env.ARTIFACTS_SHIM_URL}/checks/run`, {
      method: "POST",
      headers: { "x-command": encodeURIComponent(command), "x-timeout": String(timeoutSec), ...(collect ? { "x-collect": encodeURIComponent(collect) } : {}), ...(Object.keys(secrets).length ? { "x-env": btoa(unescape(encodeURIComponent(JSON.stringify(secrets)))) } : {}), ...(source ? { "x-source": btoa(JSON.stringify(sourceEnv(source))) } : {}) },
      body: archive ?? "",
    });
    if (!res.ok) throw new Error(`local check runner: ${res.status} ${await res.text()}`);
    const r = (await res.json()) as { exitCode: number; output: string; archive?: string; fetchFailed?: boolean };
    return { ok: r.exitCode === 0, exitCode: r.exitCode, output: tail(maskSecrets(r.output, masked)), ms: Date.now() - started, runner: "local", command, ...(r.fetchFailed ? { fetchFailed: true } : {}), ...(r.archive ? { archive: Uint8Array.from(atob(r.archive), (c) => c.charCodeAt(0)) } : {}) };
  }
  throw new Error("no check runner: deploy with the CHECKS container binding, or run the Artifacts shim locally");
}

/** A run in the CheckRunner's line, or one running. */
interface Slot {
  caller: string;
  /** The machine it runs on, once it has one: 0 is the project's first container. */
  lane?: number;
  /** A newer run from the same caller took its place. */
  replaced?: boolean;
  /** Wakes a waiting run: its turn came, or it was replaced. */
  wake?: () => void;
  /** Stops a running run's command, once it has one. */
  stop?: () => void;
}

/**
 * How many check containers one project may run at once. Each costs only
 * while it runs plus WARM_MS, so this caps the warm minutes of a busy swarm,
 * not the minutes of checking.
 */
export const CHECK_LANES = 4;

/**
 * Who runs, on which machine, and whom a new run replaces. Kept apart from
 * the containers so the rules can be tested without one.
 *
 * Separate runs (different callers) run side by side, each on its own
 * machine, up to `lanes`; past that they wait in line. A new run from the
 * caller of a run in progress (or of one waiting) replaces it: the waiting
 * one leaves the line, the running one is stopped. Before Dec 29 every new
 * run destroyed the project's one container if another was going, on the
 * theory that it was an orphan of a cut-off merge pass; two agents checking
 * at once then killed each other's runs over and over (exit 137).
 */
export class RunLine {
  running: Slot[] = [];
  waiting: Slot[] = [];
  constructor(readonly lanes = CHECK_LANES) {}

  private freeLane() {
    for (let i = 0; i < this.lanes; i++) if (!this.running.some((r) => r.lane === i)) return i;
    return -1;
  }

  /** Line up a run. Resolves with "go" (slot.lane says where) when it may start, "replaced" if a newer run from its caller came first, or "busy" if `waitMs` passed. */
  async enter(slot: Slot, waitMs: number): Promise<"go" | "replaced" | "busy"> {
    for (const w of this.waiting) if (w.caller === slot.caller) { w.replaced = true; w.wake?.(); }
    this.waiting = this.waiting.filter((w) => w.caller !== slot.caller);
    for (const r of this.running) if (r.caller === slot.caller && !r.replaced) { r.replaced = true; r.stop?.(); }
    // Behind anyone already waiting, so a busy project stays first come, first served.
    const lane = this.waiting.length ? -1 : this.freeLane();
    if (lane >= 0) { slot.lane = lane; this.running.push(slot); return "go"; }
    this.waiting.push(slot);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((r) => { slot.wake = () => r(); timer = setTimeout(() => r(), Math.max(0, waitMs)); });
    if (timer !== undefined) clearTimeout(timer);
    if (slot.replaced) return "replaced";
    // Go by where the slot is, not by which promise won: leave() may promote it just after its timer
    // fired, and a promoted slot told "busy" would hold its lane forever (nobody calls leave() for it).
    if (this.running.includes(slot)) return "go";
    this.waiting = this.waiting.filter((w) => w !== slot);
    return "busy";
  }

  /** The run is over: hand its machine to the next in line. */
  leave(slot: Slot) {
    const at = this.running.indexOf(slot);
    if (at < 0) return;
    this.running.splice(at, 1);
    const next = this.waiting.shift();
    if (!next) return;
    next.lane = slot.lane;
    this.running.push(next);
    next.wake?.();
  }
}

type RunOut = { ok: boolean; exitCode: number; output: string; archive?: Uint8Array; fetchFailed?: boolean; replaced?: boolean };

/**
 * The project's check machines. The object named after the project keeps the
 * line (RunLine) and runs lane 0 on its own container; lanes 1.. are objects
 * named `<project>#<lane>`, each with its own container, one run at a time.
 * Each run gets a fresh directory.
 */
export class CheckRunner extends DurableObject<Env> {
  private line = new RunLine();
  /** A destroy in progress: the next start waits for it. */
  private destroying: Promise<void> | null = null;
  /** On a lane object: the run it is doing for the project's object, so that object can stop it. */
  private laneRuns = new Map<string, Slot>();

  private destroy(c: Container) {
    this.destroying ??= (async () => {
      await c.destroy().catch(() => {});
      for (let i = 0; i < 20 && c.running; i++) await new Promise((r) => setTimeout(r, 500));
    })().finally(() => { this.destroying = null; });
    return this.destroying;
  }

  private container() {
    const c = this.ctx.container;
    if (!c) throw new Error("the CHECKS Durable Object has no container configured");
    return c;
  }

  async run(code: Uint8Array | CheckSource, command: string, timeoutMs: number, secrets: Record<string, string> = {}, collect?: string, size: CheckSize = "basic", caller?: string, project?: string): Promise<RunOut> {
    const slot: Slot = { caller: caller ?? crypto.randomUUID() };
    const started = Date.now();
    // Without the project's name (an older caller) there are no other lanes to send runs to.
    const line = project ? this.line : (this.soloLine ??= new RunLine(1));
    const turn = await line.enter(slot, timeoutMs);
    if (turn === "replaced") return replacedResult();
    if (turn === "busy") throw new CheckBusyError(Math.round((Date.now() - started) / 1000), line.waiting.length + line.running.length);
    try {
      // Time spent waiting in line counts against the run's limit, so a caller with a deadline (a merge pass) keeps it.
      const left = Math.max(1000, timeoutMs - (Date.now() - started));
      if (!slot.lane) return await this.runHere(code, command, left, secrets, collect, size, slot);
      const lane = this.env.CHECKS!.getByName(`${project}#${slot.lane}`);
      const id = crypto.randomUUID();
      slot.stop = () => { lane.stopLane(id).catch(() => {}); };
      if (slot.replaced) return replacedResult();
      return await lane.runLane(id, code, command, left, secrets, collect, size);
    } finally {
      line.leave(slot);
    }
  }
  private soloLine: RunLine | null = null;

  /** On a lane object: one run for the project's object, which keeps the line. */
  async runLane(id: string, code: Uint8Array | CheckSource, command: string, timeoutMs: number, secrets: Record<string, string>, collect: string | undefined, size: CheckSize): Promise<RunOut> {
    const slot: Slot = { caller: id };
    this.laneRuns.set(id, slot);
    try {
      return await this.runHere(code, command, timeoutMs, secrets, collect, size, slot);
    } finally {
      this.laneRuns.delete(id);
    }
  }

  /** On a lane object: a newer run from the same caller replaced this one. */
  async stopLane(id: string) {
    const slot = this.laneRuns.get(id);
    if (!slot || slot.replaced) return;
    slot.replaced = true;
    slot.stop?.();
  }

  private async runHere(code: Uint8Array | CheckSource, command: string, timeoutMs: number, secrets: Record<string, string>, collect: string | undefined, size: CheckSize, slot: Slot): Promise<RunOut> {
    const c = this.container();
    if (this.destroying) await this.destroying;
    // The project changed its machine size: the running container is the old size, so start over.
    // Each container does one run at a time, so this stops no one.
    if (c.running && (await this.ctx.storage.get<CheckSize>("size")) !== size) await this.destroy(c);
    if (slot.replaced) return replacedResult();
    if (!c.running) {
      // Installing dependencies needs the network; the code runs isolated in this container.
      c.start({ image: c.images.checks, enableInternet: true, instance: INSTANCE[size] });
      await this.ctx.storage.put("size", size);
      await c.setInactivityTimeout(WARM_MS);
    }
    return await this.runIn(c, `/work/${crypto.randomUUID()}`, code, command, timeoutMs, secrets, collect, slot);
  }

  private async runIn(c: Container, dir: string, code: Uint8Array | CheckSource, command: string, timeoutMs: number, secrets: Record<string, string>, collect: string | undefined, slot: Slot): Promise<{ ok: boolean; exitCode: number; output: string; archive?: Uint8Array; fetchFailed?: boolean; replaced?: boolean }> {
    const source = code instanceof Uint8Array ? null : code;
    // The container takes a moment to accept commands after it starts.
    let unpacked: ExecOutput | null = null;
    for (let i = 0; i < 30 && !unpacked; i++) {
      try {
        const p = source
          ? await c.exec(["sh", "-c", `mkdir -p ${dir} && cd ${dir} && ${FETCH_SOURCE}`], { stderr: "combined", env: { ...sourceEnv(source), HOME: "/root", GIT_TERMINAL_PROMPT: "0" } })
          : await c.exec(["sh", "-c", `mkdir -p ${dir} && tar -x -C ${dir}`], { stdin: new Blob([code as Uint8Array]).stream(), stderr: "combined" });
        unpacked = await p.output();
      } catch (e) {
        if (i === 29) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    // Replaced while the code was coming in: don't start the command.
    if (slot.replaced) return replacedResult();
    if (unpacked!.exitCode !== 0) return { ok: false, exitCode: unpacked!.exitCode, output: `${source ? "fetching" : "unpacking"} the code failed:\n${new TextDecoder().decode(unpacked!.stdout)}`, ...(source ? { fetchFailed: true } : {}) };
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = { ok: false, exitCode: 124, output: `timed out after ${Math.round(timeoutMs / 1000)}s` };
    try {
      const p = await c.exec(["sh", "-c", command], { cwd: dir, stderr: "combined", signal: abort.signal, env: { ...secrets, CI: "1", HOME: "/root" } });
      // The exec's signal alone doesn't end a run: output() kept waiting well past the timeout
      // (hosted-trust, Dec 5). Race it against a timer, and on timeout stop the process and the
      // container, so nothing keeps running with the next run.
      // A newer run from the same caller stops this one: the same kill as a timeout, reported as a replacement.
      const stopped = new Promise<"replaced">((r) => { slot.stop = () => r("replaced"); });
      if (slot.replaced) slot.stop!();
      const out = await Promise.race([p.output(), stopped, new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); })]);
      if (out === "replaced") {
        abort.abort();
        try { p.kill(9); } catch { /* already gone */ }
        await this.destroy(c);
        return replacedResult();
      }
      if (!out) {
        abort.abort();
        try { p.kill(9); } catch { /* already gone */ }
        await this.destroy(c);
        return timedOut;
      }
      const result = { ok: out.exitCode === 0, exitCode: out.exitCode, output: new TextDecoder().decode(out.stdout) };
      if (!collect || !result.ok) return result;
      // A preview's build output, as a tar: the folder must stay inside the run's directory.
      const sub = collect.replace(/^\/+/, "").replace(/\.\.(\/|$)/g, "");
      const t = await (await c.exec(["tar", "-c", "-C", `${dir}/${sub}`, "."], { stderr: "pipe" })).output();
      if (t.exitCode !== 0) return { ...result, ok: false, output: `${result.output}\nno ${sub}/ folder after the build: ${new TextDecoder().decode(t.stderr ?? new Uint8Array())}` };
      return { ...result, archive: new Uint8Array(t.stdout) };
    } catch (e: any) {
      if (slot.replaced) return replacedResult();
      if (abort.signal.aborted) return timedOut;
      throw e;
    } finally {
      slot.stop = undefined;
      if (timer !== undefined) clearTimeout(timer);
      if (c.running) this.ctx.waitUntil(c.exec(["rm", "-rf", dir]).then((p) => p.exitCode).catch(() => {}));
    }
  }
}

// ── a minimal ustar writer: enough to ship a repository's files ─────────────

/** Read a tar's regular files (ustar and GNU long names), as a build's output comes back. */
export function untar(bytes: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  const str = (b: Uint8Array) => { const z = b.indexOf(0); return dec.decode(z < 0 ? b : b.subarray(0, z)); };
  let at = 0, longName: string | null = null;
  while (at + 512 <= bytes.length) {
    const h = bytes.subarray(at, at + 512);
    if (h.every((x) => x === 0)) break;
    const size = parseInt(str(h.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 0x30);
    const prefix = str(h.subarray(345, 500));
    let name = longName ?? (prefix ? `${prefix}/${str(h.subarray(0, 100))}` : str(h.subarray(0, 100)));
    longName = null;
    const data = bytes.subarray(at + 512, at + 512 + size);
    if (type === "L") longName = str(data);
    else if (type === "0" || type === "\0") {
      name = name.replace(/^\.\//, "");
      if (name && !name.split("/").includes("..")) out.set(name, data.slice());
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

const enc = new TextEncoder();

export function tar(files: Map<string, { bytes: Uint8Array; mode: string }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  let size = 0;
  for (const [path, { bytes, mode }] of files) {
    if (mode === "160000") continue; // submodules have no content here
    const symlink = mode === "120000";
    const header = new Uint8Array(512);
    const name = enc.encode(path);
    let prefix: Uint8Array = new Uint8Array(0), short: Uint8Array = name;
    if (name.length > 100) {
      // ustar splits long paths at a slash: up to 155 bytes of prefix, 100 of name.
      const cut = path.lastIndexOf("/", 155);
      if (cut < 0 || enc.encode(path.slice(cut + 1)).length > 100) continue;
      prefix = enc.encode(path.slice(0, cut));
      short = enc.encode(path.slice(cut + 1));
    }
    header.set(short, 0);
    field(header, 100, 8, symlink ? "777" : mode === "100755" ? "755" : "644");
    field(header, 108, 8, "0");
    field(header, 116, 8, "0");
    field(header, 124, 12, (symlink ? 0 : bytes.length).toString(8));
    field(header, 136, 12, "0");
    header.fill(0x20, 148, 156);
    header[156] = symlink ? 0x32 : 0x30;
    if (symlink) header.set(bytes.subarray(0, 100), 157);
    header.set(enc.encode("ustar\u000000"), 257);
    header.set(prefix, 345);
    let sum = 0;
    for (const b of header) sum += b;
    field(header, 148, 7, sum.toString(8));
    blocks.push(header);
    size += 512;
    if (!symlink && bytes.length) {
      const padded = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
      padded.set(bytes);
      blocks.push(padded);
      size += padded.length;
    }
  }
  const out = new Uint8Array(size + 1024);
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

function field(header: Uint8Array, at: number, len: number, octal: string) {
  header.set(enc.encode(octal.padStart(len - 1, "0")), at);
}
