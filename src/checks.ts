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
 */
export async function runCheck(env: Env, project: string, code: Map<string, { bytes: Uint8Array; mode: string }> | CheckSource, command: string, timeoutSec: number, secrets: Record<string, string> = {}, collect?: string, size: CheckSize = "basic"): Promise<CheckResult> {
  const source = isSource(code) ? code : null;
  const archive = source ? null : tar(code as Map<string, { bytes: Uint8Array; mode: string }>);
  const masked = source ? { ...secrets, MERGERY_GIT_TOKEN: source.token } : secrets;
  const started = Date.now();
  if (env.CHECKS) {
    const r = await env.CHECKS.getByName(project).run(archive ?? source!, command, timeoutSec * 1000, secrets, collect, size);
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

/** One container per project. Runs are serialized by the coordinator's merge queue; each gets a fresh directory. */
export class CheckRunner extends DurableObject<Env> {
  /** The run in progress, if any. Runs are one at a time, so another one still here was orphaned. */
  private current: string | null = null;

  async run(code: Uint8Array | CheckSource, command: string, timeoutMs: number, secrets: Record<string, string> = {}, collect?: string, size: CheckSize = "basic"): Promise<{ ok: boolean; exitCode: number; output: string; archive?: Uint8Array; fetchFailed?: boolean }> {
    const c = this.ctx.container;
    if (!c) throw new Error("the CHECKS Durable Object has no container configured");
    // The project changed its machine size: the running container is the old size, so start over.
    // A run still going belongs to a caller that was cut off (a merge pass that hit the alarm's
    // 15-minute limit). Left alone it shares the machine with this run, both crawl, and neither
    // finishes: start over on a clean container.
    if (c.running && (this.current || (await this.ctx.storage.get<CheckSize>("size")) !== size)) {
      await c.destroy().catch(() => {});
      for (let i = 0; i < 20 && c.running; i++) await new Promise((r) => setTimeout(r, 500));
    }
    if (!c.running) {
      // Installing dependencies needs the network; the code runs isolated in this container.
      c.start({ image: c.images.checks, enableInternet: true, instance: INSTANCE[size] });
      await this.ctx.storage.put("size", size);
      await c.setInactivityTimeout(WARM_MS);
    }
    const id = crypto.randomUUID();
    this.current = id;
    try {
      return await this.runIn(c, `/work/${id}`, code, command, timeoutMs, secrets, collect);
    } finally {
      if (this.current === id) this.current = null;
    }
  }

  private async runIn(c: Container, dir: string, code: Uint8Array | CheckSource, command: string, timeoutMs: number, secrets: Record<string, string>, collect?: string): Promise<{ ok: boolean; exitCode: number; output: string; archive?: Uint8Array; fetchFailed?: boolean }> {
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
    if (unpacked!.exitCode !== 0) return { ok: false, exitCode: unpacked!.exitCode, output: `${source ? "fetching" : "unpacking"} the code failed:\n${new TextDecoder().decode(unpacked!.stdout)}`, ...(source ? { fetchFailed: true } : {}) };
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = { ok: false, exitCode: 124, output: `timed out after ${Math.round(timeoutMs / 1000)}s` };
    try {
      const p = await c.exec(["sh", "-c", command], { cwd: dir, stderr: "combined", signal: abort.signal, env: { ...secrets, CI: "1", HOME: "/root" } });
      // The exec's signal alone doesn't end a run: output() kept waiting well past the timeout
      // (hosted-trust, Dec 5). Race it against a timer, and on timeout stop the process and the
      // container, so nothing keeps running with the next run.
      const out = await Promise.race([p.output(), new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); })]);
      if (!out) {
        abort.abort();
        try { p.kill(9); } catch { /* already gone */ }
        await c.destroy().catch(() => {});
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
      if (abort.signal.aborted) return timedOut;
      throw e;
    } finally {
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
