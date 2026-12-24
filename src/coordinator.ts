// ProjectCoordinator: one Durable Object per project. It is the single place
// where agents meet: it hands out isolated workspaces (Artifacts forks),
// tracks what every agent intends to touch, runs review, and serializes merges
// into main through a queue. Main is only ever written by this object.

import { newBreaker, nextAlarm } from "./alarmbreaker";
import { DurableObject } from "cloudflare:workers";
import { DivergedError, HISTORY, MERGE_HISTORY, WS_DEPTH, Workspace, diffFlat, pushTags, remoteTags, tagOid, unifiedDiff, type FileConflict, type FileChange, type Remote, type TagObject, type TagUpdate } from "./gitops";
import { mirrorBranch, mirrorName, mirrorUrl, plausibleToken, pushError, type MirrorConfig, type MirrorRun } from "./mirror";
import { anyOverlap, matches, normalizePattern, overlaps as patternsOverlap } from "./paths";
import { MERGE_ATTEMPTS, MERGE_LOCK_MS, MERGE_PASS_MS, MERGE_SLOW_RETRY_MS, isMergeLockActive, mergeRetryDelay } from "./mergelock";
import { makeStore, tokenSecret, type RepoStore } from "./store";
import { loginCommands } from "./gitlogin";
import { aliasUrl } from "./gitalias";
import { contextBucket, artifactsNamespace, isJurisdiction, PLACEMENTS, type Jurisdiction, type Placement } from "./residency";
import { subscribePushes, unsubscribe, type Push } from "./events";
import type { Env } from "./env";
import { rankReviewers, checkIntent, DEFAULT_DELEGATE, decideApproval, decideDispute, decideFlagged, decideQuestion, normalizeOptions, type DelegateConfig, type Judge, type ProjectContext } from "./delegate";
import { PRESENT_MS, sameQuestion, similarity, type Decision } from "./memory";
import { GONE_MS, RELEASE_MS, byName, canTakeOver, nextRelease, releaseNow, type Holding } from "./presence";
import { folderOf, symbolsTouched, type Candidate } from "./familiarity";
import { zip } from "./zip";
import { FilesShapeError, normalizeFiles } from "./files";
import { isOomKill, runCheck, untar, type CheckResult, type CheckSize, type CheckSource } from "./checks";
import { EMPTY_RECORD, tally, trust, type TrackRecord } from "./reputation";
import { skill } from "./skill";
import { buildBrief, checkHint, countTests, fileStats, isHousekeeping, isTest, suggestCheck, withInstall } from "./brief";
import { USER_HEADER, githubTokenRequest, sameSecret, type User } from "./auth";
import { KEY_KINDS, isKeyKind, seal, sealer, unseal, type KeyKind } from "./secrets";
import { githubRepo, issueTask, openIssues, sourceUrl, type ImportSource, type Issue } from "./importer";
import { AttachmentError, bytesOf, checkSize, cleanName, kindOf, serveHeaders, sha256 as digestOf, typeOf } from "./attachments";
import { MAX_TRACE_BYTES, STEP_FORMAT, TRACE_SOURCES, checkPattern, dropThoughts, gunzip, gzip, parseTrace, redact, detectSource, intentOf, statedIntent, intentToOtlp, otlpLogLines, mentionsOf, otelSetup, sha256Hex, toOtlp, traceKeys, traceLimits, type Step, type TraceSource } from "./traces";
import { DEFAULT_REVIEW_AGENT, reviewChange, type ReviewAgentConfig, type ReviewModel } from "./reviewer";
import { needsYouEmail } from "./email";
import { searchWords } from "./search";
import { DIGEST_GAP, EMAIL_KINDS, needsPerson, parseEmailKinds, wantsEmail } from "./notify";
import { MAX_FILE_BYTES, SKIP, buildMap, findSymbol, mapView, searchMap, type CodeMap } from "./codemap";
import { ask, factoryReport, reportSources, scoreWithModel, stepSources, SUMMARY_QUESTION, type Report, type ReportChange, type ReportTrace, type Source } from "./analysis";
import { ORG_TABLES, OrgError, orgRegistry, type OrgRole } from "./orgs";
import { PERSONAL_TABLES, PersonalError, personalRegistry } from "./personal";
import { METER_CAP, PLANS, STANDARD_CHECK_WEIGHT, metered, monthOf, projectLimits, type Meter, type PlanRow, type ProjectPlan } from "./billing";
import { SCOPES, isScope, itemKey, itemScope, itemText, scopeFor, shortKey, signBody, standinSkill, validWebhook, type Scope } from "./standin";
import { hookBody, isDiscordHook, isGitHubDispatch, isSlackHook, runnerPrompt, validHookEvents } from "./runners";
import { contextOf, summaryOf, summaryHint } from "./changecontext";
import { TrustLink, checkSpace, currentFirst, markFor, parseSpaceUrl, sourcesFor, titleFor, type TrustEntryStatus, type TrustMark } from "./trust";
import { TaskListError, keepIds, parseIds, readIds } from "./tasklists";
import { DIFFICULTIES, type Difficulty, difficultyFilter, difficultyMatches, parseDifficulty } from "./difficulty";
import { DIRECTIVE_OVERDUE_MS, STUCK_MERGING_MS, type TeamRole, actingLead, parseJoinRole, parseTeamName, reserveMinutesLeft, reservedFor, teamApproval, teamFilter, teamHealth, teamVoteWeights } from "./teams";
import { type TeamBudget, type TeamBudgetUsage, evaluateTeamBudget, parseTeamBudget, validateHandoffEntry } from "./teambudgets";
import { DELIVERABLE_LIMITS, DeliverableValidationError, SANDBOX_CSP, parseTaskKind, utf8Bytes, validateDeliverableInput } from "./deliverables";
import { buildTeamBundleSummary, filterStackUndeclared, orderStackedChanges, validateBaseChange } from "./stacking";
import { type StaffingPlan, computeStaffingDelta, normalizeTags, parseStaffingPlan } from "./staffing";
import { RULE_PATTERNS, buildSkillIndex, findEntry, guidesFor, isRuleFile, lintReads, lintRuleFiles, lintView, pathsIn, projectSkillPath, skillsFor, starterProjectSkill, summary as skillSummary, type LintFinding, type RuleEntry, type SkillIndex } from "./reposkills";
import { MAX_TAG_NOTES, draftNotes, validTagName } from "./releases";
import { READ_CACHE_TABLE, ReadCache, readKey } from "./readcache";
import { OverviewCoalescer } from "./overview";

const TOKEN_TTL = 6 * 3600;
/** Sent with an agent key to act as one of several agents sharing it, e.g. the sub-agents of one session. */
export const AGENT_HEADER = "x-loom-agent";
/** Set by the Worker (never by a client) beside x-loom-user: a person's MCP client acting as their agent, by this name. */
export const PERSON_AGENT_HEADER = "x-loom-person-agent";
/** How many named agents one key may carry. */
const MAX_UNDER_KEY = 200;
/** attach_trace's upload links: an hour, a few dozen uploads. */
const TRACE_LINK_MS = 3600_000;
const TRACE_LINK_USES = 50;
/** Where agents find their own session log, said wherever Mergery asks for one. */
const TRACE_LOG_PLACES = "Claude Code: the newest .jsonl in ~/.claude/projects/<your working directory with / as ->/ (ls -t ~/.claude/projects/*/*.jsonl | head -1). Codex: the newest file under ~/.codex/sessions/. OpenCode: opencode export <session id> > session.json.";
const DELEGATE_ID = "delegate";
/** Mergery's own review agent, which reviews a change nobody else is around to (src/reviewer.ts). */
const REVIEW_AGENT_ID = "loom-reviewer";
/** {path: why} from either {path: why} or [{path, why}]; reasons cut to 300 characters. */
function explanationsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (p: unknown, why: unknown) => { if (typeof p === "string" && p.trim() && typeof why === "string" && why.trim()) out[p.trim()] = why.trim().slice(0, 300); };
  if (Array.isArray(v)) for (const x of v) add(x?.path, x?.why ?? x?.reason);
  else if (v && typeof v === "object") for (const [p, why] of Object.entries(v)) add(p, why);
  if (Object.keys(out).length > 200) throw new HttpError(400, "explain at most 200 files");
  return out;
}

/** The longest an agent can say it is busy for in one heartbeat. */
const BUSY_MAX_MIN = 120;
/**
 * When an agent was last known to be alive: its last call, or now while it is
 * inside a busy window it declared (a long build makes no calls). Once the
 * window ends, the quiet clock starts from its end.
 */
const aliveAt = (lastSeen: unknown, busyUntil: unknown, now = Date.now()) => Math.max((lastSeen as number) ?? 0, Math.min((busyUntil as number) ?? 0, now));
/** How long an unacknowledged directive keeps nagging the agents it went to. */
const DIRECTIVE_TTL = 7 * 24 * 3600_000;
/** The project's check minutes for the day are used up; the merge queue waits until `until`. */
class CheckBudgetError extends Error {
  constructor(readonly minutes: number, readonly until: number, message?: string) {
    super(message ?? `This project used its ${minutes} minutes of checks for today. The merge queue waits until ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC, or its owner's plan can be raised.`);
  }
}
/** A month as people say it: "December". */
const monthName = (t: number) => new Date(t).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
/** Which plan to suggest when a pool runs out. */
const upgradeHint = (plan: string) => plan === "free" ? `${PLANS.pro.name} (${PLANS.pro.price}) gives ${PLANS.pro.checkMinutesMonth.toLocaleString("en-US")} check minutes, ${PLANS.pro.reviewsMonth.toLocaleString("en-US")} reviews and ${PLANS.pro.changesMonth.toLocaleString("en-US")} landed changes a month`
  : plan === "pro" ? `${PLANS.swarm.name} (${PLANS.swarm.price}) gives ${PLANS.swarm.checkMinutesMonth.toLocaleString("en-US")} check minutes, ${PLANS.swarm.reviewsMonth.toLocaleString("en-US")} reviews and ${PLANS.swarm.changesMonth.toLocaleString("en-US")} landed changes a month`
  : "write to the site's owners for more";
/** What each monthly pool counts, in words. */
const METER_WORDS: Record<Meter, (n: number) => string> = {
  checks: (n) => `${n.toLocaleString("en-US")} check minute${n === 1 ? "" : "s"}`,
  reviews: (n) => `${n.toLocaleString("en-US")} review${n === 1 ? "" : "s"} by Mergery's review agent`,
  changes: (n) => `${n.toLocaleString("en-US")} landed change${n === 1 ? "" : "s"}`,
};
/** At most one "needs you" email per person this often. */
const EMAIL_GAP = 10 * 60_000;
/** An unacknowledged directive older than this shows under Stuck. */
const DIRECTIVE_ACK_MS = 5 * 60_000;
/** Shortest approach a contest attempt may explain itself with. */
const MIN_APPROACH = 60;
/** Longest: it's read side by side with the other attempts', by a person, at a glance. */
/** An eval's score from a command's output: a last `score: 0.8` (or 80%) line wins; otherwise passing is 1, failing 0. */
export function scoreOf(output: string, ok: boolean): number {
  const m = [...output.matchAll(/\bscore\s*[:=]\s*([0-9]*\.?[0-9]+)\s*(%)?/gi)].pop();
  if (!m) return ok ? 1 : 0;
  let v = Number(m[1]);
  if (m[2] || v > 1) v = v / 100;
  return Math.max(0, Math.min(1, Math.round(v * 1000) / 1000));
}

const WEB_TYPES: Record<string, string> = { js: "text/javascript", mjs: "text/javascript", css: "text/css", html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", map: "application/json", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", txt: "text/plain; charset=utf-8", webmanifest: "application/manifest+json" };
const previewType = (path: string) => WEB_TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? typeOf(path);
/** A preview is at most this big. */
const MAX_PREVIEW_FILES = 2000;
const MAX_PREVIEW_BYTES = 50 * 1024 * 1024;
/** A bisect runs the checks at most this many times, and is taken for dead after this long. */
const MAX_BISECT_RUNS = 16;
/** Questions a project's people may ask Mergery a day: each is one model call. */
const ASKS_PER_DAY = 100;
const WEEK_MS = 7 * 86_400_000;
const BISECT_STALE_MS = 60 * 60_000;
/** Changes by different agents failing the checks in a row before Mergery checks main itself. */
const AUTO_BISECT_AFTER = 3;
const MAX_APPROACH = 280;
/** Sent on every response to an agent that has directives it hasn't acknowledged (URI-encoded JSON). */
export const DIRECTIVES_HEADER = "x-loom-directives";
const MERGE_IDENTITY = { name: "Mergery merge queue", email: "merge-queue@mergery.dev" };
/** Project-wide events every agent hears about, whatever it is working on. */
const STEERING = new Set(["directive", "main.frozen", "main.unfrozen", "paths.protected", "delegate.configured"]);
/**
 * The audit log: what people, the deputy and stand-ins did to steer or govern the project
 * (settings, people, keys, freezes, protected paths, visibility). Everything stays in events;
 * this is the slice Settings shows its members.
 */
export const AUDIT_TYPES = ["project.created", "project.visibility", "settings.changed", "paths.protected", "paths.no_review", "main.frozen", "main.unfrozen",
  "member.added", "member.removed", "agent.human_set", "agent.key_rotated", "agent.limits", "agent.paused", "agent.resumed", "limits.defaults",
  "join_code.created", "join_code.revoked", "hook.created", "hook.deleted", "mirror.set", "mirror.removed", "settings.key_saved", "settings.key_removed",
  "settings.check_secret_saved", "settings.check_secret_removed", "settings.eval_saved", "settings.eval_removed", "trace_key.created", "trace_key.revoked",
  "standin.created", "standin.updated", "standin.revoked", "standin.acted", "delegate.configured", "delegate.decided", "delegate.escalated",
  "project.renamed", "project.archived", "project.unarchived", "project.transferred",
  "directive", "task.assigned", "task.deleted", "dispute.ruled", "issues.imported"];
/** Events that count for the audit log only when a person or the deputy did them: approving and answering for people. */
export const AUDIT_BY_PEOPLE = ["review.submitted", "question.answered", "deliverable.approved", "deliverable.revision_requested"];
/** Settings whose old and new values go in the audit log; the rest only say they changed (they can hold long text or keys). */
const AUDIT_VALUES = new Set(["requiredApprovals", "approvalMode", "autoBisect", "resolveThreads", "checks"]);
/** Events a person might care about, shown on the overview instead of the full stream. */
const NOTABLE = ["checks.budget", "plan.usage", "change.conflict", "change.off_intent", "dispute.opened", "dispute.ruled", "delegate.escalated", "delegate.decided", "directive", "main.frozen", "main.unfrozen",
  "agent.paused", "agent.resumed", "decision.recorded", "question.asked", "question.answered", "consult.requested", "merge.retry", "merge.failed", "merge.stalled", "merge.reconciled", "change.withdrawn", "checks.misconfigured", "review.requeued", "paths.no_review", "task.reassigned", "task.released", "task.assigned", "task.deleted", "task.prioritized",
  "paths.protected", "proposal.made", "proposal.accepted", "proposal.rejected", "collision.forecast", "memory.recalled", "contract.published", "standin.acted", "review.agent_failed"];
/** Events that can put something in front of a person; stand-in webhooks are checked after them. */
const NEEDS_PERSON = new Set(["question.asked", "dispute.opened", "dispute.ready", "delegate.escalated", "approval.needs_human", "review.requested", "change.submitted", "change.updated", "change.conflict", "merge.retry", "merge.failed", "merge.stalled", "checks.misconfigured", "proposal.made", "task.assigned"]);
/** Most queued changes merged together in one pass of the queue. */
const CHATTER = new Set(["collision.forecast", "memory.recalled", "consult.requested", "task.assigned"]);
const CHATTER_LIMIT = 20;
/**
 * Task priority: which open task to take first. It orders the board and the
 * work list, and nothing else: it never puts a task in front of a person.
 * Agents may file or raise a task to high; only people set urgent.
 */
export const PRIORITIES = ["urgent", "high", "normal"] as const;
export type Priority = (typeof PRIORITIES)[number];
/** SQL rank for ORDER BY: urgent first, then high, then normal. */
const PRIORITY_RANK = (col = "priority") => `CASE ${col} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END`;
const since = (ms: number) => (ms < 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : ms < 86400_000 ? `${Math.round(ms / 3600_000)}h` : `${Math.round(ms / 86400_000)}d`);
const ACCEPT_MS = 5 * 60_000; // to accept or decline a review request
const REVIEW_MS = 30 * 60_000; // to deliver an accepted review
const MERGE_BATCH = 4;
/** How long one push to the mirror may take before it counts as stuck and is tried again. */
const MIRROR_PUSH_MS = 120_000;
/** How long a passing check run stands for the same files: long enough for retries and queue order, short enough that a dependency that moved underneath gets tested again. */
const CHECK_PASS_TTL_MS = 24 * 3_600_000;
/** Past this many bytes of objects, the next main checkout starts fresh instead of from the last one. */
const SEED_BYTES = 64 * 1024 * 1024;
/** How far back main's history reconcileMerging looks for a cut-off change's head: past the last few landings, not all of history. */
const RECONCILE_HISTORY = 50;
/** A merge still "merging" this long after it started was cut off (the object restarted mid-merge): check main and finish it. */
const MERGE_STALL_MS = 5 * 60_000;
/** How long a workspace outlives the change that landed (or closed) it, before its Artifacts repo is deleted. */
const WORKSPACE_GRACE_MS = 10 * 60_000;

export type Role = "builder" | "reviewer" | "human";

/** Both sides of every file a change touches, at one of its heads. */
interface Snapshot {
  before: Record<string, string | null>;
  after: Record<string, string | null>;
}

export interface Agent {
  id: string;
  name: string;
  role: Role;
  paused?: string | null;
  /** People only: "github:<login>", and whether they own the project. */
  identity?: string | null;
  owner?: boolean;
  /** Set when a person's own agent is acting for them with a stand-in key. */
  standin?: { id: string; name: string; scopes: Scope[] };
  /** Set when this agent works under another agent's key, by its own name. */
  under?: { id: string; name: string };
  /** Agents only: the person this agent works for (see humanOf), or null when nobody has said. */
  human?: { id: string; login: string } | null;
  /** Set when the request came with a trace key: it can only upload session traces. */
  traceKey?: string;
}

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

/**
 * What one agent (or every agent under one key) may do. A missing field is no
 * limit there, and falls back to the next layer; 0 is no limit, and stops
 * there (an owner's way to exempt one agent from the project's default).
 */
export interface AgentLimits {
  /** Path patterns it may write, declare intents on and change; empty or missing is everywhere. */
  paths?: string[];
  /** Changes it may open in 24 hours. */
  changesPerDay?: number;
  /** Check minutes it may use a day (UTC), on demand and in the merge queue. */
  checkMinutesPerDay?: number;
}

export function parseLimits(x: any): AgentLimits {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new HttpError(400, "limits is an object: {paths?, changesPerDay?, checkMinutesPerDay?}; null clears it");
  const out: AgentLimits = {};
  if (x.paths !== undefined && x.paths !== null) {
    if (!Array.isArray(x.paths) || x.paths.some((p: unknown) => typeof p !== "string")) throw new HttpError(400, "limits.paths is a list of path patterns");
    const paths = x.paths.map((p: string) => normalizePattern(p)).filter(Boolean);
    if (paths.length > 50) throw new HttpError(400, "limits.paths takes at most 50 patterns");
    if (paths.length) out.paths = paths;
  }
  for (const k of ["changesPerDay", "checkMinutesPerDay"] as const) {
    if (x[k] === undefined || x[k] === null) continue;
    const n = Number(x[k]);
    if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new HttpError(400, `limits.${k} is a number from 0 to 100000`);
    out[k] = k === "changesPerDay" ? Math.floor(n) : n;
  }
  const unknown = Object.keys(x).filter((k) => !["paths", "changesPerDay", "checkMinutesPerDay"].includes(k));
  if (unknown.length) throw new HttpError(400, `unknown limit ${unknown.join(", ")}; use paths, changesPerDay, checkMinutesPerDay`);
  return out;
}

export interface LoomEvent {
  seq: number;
  ts: number;
  type: string;
  actor: string | null;
  task_id: number | null;
  change_id: number | null;
  to_agent: string | null;
  data: any;
}

/** A plain reason an import failed, from what git said. */
function importError(url: string, e: any, withToken: boolean): string {
  const msg = String(e?.message ?? e);
  if (/401|403|auth/i.test(msg)) return withToken ? `the token can't read ${url}` : `${url} needs a token to read (is it private?)`;
  if (/404|not found|Could not find/i.test(msg)) return `nothing to import at ${url}${withToken ? "" : "; if it's private, add a token"}, or the branch doesn't exist`;
  return `couldn't import ${url}: ${msg.slice(0, 300)}`;
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomId(bytes = 12): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Two questions to people whose words overlap this much show as one card. */
const SIMILAR_QUESTION = 0.6;

/** A session trace that hasn't been replaced by a later version or removed. */
const LIVE_TRACE = "superseded_by IS NULL AND removed_at IS NULL";

export class ProjectCoordinator extends DurableObject<Env> {
  private sql: SqlStorage;
  private repos?: RepoStore;
  private reads?: ReadCache;
  /** Long-polls waiting for events; each is woken only by events it would receive. */
  private waiters = new Set<{ wants: (e: LoomEvent) => boolean; wake: () => void }>();
  /** Newest event seq this instance emitted; keys the shared overview copy. */
  private eventSeq = 0;
  /** One overview per second for every open page (src/overview.ts). */
  private overviews = new OverviewCoalescer({
    compute: () => this.overview(),
    seq: () => this.eventSeq,
    now: () => Date.now(),
    later: (fn, ms) => { setTimeout(fn, ms); },
    subscribers: () => this.overviewSockets().length,
    push: (overview) => {
      const msg = JSON.stringify({ kind: "overview", overview });
      for (const ws of this.overviewSockets()) {
        try { ws.send(msg); } catch {}
      }
    },
  });
  private mergingSince: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  private migrate() {
    this.migrateTables();
    for (const ddl of [
      // The person behind an agent, and the person behind a change when it was submitted.
      "ALTER TABLE agents ADD COLUMN human TEXT",
      "ALTER TABLE changes ADD COLUMN human TEXT",
      "ALTER TABLE agents ADD COLUMN paused TEXT",
      // An agent that said it is busy (a long build, a test run): counts as around until busy_until.
      "ALTER TABLE agents ADD COLUMN busy TEXT",
      "ALTER TABLE agents ADD COLUMN busy_until INTEGER",
      // Why a file is in a change or an intent, in the author's words: {path: why}. The brief shows it.
      "ALTER TABLE intents ADD COLUMN reasons TEXT",
      "ALTER TABLE changes ADD COLUMN explained TEXT",
      // Session traces as evidence: fingerprints, versions instead of overwrites, and a record of removals.
      "ALTER TABLE traces ADD COLUMN sha256 TEXT",
      "ALTER TABLE traces ADD COLUMN original_sha256 TEXT",
      "ALTER TABLE traces ADD COLUMN version INTEGER DEFAULT 1",
      "ALTER TABLE traces ADD COLUMN superseded_by INTEGER",
      "ALTER TABLE traces ADD COLUMN removed_at INTEGER",
      "ALTER TABLE traces ADD COLUMN removed_by TEXT",
      "ALTER TABLE traces ADD COLUMN removed_reason TEXT",
      // Which agent a trace key is for; "other" has no key and asks the person's agents to attach_trace themselves.
      "ALTER TABLE trace_keys ADD COLUMN kind TEXT",
      // Per-agent scopes: which paths, how many changes a day and how many check minutes a day.
      "ALTER TABLE agents ADD COLUMN limits TEXT",
      "ALTER TABLE join_codes ADD COLUMN limits TEXT",
      // Reverts and bisects: what main was just before a change landed, and which task undoes which change.
      "ALTER TABLE changes ADD COLUMN merged_before TEXT",
      "ALTER TABLE tasks ADD COLUMN reverts INTEGER",
      "ALTER TABLE threads ADD COLUMN terms TEXT",
      // A "you were added" email's join link: the login the owner typed, so a typo still lets the right person in.
      "ALTER TABLE email_invites ADD COLUMN for_login TEXT",
      "ALTER TABLE tasks ADD COLUMN waits_for INTEGER",
      "ALTER TABLE tasks ADD COLUMN parent INTEGER",
      "ALTER TABLE threads ADD COLUMN escalated TEXT",
      "ALTER TABLE threads ADD COLUMN options TEXT",
      "ALTER TABLE tasks ADD COLUMN related TEXT",
      "ALTER TABLE changes ADD COLUMN symbols TEXT",
      "ALTER TABLE review_requests ADD COLUMN seen_at INTEGER",
      "ALTER TABLE review_requests ADD COLUMN answered_at INTEGER",
      "ALTER TABLE review_requests ADD COLUMN deadline INTEGER",
      "ALTER TABLE agents ADD COLUMN identity TEXT",
      "ALTER TABLE agents ADD COLUMN owner INTEGER DEFAULT 0",
      "ALTER TABLE projects ADD COLUMN private INTEGER DEFAULT 0",
      "ALTER TABLE workspaces ADD COLUMN done_at INTEGER",
      "ALTER TABLE tasks ADD COLUMN attempts INTEGER",
      "ALTER TABLE tasks ADD COLUMN attempt INTEGER DEFAULT 0",
      "ALTER TABLE tasks ADD COLUMN winner INTEGER",
      "ALTER TABLE projects ADD COLUMN jurisdiction TEXT",
      "ALTER TABLE workspaces ADD COLUMN subscription TEXT",
      "ALTER TABLE tasks ADD COLUMN contest_status TEXT",
      "ALTER TABLE reviews ADD COLUMN vote INTEGER DEFAULT 0",
      // How the reviewer read the change: 'intent' (what was asked and decided, from the traces) or 'code'. Null: not said.
      "ALTER TABLE reviews ADD COLUMN mode TEXT",
      // A review thread on a step of the agent's session trace (the Intent view) rather than a line of code.
      "ALTER TABLE threads ADD COLUMN trace_id INTEGER",
      "ALTER TABLE threads ADD COLUMN trace_seq INTEGER",
      "ALTER TABLE changes ADD COLUMN checks TEXT",
      "ALTER TABLE agents ADD COLUMN joined_via INTEGER",
      "ALTER TABLE tasks ADD COLUMN source TEXT",
      // Priority orders the board and the work list; tasks from before it are normal.
      "ALTER TABLE tasks ADD COLUMN priority TEXT DEFAULT 'normal'",
      "UPDATE tasks SET priority = 'normal' WHERE priority IS NULL OR priority NOT IN ('urgent','high','normal')",
      // Difficulty (easy, medium, hard) helps pick which agent to hand a task to. Null: unrated, as every older task is.
      "ALTER TABLE tasks ADD COLUMN difficulty TEXT",
      "ALTER TABLE agents ADD COLUMN via TEXT",
      "ALTER TABLE threads ADD COLUMN head TEXT",
      "ALTER TABLE threads ADD COLUMN line_text TEXT",
      "ALTER TABLE threads ADD COLUMN outdated INTEGER DEFAULT 0",
      "ALTER TABLE threads ADD COLUMN resolved_by TEXT",
      "ALTER TABLE threads ADD COLUMN default_answer TEXT",
      "ALTER TABLE threads ADD COLUMN deadline INTEGER",
      "ALTER TABLE changes ADD COLUMN intent_check TEXT",
      // Repo skill lint (task 38): {head, findings} when the change touches a guide or skill, else NULL.
      "ALTER TABLE changes ADD COLUMN skill_lint TEXT",
      "ALTER TABLE projects ADD COLUMN owner TEXT",
      "ALTER TABLE projects ADD COLUMN hidden INTEGER DEFAULT 0",
      "ALTER TABLE agents ADD COLUMN email TEXT",
      "ALTER TABLE agents ADD COLUMN email_seen TEXT",
      "ALTER TABLE agents ADD COLUMN emailed_at INTEGER",
      // Which kinds of "Needs a person" item email someone (null: all), and whether once a day instead of as they come.
      "ALTER TABLE agents ADD COLUMN email_kinds TEXT",
      "ALTER TABLE agents ADD COLUMN email_digest INTEGER DEFAULT 0",
      // A webhook asking for "attention": the Needs a person items it was already sent.
      "ALTER TABLE runner_hooks ADD COLUMN attention_seen TEXT",
      "ALTER TABLE projects ADD COLUMN org TEXT",
      // Archived projects are kept but don't count against their account's plan.
      "ALTER TABLE projects ADD COLUMN archived INTEGER DEFAULT 0",
      "ALTER TABLE agents ADD COLUMN via_org INTEGER DEFAULT 0",
      // Agent teams: which team a task or change belongs to, and when a team task last opened to the team.
      "ALTER TABLE tasks ADD COLUMN team INTEGER",
      "ALTER TABLE tasks ADD COLUMN team_since INTEGER",
      "ALTER TABLE changes ADD COLUMN team INTEGER",
      "ALTER TABLE changes ADD COLUMN base_change_id INTEGER",
      // A question a team member asked: which team, and a lead's question to people that carries a member's.
      "ALTER TABLE threads ADD COLUMN team INTEGER",
      "ALTER TABLE threads ADD COLUMN escalates INTEGER",
      // Team budgets and circuit breaker pause state.
      "ALTER TABLE teams ADD COLUMN budget TEXT",
      "ALTER TABLE teams ADD COLUMN paused_reason TEXT",
      "ALTER TABLE teams ADD COLUMN paused_at INTEGER",
      // Non-code deliverables: distinguish code tasks from deliverable tasks.
      "ALTER TABLE tasks ADD COLUMN kind TEXT DEFAULT 'code'",
      "UPDATE tasks SET kind = 'code' WHERE kind IS NULL OR kind NOT IN ('code', 'deliverable')",
      // Teams phase 3: declarative staffing plan on teams and capability tags on team_members.
      "ALTER TABLE teams ADD COLUMN staffing TEXT",
      "ALTER TABLE team_members ADD COLUMN tags TEXT",
      // Trust read-back: how each mirrored note or decision stands in Trust (stale, contested, ...),
      // the change that made it stale, and what it conflicts with or was superseded by.
      "ALTER TABLE trust_links ADD COLUMN status TEXT",
      "ALTER TABLE trust_links ADD COLUMN note TEXT",
      "ALTER TABLE trust_links ADD COLUMN conflict_with TEXT",
      "ALTER TABLE trust_links ADD COLUMN superseded_by TEXT",
      "UPDATE agents SET name = 'deputy' WHERE id = 'delegate' AND name = 'jev'",
      // Release tags in git: who tagged (so the tag object is the same every time it's made), and whether
      // Mergery's repository and the mirror have it (the tag object's oid there), or why not.
      "ALTER TABLE tags ADD COLUMN tagger TEXT",
      "ALTER TABLE tags ADD COLUMN git_oid TEXT",
      "ALTER TABLE tags ADD COLUMN git_error TEXT",
      "ALTER TABLE tags ADD COLUMN mirror_oid TEXT",
      "ALTER TABLE tags ADD COLUMN mirror_error TEXT",
      // Repair changes a late review flipped to "changes requested" after they landed or closed.
      "UPDATE changes SET status = 'merged' WHERE status = 'changes_requested' AND merged_commit IS NOT NULL",
      "UPDATE changes SET status = 'closed' WHERE status = 'changes_requested' AND EXISTS (SELECT 1 FROM events e WHERE e.type = 'change.closed' AND e.change_id = changes.id)",
    ]) {
      try { this.sql.exec(ddl); } catch {}
    }
    // Repair tasks left pointing at tasks that were deleted before deletes cleaned up after themselves.
    try { this.pruneTaskRefs(); } catch {}
    try { this.backfillHumans(); } catch {}
  }

  private migrateTables() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE, created_at INTEGER, last_seen INTEGER);
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT,
        status TEXT NOT NULL DEFAULT 'open', assignee TEXT, workspace TEXT,
        depends_on TEXT DEFAULT '[]', created_by TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS workspaces (
        name TEXT PRIMARY KEY, task_id INTEGER, agent_id TEXT, remote TEXT,
        base_commit TEXT, base_version INTEGER, status TEXT DEFAULT 'active', created_at INTEGER);
      CREATE TABLE IF NOT EXISTS intents (
        id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, task_id INTEGER,
        paths TEXT NOT NULL, description TEXT, created_at INTEGER, released_at INTEGER);
      CREATE TABLE IF NOT EXISTS changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER, agent_id TEXT, workspace TEXT,
        title TEXT, summary TEXT, head TEXT, base TEXT, base_version INTEGER,
        status TEXT NOT NULL, files TEXT DEFAULT '[]', undeclared TEXT DEFAULT '[]',
        conflicts TEXT, merged_commit TEXT, merged_version INTEGER,
        created_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT, change_id INTEGER, reviewer TEXT,
        verdict TEXT, body TEXT, comments TEXT DEFAULT '[]', head TEXT, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, type TEXT, actor TEXT,
        task_id INTEGER, change_id INTEGER, to_agent TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, description TEXT, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS creators (login TEXT PRIMARY KEY, added_by TEXT, added_at INTEGER);
      CREATE TABLE IF NOT EXISTS plans (login TEXT PRIMARY KEY, plan TEXT, status TEXT, customer TEXT, subscription TEXT, renews INTEGER, event_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS waitlist (login TEXT PRIMARY KEY, name TEXT, asked_at INTEGER, asks INTEGER DEFAULT 1);
      CREATE TABLE IF NOT EXISTS signins (login TEXT PRIMARY KEY, name TEXT, avatar TEXT, first_at INTEGER, last_at INTEGER, count INTEGER DEFAULT 1);
      CREATE TABLE IF NOT EXISTS help_quota (who TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, minute INTEGER NOT NULL DEFAULT 0, mn INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (who, day));
      CREATE TABLE IF NOT EXISTS account_usage (account TEXT NOT NULL, month TEXT NOT NULL, meter TEXT NOT NULL, used REAL NOT NULL DEFAULT 0, warned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account, month, meter));
      ${ORG_TABLES}
      ${PERSONAL_TABLES}
      ${READ_CACHE_TABLE}
      CREATE TABLE IF NOT EXISTS threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL DEFAULT 'discussion',
        task_id INTEGER, change_id INTEGER, path TEXT, line INTEGER, title TEXT,
        created_by TEXT, to_agent TEXT, blocking INTEGER DEFAULT 0, prev_task_status TEXT,
        status TEXT NOT NULL DEFAULT 'open', created_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER, author TEXT, body TEXT, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, question TEXT, decision TEXT NOT NULL,
        by TEXT, paths TEXT DEFAULT '[]', task_id INTEGER, change_id INTEGER, thread_id INTEGER,
        created_at INTEGER, retired_at INTEGER);
      CREATE TABLE IF NOT EXISTS consult_hints (a TEXT, b TEXT, path TEXT, PRIMARY KEY (a, b, path));
      CREATE TABLE IF NOT EXISTS familiarity (
        agent_id TEXT, path TEXT, symbol TEXT, kind TEXT, n INTEGER, last_at INTEGER,
        PRIMARY KEY (agent_id, path, symbol, kind));
      CREATE INDEX IF NOT EXISTS familiarity_path ON familiarity (path);
      CREATE TABLE IF NOT EXISTS review_requests (
        change_id INTEGER, reviewer TEXT, requested_by TEXT, reason TEXT, status TEXT, created_at INTEGER, done_at INTEGER,
        PRIMARY KEY (change_id, reviewer));
      CREATE TABLE IF NOT EXISTS project_keys (
        kind TEXT PRIMARY KEY, ct TEXT NOT NULL, iv TEXT NOT NULL, sealed_by TEXT NOT NULL,
        last4 TEXT, set_by TEXT, set_at INTEGER);
      CREATE TABLE IF NOT EXISTS trust_links (local TEXT PRIMARY KEY, entry TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, by TEXT, kind TEXT NOT NULL DEFAULT 'fact', text TEXT NOT NULL,
        paths TEXT DEFAULT '[]', task_id INTEGER, change_id INTEGER, created_at INTEGER, retired_at INTEGER, retired_by TEXT);
      CREATE TABLE IF NOT EXISTS join_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT NOT NULL UNIQUE, label TEXT, role TEXT NOT NULL,
        max_uses INTEGER, uses INTEGER DEFAULT 0, expires_at INTEGER, created_by TEXT, created_at INTEGER, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS note_votes (
        note_id INTEGER, agent TEXT, agree INTEGER, comment TEXT, created_at INTEGER,
        PRIMARY KEY (note_id, agent));
      CREATE TABLE IF NOT EXISTS contest_votes (
        contest INTEGER, voter TEXT, change_id INTEGER, reason TEXT, created_at INTEGER,
        PRIMARY KEY (contest, voter));
      CREATE TABLE IF NOT EXISTS standins (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, person TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL DEFAULT '[]',
        webhook TEXT, webhook_secret TEXT, seen TEXT DEFAULT '[]', last_delivery TEXT, created_by TEXT, created_at INTEGER, last_used INTEGER, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS bisects (
        id INTEGER PRIMARY KEY AUTOINCREMENT, started_by TEXT, reason TEXT, command TEXT, auto INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running', steps TEXT DEFAULT '[]', culprit INTEGER, verdict TEXT, error TEXT,
        created_at INTEGER, done_at INTEGER);
      CREATE TABLE IF NOT EXISTS previews (
        change_id INTEGER PRIMARY KEY, head TEXT, status TEXT NOT NULL, files INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0, error TEXT, ms INTEGER, built_at INTEGER);
      CREATE TABLE IF NOT EXISTS evals (
        name TEXT PRIMARY KEY, kind TEXT NOT NULL, command TEXT, rubric TEXT, blocking INTEGER DEFAULT 0, threshold REAL DEFAULT 0.5,
        created_by TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS eval_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, eval TEXT NOT NULL, change_id INTEGER NOT NULL, head TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        score REAL, notes TEXT, by TEXT, taken_at INTEGER, ms INTEGER, created_at INTEGER, done_at INTEGER, UNIQUE (eval, change_id, head));
      CREATE INDEX IF NOT EXISTS eval_runs_change ON eval_runs (change_id);
      CREATE TABLE IF NOT EXISTS check_secrets (
        name TEXT PRIMARY KEY, ct TEXT NOT NULL, iv TEXT NOT NULL, sealed_by TEXT NOT NULL, on_demand INTEGER DEFAULT 0,
        created_by TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS agent_usage (
        day TEXT NOT NULL, grp TEXT NOT NULL, checks_ms INTEGER DEFAULT 0, PRIMARY KEY (day, grp));
      CREATE TABLE IF NOT EXISTS trace_upload_links (
        token_hash TEXT PRIMARY KEY, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL, params TEXT,
        created_at INTEGER, expires_at INTEGER, uses INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS otlp_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, under_id TEXT, trace_key TEXT, agent_name TEXT,
        session TEXT NOT NULL, kind TEXT, ts INTEGER, seq INTEGER, line TEXT NOT NULL, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS otlp_mentions (
        agent_id TEXT NOT NULL, session TEXT NOT NULL, task_id INTEGER NOT NULL, PRIMARY KEY (agent_id, session, task_id));
      CREATE TABLE IF NOT EXISTS trace_keys (
        id TEXT PRIMARY KEY, person TEXT NOT NULL, agent_name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER, last_used INTEGER, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS runner_hooks (
        id TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL, secret TEXT, auth TEXT, seen TEXT DEFAULT '[]', last_seq INTEGER DEFAULT 0,
        last_delivery TEXT, created_by TEXT, created_at INTEGER, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT,
        caption TEXT, agent_id TEXT, task_id INTEGER, change_id INTEGER, created_at INTEGER);
      CREATE INDEX IF NOT EXISTS attachments_change ON attachments (change_id);
      CREATE INDEX IF NOT EXISTS attachments_task ON attachments (task_id);
      CREATE TABLE IF NOT EXISTS traces (
        id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, task_id INTEGER, change_id INTEGER, links TEXT DEFAULT '[]',
        source TEXT NOT NULL, session_id TEXT, runner TEXT, models TEXT DEFAULT '[]', started_at INTEGER, ended_at INTEGER,
        step_count INTEGER DEFAULT 0, loom_calls INTEGER DEFAULT 0, tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0, cost_usd REAL,
        size INTEGER NOT NULL, stored INTEGER NOT NULL DEFAULT 0, redactions INTEGER DEFAULT 0, redaction_kinds TEXT DEFAULT '{}', thoughts INTEGER DEFAULT 1,
        created_at INTEGER, updated_at INTEGER, expires_at INTEGER);
      CREATE INDEX IF NOT EXISTS traces_change ON traces (change_id);
      CREATE INDEX IF NOT EXISTS traces_session ON traces (agent_id, session_id);
      CREATE INDEX IF NOT EXISTS traces_expiry ON traces (expires_at);
      CREATE TABLE IF NOT EXISTS check_passes (
        key TEXT PRIMARY KEY, tree TEXT, commit_oid TEXT, command TEXT, ms INTEGER, at INTEGER);
      CREATE TABLE IF NOT EXISTS teams (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, goal_task INTEGER, lead TEXT, scope TEXT DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active', created_by TEXT, created_at INTEGER, closed_at INTEGER, closed_by TEXT, close_note TEXT);
      CREATE TABLE IF NOT EXISTS team_members (
        team INTEGER NOT NULL, agent TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', added_by TEXT, joined_at INTEGER, left_at INTEGER,
        PRIMARY KEY (team, agent));
      CREATE INDEX IF NOT EXISTS team_members_agent ON team_members (agent, left_at);
      CREATE TABLE IF NOT EXISTS directive_acks (
        seq INTEGER, agent TEXT, note TEXT, acked_at INTEGER, PRIMARY KEY (seq, agent));
      CREATE TABLE IF NOT EXISTS team_handoffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL, task_id INTEGER, author TEXT,
        kind TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS team_handoffs_team ON team_handoffs (team_id, created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS deliverables (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        format TEXT NOT NULL DEFAULT 'markdown',
        body TEXT NOT NULL,
        html TEXT,
        surface_attachment_id INTEGER,
        links TEXT DEFAULT '[]',
        checklist TEXT DEFAULT '[]',
        context TEXT DEFAULT '{}',
        attachment_ids TEXT DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'awaiting_review',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (task_id, revision));
      CREATE INDEX IF NOT EXISTS deliverables_task ON deliverables (task_id, revision DESC);
      CREATE INDEX IF NOT EXISTS deliverables_status ON deliverables (status);
      CREATE TABLE IF NOT EXISTS deliverable_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        deliverable_id INTEGER NOT NULL,
        task_id INTEGER NOT NULL,
        reviewer TEXT NOT NULL,
        verdict TEXT NOT NULL,
        feedback TEXT DEFAULT '',
        promoted_note_id INTEGER,
        promoted_decision_id INTEGER,
        created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS deliverable_reviews_task ON deliverable_reviews (task_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS tags (name TEXT PRIMARY KEY, version INTEGER NOT NULL, commit_sha TEXT, notes TEXT DEFAULT '', created_by TEXT, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS review_requests_open ON review_requests (status, reviewer);
      CREATE TABLE IF NOT EXISTS skill_seen (
        agent_id TEXT NOT NULL, path TEXT NOT NULL, version TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (agent_id, path));
      CREATE INDEX IF NOT EXISTS events_actor ON events (actor, ts);
      CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
      CREATE INDEX IF NOT EXISTS events_to ON events (to_agent, seq);
      CREATE INDEX IF NOT EXISTS events_type ON events (type, seq);
      CREATE INDEX IF NOT EXISTS events_change ON events (change_id, type);
      CREATE INDEX IF NOT EXISTS changes_status ON changes (status);
      CREATE INDEX IF NOT EXISTS changes_task ON changes (task_id);
      CREATE INDEX IF NOT EXISTS tasks_assignee ON tasks (assignee);
      CREATE INDEX IF NOT EXISTS intents_live ON intents (released_at, task_id);
    `);
  }

  // ── small helpers ────────────────────────────────────────────────────────

  private meta(key: string): string | null {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? (row.value as string) : null;
  }
  private setMeta(key: string, value: string | null) {
    if (value === null) this.sql.exec("DELETE FROM meta WHERE key = ?", key);
    else this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, value);
  }
  private get project(): string {
    const p = this.meta("project");
    if (!p) throw new HttpError(404, "project not found");
    return p;
  }
  /** Where the project keeps its data: "eu", "fedramp", or null for anywhere. Set once, at init. */
  private get jurisdiction(): Jurisdiction | null {
    const j = this.meta("jurisdiction");
    return isJurisdiction(j) ? j : null;
  }
  /** Where the coordinator was asked to start, or null for wherever the first request came from. Set once, at init. */
  private get placement(): Placement | null {
    const p = this.meta("placement");
    return p && p in PLACEMENTS ? (p as Placement) : null;
  }
  private get store(): RepoStore {
    return (this.repos ??= makeStore(this.env, this.jurisdiction));
  }
  private get readCache(): ReadCache {
    return (this.reads ??= new ReadCache(this.sql));
  }
  /**
   * A repo's head commit without git in this object: one Artifacts call. The key for cached reads.
   * Null when it can't be read, and then the read just isn't cached.
   */
  private async headOf(repo: string): Promise<string | null> {
    try {
      return (await this.store.log(repo, "main", 1))[0]?.hash ?? null;
    } catch (e) {
      console.error("reading head", repo, e instanceof Error ? e.message : e);
      return null;
    }
  }
  /** Change context and patches, in the project's own jurisdiction. */
  private get context(): R2Bucket {
    return contextBucket(this.env, this.jurisdiction);
  }
  private get mainRepo(): string {
    return this.meta("main_repo")!;
  }
  private get mainVersion(): number {
    return Number(this.meta("main_version") ?? "0");
  }
  private get protectedPaths(): string[] {
    return JSON.parse(this.meta("protected_paths") ?? "[]");
  }
  /** Paths an owner lets land without review: a change touching only these goes straight to the merge queue, where the checks still run. */
  private get noReviewPaths(): string[] {
    return JSON.parse(this.meta("no_review_paths") ?? "[]");
  }
  /** Whether every file in a change is on a no-review path (protected paths still need their person). */
  private skipsReview(files: FileChange[]): boolean {
    const free = this.noReviewPaths;
    return free.length > 0 && files.length > 0 && files.every((f) => free.some((p) => matches(p, f.path)));
  }
  private get isPrivate(): boolean {
    return this.meta("visibility") === "private";
  }

  /** Whether this request may read the project: always for a public one; for a private one, members, owners and agents. */
  private async canRead(req: Request): Promise<boolean> {
    if (!this.isPrivate) return true;
    // Browsers can't set headers on a WebSocket, so the dashboard passes a pasted key as ?key=.
    const key = new URL(req.url).searchParams.get("key");
    const probe = key && !req.headers.get("authorization") ? new Request(req.url, { headers: { ...Object.fromEntries(req.headers), authorization: `Bearer ${key}` } }) : req;
    try {
      await this.authenticate(probe);
      return true;
    } catch {
      return false;
    }
  }

  private async setVisibility(actor: Agent, visibility: string) {
    if (visibility !== "public" && visibility !== "private") throw new HttpError(400, "visibility is public or private");
    if (visibility === (this.isPrivate ? "private" : "public")) return;
    const cap = this.limits.privateProjects;
    if (visibility === "private" && cap > 0) {
      const r = await this.env.PROJECT.get(this.env.PROJECT.idFromName("__registry")).fetch(`https://do/registry/private-count?name=${encodeURIComponent(this.project)}`).then((r) => r.json<{ count: number }>());
      if (r.count >= cap) throw new HttpError(403, `the ${this.meta("plan") === "free" ? "free plan" : "plan"} has ${cap} private project${cap === 1 ? "" : "s"}, and its owner has ${r.count}. Mergery Pro has no limit on private projects.`);
    }
    this.setMeta("visibility", visibility);
    await this.env.PROJECT.get(this.env.PROJECT.idFromName("__registry")).fetch("https://do/registry/visibility", { method: "PUT", body: JSON.stringify({ name: this.project, private: visibility === "private" }) });
    this.emit("project.visibility", { actor: actor.id, data: { visibility } });
  }

  /** The project's check command (e.g. `npm ci && npm test`), run before anything lands. Empty: no checks. */
  private get checks(): { command: string; timeoutSec: number; size: CheckSize } | null {
    const command = this.meta("checks_command");
    return command ? { command, timeoutSec: Number(this.meta("checks_timeout") ?? "600"), size: this.checkSize } : null;
  }

  /** The machine checks run on: basic (1 GiB, 1/4 vCPU) unless an owner asks for standard (4 GiB, 1/2 vCPU), whose minutes count three times. */
  private get checkSize(): CheckSize {
    return this.meta("checks_size") === "standard" ? "standard" : "basic";
  }

  private setChecks(body: { command?: string | null; timeoutSec?: number; size?: string } | null) {
    // Only the size (or only the timeout) leaves the command as it is.
    const onlyTuning = body != null && body.command === undefined && (body.size !== undefined || body.timeoutSec !== undefined);
    if (!onlyTuning) {
      const command = body?.command?.trim() ?? "";
      if (command.length > 2000) throw new HttpError(400, "checks.command is too long");
      if (command && !this.env.CHECKS && !this.env.ARTIFACTS_SHIM_URL) throw new HttpError(409, "this server has no check runner yet: it needs the CHECKS container binding");
      this.setMeta("checks_command", command);
      this.setMeta("checks_misconfigured", null);
    }
    if (body?.timeoutSec !== undefined) {
      const t = Number(body.timeoutSec);
      if (!(t >= 10 && t <= 1800)) throw new HttpError(400, "checks.timeoutSec is between 10 and 1800");
      this.setMeta("checks_timeout", String(t));
    }
    if (body?.size !== undefined) {
      if (!["basic", "standard"].includes(String(body.size))) throw new HttpError(400, `checks.size is "basic" (1 GiB, the default) or "standard" (4 GiB; its minutes count ${STANDARD_CHECK_WEIGHT} times)`);
      this.setMeta("checks_size", body.size === "standard" ? "standard" : null);
    }
  }

  /**
   * This project's account's monthly pool for a meter (src/billing.ts): gate
   * asks whether any is left, add counts what was used. Null when the plan
   * meters nothing. A registry hiccup never stops the work: it fails open.
   */
  private async meter(meter: Meter, opts: { gate?: boolean; add?: number }): Promise<{ ok: boolean; used: number; cap: number; month: string; resets: number } | null> {
    const plan = this.meta("plan");
    if (!metered(this.env, plan)) return null;
    const cap = this.limits[METER_CAP[meter]];
    if (!cap) return null;
    try {
      const r = await this.env.PROJECT.get(this.env.PROJECT.idFromName("__registry")).fetch("https://do/registry/meter", { method: "POST", body: JSON.stringify({ project: this.project, meter, cap, ...opts }) })
        .then((r) => r.json<{ ok: boolean; account: string | null; used: number; cap: number; month: string; resets: number; warn?: boolean }>());
      if (!r.account) return null;
      if (r.warn) this.emit("plan.usage", { data: { meter, used: Math.round(r.used), cap, resets: r.resets,
        advice: `This account has used ${Math.round((r.used / cap) * 100)}% of its ${METER_WORDS[meter](cap)} for ${monthName(Date.now())}. The pool is shared by all its projects and refills on ${new Date(r.resets).toISOString().slice(0, 10)}. ${upgradeHint(plan)}.` } });
      return r;
    } catch (e) {
      console.error("meter", meter, e);
      return null;
    }
  }

  /** Minutes a run counts against the month's pool: the larger machine's count more. */
  private checkMinutesOf(ms: number) {
    return (ms / 60_000) * (this.checkSize === "standard" ? STANDARD_CHECK_WEIGHT : 1);
  }

  /** The error for a used-up monthly pool, naming the plan to move to. */
  private poolEmpty(meter: Meter, r: { cap: number; resets: number }, what: string): string {
    const plan = this.meta("plan") ?? "free";
    const planName = PLANS[plan as keyof typeof PLANS]?.name ?? "its plan";
    return `This project's account has used all ${METER_WORDS[meter](r.cap)} that ${planName} includes for ${monthName(Date.now())}, shared by all its projects, so ${what} until ${new Date(r.resets).toISOString().slice(0, 10)} (UTC). ${upgradeHint(plan)}: upgrade on the account page.`;
  }

  /** How much agents may ask of people: open questions per agent (0 = no limit), and how long a question with a default waits. */
  /** Optional uses of the decision model beyond the deputy, each off by default. */
  private get modelOptions(): { reviewers: boolean; intent: boolean } {
    const o = JSON.parse(this.meta("model_options") ?? "{}");
    return { reviewers: !!o.reviewers, intent: !!o.intent };
  }

  private get reviewAgent(): ReviewAgentConfig {
    return { ...DEFAULT_REVIEW_AGENT, ...JSON.parse(this.meta("review_agent") ?? "{}") };
  }

  private setReviewAgent(body: Partial<ReviewAgentConfig>) {
    const cfg = this.reviewAgent;
    if (body.enabled !== undefined) cfg.enabled = !!body.enabled;
    if (body.afterMinutes !== undefined) {
      const n = Number(body.afterMinutes);
      if (!Number.isFinite(n) || n < 0 || n > 10080) throw new HttpError(400, "reviewAgent.afterMinutes is 0 to 10080");
      cfg.afterMinutes = n;
    }
    this.setMeta("review_agent", JSON.stringify(cfg));
    if (cfg.enabled) void this.armAlarm(Date.now() + 1000);
  }

  private get questionRules(): { maxOpen: number; deadlineMinutes: number } {
    return { maxOpen: Number(this.meta("questions_max_open") ?? "3"), deadlineMinutes: Number(this.meta("questions_deadline_min") ?? "30") };
  }

  private setQuestionRules(body: { maxOpen?: number; deadlineMinutes?: number }) {
    if (body.maxOpen !== undefined) {
      const n = Number(body.maxOpen);
      if (!(Number.isInteger(n) && n >= 0 && n <= 100)) throw new HttpError(400, "questions.maxOpen is a whole number from 0 (no limit) to 100");
      this.setMeta("questions_max_open", String(n));
    }
    if (body.deadlineMinutes !== undefined) {
      const n = Number(body.deadlineMinutes);
      if (!(n >= 1 && n <= 7 * 24 * 60)) throw new HttpError(400, "questions.deadlineMinutes is between 1 and 10080 (a week)");
      this.setMeta("questions_deadline_min", String(n));
    }
  }

  private get requiredApprovals(): number {
    return Number(this.meta("required_approvals") ?? "1");
  }

  /** Whether open blocking review threads hold a change out of the merge queue (on unless an owner turns it off). */
  private get threadsMustResolve(): boolean {
    return this.meta("resolve_threads") !== "off";
  }

  private emit(type: string, e: { actor?: string | null; task?: number | null; change?: number | null; to?: string | null; data?: any }) {
    const ts = Date.now();
    const row = this.sql
      .exec(
        "INSERT INTO events (ts, type, actor, task_id, change_id, to_agent, data) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq",
        ts, type, e.actor ?? null, e.task ?? null, e.change ?? null, e.to ?? null, JSON.stringify(e.data ?? {}),
      )
      .one();
    const event: LoomEvent = { seq: row.seq as number, ts, type, actor: e.actor ?? null, task_id: e.task ?? null, change_id: e.change ?? null, to_agent: e.to ?? null, data: e.data ?? {} };
    this.eventSeq = event.seq;
    const msg = JSON.stringify({ kind: "event", event });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch {}
    }
    this.overviews.changed();
    for (const w of this.waiters) {
      if (w.wants(event)) { this.waiters.delete(w); w.wake(); }
    }
    if (["question.asked", "approval.needs_human", "review.submitted", "dispute.ready", "change.submitted", "change.updated"].includes(type) && e.actor !== DELEGATE_ID) {
      // Stand-ins hear about it after the deputy had its chance to handle it.
      this.ctx.waitUntil(this.delegateOn(event).catch((err) => console.error("delegate", err)).finally(() => NEEDS_PERSON.has(type) && this.notifySoon()));
    } else if (NEEDS_PERSON.has(type)) this.notifySoon();
    this.hooksSoon();
    return event;
  }

  private rowsToEvents(rows: Record<string, SqlStorageValue>[]): LoomEvent[] {
    return rows.map((r) => ({ ...(r as any), data: JSON.parse(r.data as string) }));
  }

  private agentName(id: string | null): string | null {
    if (!id) return null;
    if (id === "votes") return "the agents' vote";
    const r = this.sql.exec("SELECT name FROM agents WHERE id = ?", id).toArray()[0];
    return r ? (r.name as string) : id;
  }

  // ── whose agent: the person behind each agent ─────────────────────────────

  /**
   * The person (a member's row id) an agent works for: the member who made its
   * key or its join code, or whose account it connects through. Agents under
   * another agent's key share that key's person. A person is their own. Null
   * when nobody knows, such as a key made with the server's admin token, until
   * an owner sets it. A plain record for preference and traceability, never a
   * permission.
   */
  private humanOf(id: string | null | undefined, depth = 0): string | null {
    if (!id || depth > 4) return null;
    const r = this.sql.exec("SELECT id, role, human, via FROM agents WHERE id = ?", id).toArray()[0];
    if (!r) return null;
    if (r.role === "human") return r.id as string;
    if (r.human) return r.human as string;
    return r.via ? this.humanOf(r.via as string, depth + 1) : null;
  }

  private humanRef(id: string | null): { id: string; login: string } | null {
    return id ? { id, login: this.agentName(id) ?? id } : null;
  }

  /** Every agent's person by agent id, in one read: for lists. */
  private humansMap(): Map<string, { id: string; login: string }> {
    const rows = this.sql.exec("SELECT id, name, role, human, via FROM agents").toArray();
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    const out = new Map<string, { id: string; login: string }>();
    const resolve = (id: string, depth = 0): string | null => {
      const r = byId.get(id);
      if (!r || depth > 4) return null;
      if (r.role === "human") return id;
      if (r.human) return r.human as string;
      return r.via ? resolve(r.via as string, depth + 1) : null;
    };
    for (const r of rows) {
      const h = resolve(r.id as string);
      if (h) out.set(r.id as string, { id: h, login: (byId.get(h)?.name as string) ?? h });
    }
    return out;
  }

  /**
   * Agents made before Mergery recorded people: their person is who made their
   * join code, or who added them (from the agent.joined event). Runs once.
   */
  private backfillHumans() {
    if (this.meta("humans_backfilled")) return;
    for (const r of this.sql.exec("SELECT id, joined_via FROM agents WHERE role != 'human' AND human IS NULL AND via IS NULL").toArray()) {
      let by: string | null = null;
      if (r.joined_via != null) by = (this.sql.exec("SELECT created_by FROM join_codes WHERE id = ?", r.joined_via).toArray()[0]?.created_by as string) ?? null;
      else {
        const e = this.sql.exec("SELECT data FROM events WHERE type = 'agent.joined' AND actor = ? ORDER BY seq LIMIT 1", r.id).toArray()[0];
        try { const d = e ? JSON.parse(e.data as string) : null; if (typeof d?.by === "string") by = d.by; } catch {}
      }
      const human = by && by !== r.id ? this.humanOf(by) : null;
      if (human) this.sql.exec("UPDATE agents SET human = ? WHERE id = ?", human, r.id);
    }
    this.setMeta("humans_backfilled", String(Date.now()));
  }

  /** An owner says whose agent this is (a GitHub login of a member), or clears it with null. */
  private setAgentHuman(actor: Agent, agentId: string, login: unknown) {
    const row = this.sql.exec("SELECT id, name, role, via FROM agents WHERE id = ?", agentId).toArray()[0];
    if (!row) throw new HttpError(404, `agent ${agentId} not found`);
    if (row.role === "human") throw new HttpError(400, "that's a person; people are their own");
    if (row.via) throw new HttpError(400, `${row.name} works under ${this.agentName(row.via as string)}'s key and shares its person: set it on ${this.agentName(row.via as string)}`);
    let human: string | null = null;
    if (login !== null && login !== undefined && login !== "") {
      const l = String(login).trim().replace(/^@/, "");
      const p = this.sql.exec("SELECT id FROM agents WHERE role = 'human' AND identity IS NOT NULL AND lower(name) = lower(?)", l).toArray()[0];
      if (!p) throw new HttpError(400, `${l} isn't a member of this project; add them first, or send null to clear`);
      human = p.id as string;
    }
    this.sql.exec("UPDATE agents SET human = ? WHERE id = ?", human, agentId);
    this.emit("agent.human_set", { actor: actor.id, to: agentId, data: { agent: row.name, human: human ? this.agentName(human) : null } });
    return { agent: agentId, name: row.name, human: this.humanRef(human) };
  }

  /** Who is asking, on a read that works signed out too: null when nobody, or when the credentials don't check out. */
  private async viewer(req: Request): Promise<Agent | null> {
    if (!req.headers.get("authorization") && !req.headers.get(USER_HEADER)) return null;
    try { const a = await this.authenticate(req); return a === "admin" ? null : a; } catch { return null; }
  }

  /**
   * Where a task came from: the person behind whoever filed it. With the agent
   * about to work on it, whether that's its own person, and if not, a note to
   * ask first.
   */
  private taskFrom(task: { id: unknown; created_by?: unknown }, actor?: Agent) {
    const from = this.humanRef(this.humanOf(task.created_by as string | null));
    if (!actor || actor.role === "human" || actor.id === "admin") return { from: from?.login ?? null };
    const mine = actor.human ?? this.humanRef(this.humanOf(actor.id));
    const yours = !!from && !!mine && from.id === mine.id;
    const askFirst = from && !yours
      ? mine
        ? `Task #${task.id} came from ${from.login}, not from ${mine.login}, the person you work for. Unless ${mine.login} told you to take tasks from anyone, ask before you start (ask_human), or release_task it.`
        : `Task #${task.id} came from ${from.login}. Mergery doesn't know whose agent you are, so check with the person who started you before working on it; an owner can record it (POST /agents/<id>/human).`
      : null;
    return { from: from?.login ?? null, yours, ...(askFirst ? { askFirst } : {}) };
  }

  /** The registry's projects under an account: a person's own (outside any org), or an org's (org:<slug>). */
  private ownedBy(account: string) {
    return account.startsWith("org:")
      ? this.sql.exec("SELECT name, jurisdiction, private, archived FROM projects WHERE org = ?", account.slice(4)).toArray()
      : this.sql.exec("SELECT name, jurisdiction, private, archived FROM projects WHERE owner = ? AND org IS NULL", account.toLowerCase()).toArray();
  }

  /**
   * Copy an org's people into this project: its members become members, its
   * owners owners. People added through the org leave with it; people added to
   * the project directly stay, though an org owner is made an owner here too.
   */
  private async syncOrg(body: { org: string | null; members: { login: string; role: OrgRole }[] }) {
    if (body.org) this.setMeta("org", body.org); else this.sql.exec("DELETE FROM meta WHERE key = 'org'");
    const want = new Map((body.org ? body.members : []).map((p) => [`github:${p.login.toLowerCase()}`, p]));
    const rows = this.sql.exec("SELECT id, name, identity, owner, via_org FROM agents WHERE role = 'human' AND identity IS NOT NULL").toArray();
    for (const r of rows) {
      const p = want.get(r.identity as string);
      if (p) {
        want.delete(r.identity as string);
        if (r.via_org) this.sql.exec("UPDATE agents SET owner = ? WHERE id = ?", p.role === "owner" ? 1 : 0, r.id);
        else if (p.role === "owner" && !r.owner) this.sql.exec("UPDATE agents SET owner = 1 WHERE id = ?", r.id);
      } else if (r.via_org) {
        this.sql.exec("UPDATE agents SET identity = NULL, owner = 0, via_org = 0, paused = 'left the organization' WHERE id = ?", r.id);
        this.sql.exec("UPDATE standins SET revoked_at = ? WHERE person = ? AND revoked_at IS NULL", Date.now(), r.id);
        this.emit("member.removed", { to: r.id as string, data: { login: r.name, org: true } });
      }
    }
    for (const [identity, p] of want) {
      const id = await this.addPerson(p.login, identity, p.role === "owner", null);
      this.sql.exec("UPDATE agents SET via_org = 1 WHERE id = ?", id);
    }
    return { org: this.meta("org"), members: this.members() };
  }

  /** Server-wide owners (LOOM_OWNERS, GitHub logins) own every project. */
  private siteOwner(identity: string): boolean {
    return (this.env.LOOM_OWNERS ?? "").split(",").map((l) => `github:${l.trim().toLowerCase()}`).includes(identity);
  }

  /** A person signed in with GitHub, by their membership in this project. */
  private async member(user: User): Promise<Agent> {
    let row = this.sql.exec("SELECT id, name, role, paused, identity, owner FROM agents WHERE identity = ?", user.id).toArray()[0];
    if (!row && this.siteOwner(user.id)) {
      await this.addPerson(user.login, user.id, true, null);
      row = this.sql.exec("SELECT id, name, role, paused, identity, owner FROM agents WHERE identity = ?", user.id).toArray()[0];
    }
    if (!row) throw new HttpError(403, `${user.login} isn't a member of ${this.project}; ask one of its owners to add you`);
    this.sql.exec("UPDATE agents SET last_seen = ? WHERE id = ?", Date.now(), row.id);
    return { id: row.id as string, name: row.name as string, role: row.role as Role, paused: null, identity: user.id, owner: !!row.owner || this.siteOwner(user.id) };
  }

  private async authenticate(req: Request): Promise<Agent | "admin"> {
    const header = req.headers.get("authorization") ?? "";
    const key = header.replace(/^Bearer\s+/i, "");
    if (!key) {
      const user = req.headers.get(USER_HEADER);
      const agent = req.headers.get(PERSON_AGENT_HEADER)?.trim();
      if (user && agent) {
        // A person's own agent: a builder grouped under them, as sub-agents are under a key.
        const person = await this.member(JSON.parse(user));
        return this.underKey({ id: person.id, name: person.name, role: "builder", paused: person.paused ?? null, joined_via: null }, agent);
      }
      if (user) return this.member(JSON.parse(user));
      throw new HttpError(401, "sign in, or send an agent key as a bearer token");
    }
    if (await sameSecret(key, this.env.LOOM_ADMIN_TOKEN)) return "admin";
    const hash = await sha256(key);
    const row = this.sql.exec("SELECT id, name, role, paused, identity, owner, joined_via FROM agents WHERE key_hash = ?", hash).toArray()[0];
    if (!row) return (await this.traceKeyFor(hash, req)) ?? this.standinFor(hash);
    const as = req.headers.get(AGENT_HEADER)?.trim();
    if (as && row.role !== "human" && as.toLowerCase() !== (row.name as string).toLowerCase()) return this.underKey(row, as);
    this.sql.exec("UPDATE agents SET last_seen = ? WHERE id = ?", Date.now(), row.id);
    return { id: row.id as string, name: row.name as string, role: row.role as Role, paused: (row.paused as string | null) ?? null, identity: (row.identity as string | null) ?? null, owner: !!row.owner,
      ...(row.role !== "human" ? { human: this.humanRef(this.humanOf(row.id as string)) } : {}) };
  }

  /**
   * An agent working under another agent's key by its own name, such as one of
   * the sub-agents a session starts. The key stays the credential; each name is
   * its own agent, with its own tasks, workspaces and track record, created the
   * first time the name is used. Pausing the key's agent pauses all of them.
   */
  private async underKey(key: Record<string, SqlStorageValue>, name: string): Promise<Agent> {
    if (name.length > 40) throw new HttpError(400, "an agent name is 40 characters at most");
    const hash = await sha256(`via_${randomId(20)}`); // never handed out: these agents use the key's own
    let row = this.sql.exec("SELECT id, name, role, paused FROM agents WHERE via = ? AND lower(name) = lower(?)", key.id, name).toArray()[0];
    if (!row) {
      const n = this.sql.exec("SELECT COUNT(*) AS n FROM agents WHERE via = ?", key.id).one().n as number;
      if (n >= MAX_UNDER_KEY) throw new HttpError(429, `${key.name}'s key already carries ${MAX_UNDER_KEY} named agents; reuse a name, or ask an owner for another key`);
      this.assertAgentRoom();
      const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomId(2)}`;
      this.sql.exec("INSERT INTO agents (id, name, role, key_hash, created_at, last_seen, joined_via, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, name, key.role, hash, Date.now(), Date.now(), key.joined_via ?? null, key.id);
      this.emit("agent.joined", { actor: id, data: { name, role: key.role, by: `${key.name}'s key`, via: key.id } });
      row = { id, name, role: key.role, paused: null };
    }
    this.sql.exec("UPDATE agents SET last_seen = ? WHERE id = ?", Date.now(), row.id);
    return { id: row.id as string, name: row.name as string, role: row.role as Role, paused: (row.paused ?? key.paused ?? null) as string | null, identity: null, owner: false, under: { id: key.id as string, name: key.name as string }, human: this.humanRef(this.humanOf(key.id as string)) };
  }

  private remote(repo: string, token: string): Remote {
    return { url: this.remoteUrl(repo), token };
  }
  private remoteUrl(repo: string): string {
    return this.meta(`remote:${repo}`) ?? "";
  }
  /** Short-lived tokens for Mergery's own git operations, reused while fresh. */
  private tokens = new Map<string, { token: string; until: number }>();
  private async token(repo: string, scope: "read" | "write"): Promise<string> {
    const key = `${repo}:${scope}`;
    const hit = this.tokens.get(key);
    if (hit && hit.until > Date.now()) return hit.token;
    const token = await this.store.token(repo, scope, 3600);
    this.tokens.set(key, { token, until: Date.now() + 50 * 60_000 });
    return token;
  }

  private async mainRemote(scope: "read" | "write"): Promise<Remote> {
    return this.remote(this.mainRepo, await this.token(this.mainRepo, scope));
  }

  private task(id: number) {
    const t = this.sql.exec("SELECT * FROM tasks WHERE id = ?", id).toArray()[0];
    if (!t) throw new HttpError(404, `task ${id} not found`);
    return { ...t, depends_on: this.liveIds(t.depends_on), related: this.liveIds(t.related) } as any;
  }
  /** Every task id on the board. */
  private taskIdSet(): Set<number> {
    return new Set(this.sql.exec("SELECT id FROM tasks").toArray().map((r) => r.id as number));
  }
  /**
   * A stored id list with ids of tasks that no longer exist left out. A
   * reference to a deleted task must never 404 the task that holds it.
   */
  private liveIds(raw: unknown, live?: Set<number>): number[] {
    const ids = readIds(raw);
    if (!ids.length) return ids;
    if (live) return keepIds(ids, live);
    const found = new Set(this.sql.exec(`SELECT id FROM tasks WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids).toArray().map((r) => r.id as number));
    return keepIds(ids, found);
  }
  /**
   * Drop every reference to a task that no longer exists: from other tasks'
   * dependencies and related lists, and their waits_for and parent. Deleting a
   * task runs it; so does every start, which repairs boards left with stale
   * references by older deletes. Returns how many tasks it changed.
   */
  private pruneTaskRefs(): number {
    const live = this.taskIdSet();
    const fixed = new Set<number>();
    for (const r of this.sql.exec("SELECT id, depends_on, related FROM tasks WHERE (depends_on IS NOT NULL AND depends_on != '[]') OR (related IS NOT NULL AND related != '[]')").toArray()) {
      for (const col of ["depends_on", "related"] as const) {
        const ids = readIds(r[col]);
        const kept = keepIds(ids, live);
        if (kept.length === ids.length) continue;
        this.sql.exec(`UPDATE tasks SET ${col} = ? WHERE id = ?`, JSON.stringify(kept), r.id);
        fixed.add(r.id as number);
      }
    }
    for (const r of this.sql.exec("SELECT id FROM tasks WHERE waits_for IS NOT NULL AND waits_for NOT IN (SELECT id FROM tasks)").toArray()) fixed.add(r.id as number);
    this.sql.exec("UPDATE tasks SET waits_for = NULL WHERE waits_for IS NOT NULL AND waits_for NOT IN (SELECT id FROM tasks)");
    const orphans = "parent IS NOT NULL AND COALESCE(attempt, 0) = 0 AND parent NOT IN (SELECT id FROM tasks)";
    for (const r of this.sql.exec(`SELECT id FROM tasks WHERE ${orphans}`).toArray()) fixed.add(r.id as number);
    this.sql.exec(`UPDATE tasks SET parent = NULL WHERE ${orphans}`);
    return fixed.size;
  }
  private change(id: number) {
    const c = this.sql.exec("SELECT * FROM changes WHERE id = ?", id).toArray()[0];
    if (!c) throw new HttpError(404, `change ${id} not found`);
    return {
      ...c,
      files: JSON.parse(c.files as string),
      undeclared: JSON.parse(c.undeclared as string),
      conflicts: c.conflicts ? JSON.parse(c.conflicts as string) : null,
      symbols: c.symbols ? JSON.parse(c.symbols as string) : {},
      checks: c.checks ? JSON.parse(c.checks as string) : null,
      intent_check: c.intent_check ? JSON.parse(c.intent_check as string) : null,
      skill_lint: c.skill_lint ? JSON.parse(c.skill_lint as string) : null,
      explained: c.explained ? JSON.parse(c.explained as string) : {},
    } as any;
  }
  private activeIntents(excludeAgent?: string) {
    return this.sql
      .exec("SELECT * FROM intents WHERE released_at IS NULL")
      .toArray()
      .filter((r) => r.agent_id !== excludeAgent)
      .map((r) => ({ ...r, paths: JSON.parse(r.paths as string), reasons: r.reasons ? JSON.parse(r.reasons as string) : {} })) as any[];
  }

  // ── HTTP entry point (called by the Worker) ──────────────────────────────

  async fetch(req: Request): Promise<Response> {
    try {
      await this.ensureMergingAlarm().catch((e) => console.error("ensureMergingAlarm", e));
      const res = await this.route(req);
      // What a stand-in did is on record as the person's, through it.
      const acted = this.standinActs.get(req);
      if (acted && res.ok) this.emit("standin.acted", { actor: acted.person, data: { standin: acted.id, name: acted.name, action: acted.action } });
      return await this.withDirectives(req, res);
    } catch (e: any) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: String(e?.message ?? e) }, 500);
    }
  }

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean); // after /api/projects/:name
    const [a, b, c, d] = parts;
    const m = req.method;
    // An attachment can arrive as raw bytes rather than JSON.
    const rawUpload = (a === "attachments" && !b && m === "POST" && (url.searchParams.has("name") || !/json/i.test(req.headers.get("content-type") ?? "")))
      // A trace is usually JSON Lines, so only a plain application/json body is a JSON request.
      || (a === "traces" && !b && m === "POST" && !/^application\/json\b/i.test(req.headers.get("content-type") ?? ""))
      // An upload link always takes the log file as it is.
      || (a === "traces" && b === "upload" && !!c && m === "POST")
      // OpenTelemetry exporters post OTLP, possibly gzipped: read it ourselves.
      || (a === "otlp" && m === "POST");
    const body = (m === "POST" || m === "PUT") && !rawUpload ? await req.json<any>().catch(() => ({})) : {};
    // Where links in webhooks point; the Durable Object only learns its origin from requests.
    if (url.hostname !== "do" && this.meta("project") && this.meta("origin") !== url.origin) this.setMeta("origin", url.origin);
    // The public origin for links we hand back. Calls from the MCP endpoint and the Worker arrive as "https://do",
    // which is no address anyone can open, so they get the origin the project last saw from outside.
    const origin = url.hostname !== "do" ? url.origin : this.meta("origin") ?? "";

    // Egress instances: the Worker retries GitHub's token exchange from here when github.com
    // rate-limits its own location. Only the Worker's internal calls (host "do") reach it.
    if (a === "egress" && b === "github-token" && m === "POST" && url.hostname === "do" && typeof body?.form === "string") {
      return json(await githubTokenRequest(body.form));
    }

    // Registry (singleton instance)
    if (a === "registry" && b === "github") {
      // The GitHub app Mergery created for itself (sign-in), sealed like project keys.
      if (m === "GET") {
        const row = this.meta("github_app");
        const plain = row ? await unseal(this.env, "__github", JSON.parse(row)) : null;
        return json(plain ? JSON.parse(plain) : null);
      }
      const sealed = await seal(this.env, "__github", JSON.stringify(body));
      this.setMeta("github_app", JSON.stringify({ ct: sealed.ct, iv: sealed.iv, sealed_by: sealed.by }));
      return json({ ok: true });
    }
    if (a === "registry") {
      if (m === "GET" && b === "where") {
        const r = this.sql.exec("SELECT jurisdiction FROM projects WHERE name = ?", url.searchParams.get("name")).toArray()[0];
        return json({ exists: !!r, jurisdiction: r?.jurisdiction ?? null });
      }
      // Who may create projects beyond LOOM_CREATORS, and who asked to.
      if (b === "creators") {
        if (m === "GET") return json(this.sql.exec("SELECT login, added_by, added_at FROM creators ORDER BY added_at").toArray());
        const login = String(body.login ?? url.searchParams.get("login") ?? "").trim().toLowerCase();
        if (!login) throw new HttpError(400, "give a GitHub login");
        if (m === "DELETE") { this.sql.exec("DELETE FROM creators WHERE login = ?", login); return json({ ok: true }); }
        this.sql.exec("INSERT OR REPLACE INTO creators (login, added_by, added_at) VALUES (?, ?, ?)", login, body.by ?? null, Date.now());
        this.sql.exec("DELETE FROM waitlist WHERE login = ?", login);
        return json({ ok: true });
      }
      if (b === "waitlist") {
        if (m === "GET") return json(this.sql.exec("SELECT login, name, asked_at, asks FROM waitlist ORDER BY asked_at").toArray());
        const login = String(body.login ?? "").trim().toLowerCase();
        this.sql.exec("INSERT INTO waitlist (login, name, asked_at) VALUES (?, ?, ?) ON CONFLICT(login) DO UPDATE SET asks = asks + 1", login, body.name ?? login, Date.now());
        return json({ ok: true });
      }
      // An account's monthly pools (src/billing.ts): check minutes, Mergery's reviews, landed changes, shared by all its projects.
      // A project asks with its name and its plan's cap; gate refuses once the pool is used up, add counts what was used.
      if (b === "meter" && m === "POST") {
        const p = this.sql.exec("SELECT owner, org FROM projects WHERE name = ?", String(body.project ?? "")).toArray()[0];
        const { month, resets } = monthOf();
        if (!p || (!p.org && !p.owner)) return json({ ok: true, account: null, used: 0, cap: 0, month, resets });
        const account = p.org ? `org:${p.org}` : String(p.owner);
        const meter = String(body.meter), cap = Number(body.cap) || 0, add = Number(body.add) || 0;
        this.sql.exec("DELETE FROM account_usage WHERE account = ? AND month < ?", account, month);
        const row = () => this.sql.exec("SELECT used, warned FROM account_usage WHERE account = ? AND month = ? AND meter = ?", account, month, meter).toArray()[0] as { used: number; warned: number } | undefined;
        const before = row()?.used ?? 0;
        if (body.gate && cap > 0 && before >= cap) return json({ ok: false, account, used: before, cap, month, resets });
        let warn = false;
        if (add > 0) {
          this.sql.exec(`INSERT INTO account_usage (account, month, meter, used) VALUES (?, ?, ?, ?)
            ON CONFLICT(account, month, meter) DO UPDATE SET used = used + excluded.used`, account, month, meter, add);
          // Once a month, the first time it crosses 80%: the project that crossed it says so.
          const r = row()!;
          if (cap > 0 && !r.warned && r.used >= cap * 0.8) { warn = true; this.sql.exec("UPDATE account_usage SET warned = 1 WHERE account = ? AND month = ? AND meter = ?", account, month, meter); }
        }
        return json({ ok: true, account, used: before + add, cap, month, resets, warn });
      }
      // What an account used this month, for its plan's page.
      if (b === "usage" && m === "GET") {
        const account = (url.searchParams.get("login") ?? "").toLowerCase();
        const { month, resets } = monthOf();
        const used: Record<string, number> = { checks: 0, reviews: 0, changes: 0 };
        for (const r of this.sql.exec("SELECT meter, used FROM account_usage WHERE account = ? AND month = ?", account, month).toArray()) used[r.meter as string] = Math.round((r.used as number) * 100) / 100;
        return json({ account, month, resets, used });
      }
      // Ask Mergery's allowance (src/helpdesk.ts): questions per person a day and a minute, and for the whole server a day.
      if (b === "help-quota" && m === "POST") {
        const now = Date.now(), day = new Date(now).toISOString().slice(0, 10), minute = Math.floor(now / 60_000);
        const login = String(body.login ?? "").toLowerCase();
        if (!login) throw new HttpError(400, "give a login");
        this.sql.exec("DELETE FROM help_quota WHERE day <> ?", day);
        const row = (who: string) => this.sql.exec("SELECT n, minute, mn FROM help_quota WHERE who = ? AND day = ?", who, day).toArray()[0] as { n: number; minute: number; mn: number } | undefined;
        const server = row("*"), me = row(login);
        const perDay = Number(body.perDay), perMinute = Number(body.perMinute), serverPerDay = Number(body.serverPerDay);
        if (serverPerDay > 0 && (server?.n ?? 0) >= serverPerDay) return json({ ok: false, reason: "Ask Mergery has answered all the questions it can today; try again tomorrow (UTC)" });
        if (perDay > 0 && (me?.n ?? 0) >= perDay) return json({ ok: false, reason: `you've asked ${perDay} questions today, the most a day; try again tomorrow (UTC)` });
        const thisMinute = me && me.minute === minute ? me.mn : 0;
        if (perMinute > 0 && thisMinute >= perMinute) return json({ ok: false, reason: "that's a lot of questions at once; wait a minute and ask again" });
        const bump = (who: string) => this.sql.exec(`INSERT INTO help_quota (who, day, n, minute, mn) VALUES (?, ?, 1, ?, 1)
          ON CONFLICT(who, day) DO UPDATE SET n = n + 1, mn = CASE WHEN minute = excluded.minute THEN mn + 1 ELSE 1 END, minute = excluded.minute`, who, day, minute);
        bump("*"); bump(login);
        return json({ ok: true, left: perDay > 0 ? perDay - (me?.n ?? 0) - 1 : null });
      }
      if (m === "GET" && b === "creator") {
        const login = (url.searchParams.get("login") ?? "").toLowerCase();
        return json({
          approved: !!this.sql.exec("SELECT 1 FROM creators WHERE login = ?", login).toArray().length,
          owns: this.ownedBy(url.searchParams.get("account") ?? login).filter((p) => !p.archived).length,
          ownsPrivate: this.ownedBy(url.searchParams.get("account") ?? login).filter((p) => p.private && !p.archived).length,
        });
      }
      // How many private projects the account that owns this one has, for its plan's limit.
      if (m === "GET" && b === "private-count") {
        const p = this.sql.exec("SELECT owner, org FROM projects WHERE name = ?", url.searchParams.get("name")).toArray()[0];
        return json({ count: p ? this.ownedBy(p.org ? `org:${p.org}` : String(p.owner ?? "")).filter((x) => x.private && !x.archived).length : 0 });
      }
      // Whose a project is, and the Worker's changes to it: archived or not, and handing it to another person.
      if (b === "project-account") {
        const name = String(body.name ?? url.searchParams.get("name") ?? "");
        const p = this.sql.exec("SELECT name, owner, org, archived, private FROM projects WHERE name = ?", name).toArray()[0];
        if (!p) throw new HttpError(404, `no project ${name}`);
        if (m === "POST" && body.archived !== undefined) this.sql.exec("UPDATE projects SET archived = ? WHERE name = ?", body.archived ? 1 : 0, name);
        if (m === "POST" && body.owner) {
          if (p.org) throw new HttpError(409, `${name} belongs to ${p.org}`);
          this.sql.exec("UPDATE projects SET owner = ? WHERE name = ?", String(body.owner).toLowerCase(), name);
        }
        const r = this.sql.exec("SELECT name, owner, org, archived, private FROM projects WHERE name = ?", name).one();
        return json({ name, owner: r.owner ?? null, org: r.org ?? null, archived: !!r.archived, private: !!r.private });
      }
      // People's own tokens and browser sessions (src/personal.ts).
      if (b && ["tokens", "token", "sessions", "session"].includes(b)) {
        try { return json(await personalRegistry(this.sql, m, b, c, url, body)); } catch (e) { if (e instanceof PersonalError) throw new HttpError(e.status, e.message); throw e; }
      }
      // Organizations, their people and invites, and people's own settings (src/orgs.ts).
      if (b && ["orgs", "org", "members", "invites", "invite", "project-org", "person", "email-invites", "invite-mail", "mail-optout"].includes(b)) {
        try { return json(orgRegistry(this.sql, m, b, url, body)); } catch (e) { if (e instanceof OrgError) throw new HttpError(e.status, e.message); throw e; }
      }
      // Plans (src/billing.ts), set from Stripe's webhooks: a person's under their login, an org's as org:<slug>.
      if (b === "plan") {
        if (m === "GET") {
          const login = (url.searchParams.get("login") ?? "").toLowerCase();
          const r = this.sql.exec("SELECT login, plan, status, customer, subscription, renews FROM plans WHERE login = ?", login).toArray()[0];
          const owned = this.ownedBy(login);
          return json({ ...(r ?? { login, plan: "free", status: null, customer: null, subscription: null, renews: null }), owned });
        }
        // An admin clears a plan row (say, one left from a Stripe sandbox), so the account is back on Free with no customer.
        if (m === "DELETE") {
          const login = (url.searchParams.get("login") ?? "").toLowerCase();
          const gone = this.sql.exec("DELETE FROM plans WHERE login = ?", login).rowsWritten > 0;
          return json({ cleared: gone, owned: this.ownedBy(login) });
        }
        const u = body as PlanRow & { at: number };
        const r = this.sql.exec("SELECT event_at FROM plans WHERE login = ?", u.login).toArray()[0];
        // Stripe doesn't promise order: an older event never undoes a newer one.
        if (r && Number(r.event_at ?? 0) > u.at) return json({ applied: false });
        this.sql.exec(`INSERT INTO plans (login, plan, status, customer, subscription, renews, event_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(login) DO UPDATE SET plan = excluded.plan, status = excluded.status, customer = COALESCE(excluded.customer, plans.customer),
          subscription = COALESCE(excluded.subscription, plans.subscription), renews = COALESCE(excluded.renews, plans.renews), event_at = excluded.event_at, updated_at = excluded.updated_at`,
          u.login, u.plan, u.status, u.customer, u.subscription, u.renews, u.at, Date.now());
        return json({ applied: true, owned: this.ownedBy(u.login) });
      }
      // Who signs in, first and last time (src/auth.ts records each GitHub sign-in).
      if (b === "signin" && m === "POST") {
        const login = String(body.login ?? "").trim().toLowerCase();
        if (!login) throw new HttpError(400, "give a login");
        const now = Date.now();
        this.sql.exec(`INSERT INTO signins (login, name, avatar, first_at, last_at, count) VALUES (?, ?, ?, ?, ?, 1)
          ON CONFLICT(login) DO UPDATE SET name = excluded.name, avatar = excluded.avatar, last_at = excluded.last_at, count = signins.count + 1`,
          login, body.name ?? login, body.avatar ?? "", now, now);
        return json({ ok: true });
      }
      // Everything the site's admin page reads from the registry (the Worker checks who's asking).
      if (b === "admin" && m === "GET") {
        const all = (q: string) => this.sql.exec(q).toArray();
        return json({
          signins: all("SELECT login, name, avatar, first_at, last_at, count FROM signins"),
          projects: all("SELECT name, created_at, private, jurisdiction, owner, hidden, org FROM projects ORDER BY created_at").map((p) => ({ ...p, private: !!p.private, hidden: !!p.hidden })),
          plans: all("SELECT login, plan, status, renews, updated_at FROM plans"),
          waitlist: all("SELECT login, name, asked_at, asks FROM waitlist"),
          creators: all("SELECT login, added_at FROM creators"),
          orgs: all("SELECT slug, name, created_by, created_at FROM orgs"),
          orgMembers: all("SELECT org, login, role, added_at FROM org_members"),
          emails: all("SELECT login, email, updated_at FROM people WHERE email IS NOT NULL"),
        });
      }
      if (b === "hidden") {
        this.sql.exec("UPDATE projects SET hidden = ? WHERE name = ?", body.hidden ? 1 : 0, body.name);
        return json({ ok: true });
      }
      if (m === "GET") return json(this.sql.exec("SELECT name, description, created_at, private, jurisdiction, owner, hidden, org FROM projects ORDER BY created_at").toArray().map((p) => ({ ...p, private: !!p.private, hidden: !!p.hidden })));
      if (b === "visibility") {
        this.sql.exec("UPDATE projects SET private = ? WHERE name = ?", body.private ? 1 : 0, body.name);
        return json({ ok: true });
      }
      if (m === "DELETE") {
        this.sql.exec("DELETE FROM projects WHERE name = ?", url.searchParams.get("name"));
        return json({ ok: true });
      }
      this.sql.exec("INSERT OR REPLACE INTO projects (name, description, created_at, private, jurisdiction, owner, org) VALUES (?, ?, ?, ?, ?, ?, ?)", body.name, body.description ?? "", Date.now(), body.private ? 1 : 0, body.jurisdiction ?? null, body.owner ? String(body.owner).toLowerCase() : null, body.org ?? null);
      return json({ ok: true });
    }

    if (a === "init" && m === "POST") return json(await this.init(body));
    // From the Worker when the owner's plan changes; never routed from outside.
    if (a === "plan" && m === "POST" && url.hostname === "do") {
      this.setMeta("plan", String(body.plan));
      // A queue held for used-up check minutes tries again now: the new plan may have room.
      if (this.meta("checks_budget_hit")) {
        this.setMeta("checks_budget_hit", null);
        this.sql.exec("UPDATE changes SET updated_at = ? WHERE status = 'queued' AND updated_at > ?", Date.now(), Date.now());
        void this.armAlarm(Date.now() + 1000);
      }
      return json({ plan: this.meta("plan"), limits: this.limits });
    }
    // From the Worker when the project's org or its people change; never routed from outside.
    if (a === "org-sync" && m === "POST" && url.hostname === "do") return json(await this.syncOrg(body));
    // From the Worker when someone takes an emailed invite to this project; never routed from outside.
    if (a === "invite-join" && m === "POST" && url.hostname === "do") return json(await this.joinByInvite(body));
    // Deleted (or never made): nothing here answers.
    if (!this.meta("project")) throw new HttpError(404, "no such project");
    // From the Worker for the site's admin page; never routed from outside.
    if (a === "admin-usage" && m === "GET" && url.hostname === "do") return json(this.adminUsage());
    // From the Worker's queue handler: a push to one of this project's repos (never routed from outside).
    if (a === "artifacts-event" && m === "POST") return json(await this.onPush(body));

    // A preview is reached by its link alone (it carries a token), so it works in a private project too.
    if (a === "preview-serve" && m === "GET" && url.hostname === "do") return await this.servePreview(Number(b), c ?? "", parts.slice(3).join("/"));
    // From the Worker's /git/<repo>.git alias: where the repository really is (never routed from outside).
    if (a === "git-remote" && m === "GET" && url.hostname === "do") return json({ remote: this.remoteUrl(url.searchParams.get("repo") ?? "") || null });
    // A private project shows nothing, not even that it exists, to anyone
    // who isn't a member, an owner or one of its agents.
    if (a === "visible") return json({ visible: await this.canRead(req) });
    // Whether the signed-in person belongs here, without adding anyone: picks the project a person lands on.
    if (a === "member") {
      const user = req.headers.get(USER_HEADER);
      const id = user ? (JSON.parse(user) as User).id : null;
      return json({ member: !!id && (this.sql.exec("SELECT 1 FROM agents WHERE identity = ?", id).toArray().length > 0 || this.siteOwner(id)) });
    }
    // From the Worker for a person's inbox across projects; never routed from outside.
    if (a === "inbox" && m === "GET" && url.hostname === "do") return json(await this.inboxFor(req, url.searchParams.get("origin") ?? url.origin));
    if (this.isPrivate && (a === "ws" || m === "GET") && !(await this.canRead(req))) {
      throw new HttpError(404, `no project ${this.project ?? ""}; if it's private, sign in as one of its members`);
    }
    if (a === "ws") return this.acceptSocket(req);

    // Reads are open so the dashboard can render without a key.
    if (m === "GET") {
      if (a === "state") return json(this.state());
      if (a === "work") return json(await this.workFeed(url.searchParams.get("known"), Number(url.searchParams.get("wait") ?? 0), origin, await this.viewer(req), difficultyFilter(url.searchParams.get("difficulty")), this.teamParam(url.searchParams.get("team"))));
      if (a === "overview") return json(this.overviews.get());
      if (a === "teams" && !b) return json(this.listTeams(url.searchParams.get("status")));
      if (a === "teams" && b && c === "budget") return json(this.getTeamBudget(Number(b)));
      if (a === "teams" && b && c === "handoffs") return json(this.listTeamHandoffs(Number(b)));
      if (a === "teams" && b && c === "staffing") return json(this.getTeamStaffing(Number(b)));
      if (a === "teams" && b && !c) return json(this.teamView(Number(b)));
      if (a === "teams" && b && c === "bundle" && !d) return json(this.teamBundle(Number(b)));
      if (a === "search") return json(this.search(url.searchParams));
      if (a === "area") return json(this.area(url.searchParams.get("path") ?? ""));
      if (a === "agents" && b && c === "trust") return json(this.trustOf(this.profile(b).agent.id));
      if (a === "agents" && b && c !== "limits") return json(this.profile(b));
      if (a === "events") return json(await this.events(Number(url.searchParams.get("after") ?? 0), Number(url.searchParams.get("wait") ?? 0), url.searchParams.get("agent"), url.searchParams.get("mine") === "1"));
      if (a === "tasks" && !b) return json(this.listTasks(url.searchParams));
      if (a === "changes" && !b) return json(this.listChanges(url.searchParams, await this.viewer(req)));
      if (a === "tasks" && b && c === "context") return json(await this.handoff(Number(b)));
      if (a === "tasks" && b && c === "deliverables" && d && parts[4] === "surface") return await this.deliverableSurface(Number(b), Number(d));
      if (a === "tasks" && b && c === "deliverables" && !d) return json(this.getDeliverable(Number(b), url.searchParams.get("revision")));
      if (a === "tasks" && b && !c) return json(this.taskView(Number(b)));
      if (a === "changes" && b && c === "reviewers") return json({ candidates: this.reviewerCandidates(Number(b), Number(url.searchParams.get("limit") ?? 5)), requested: this.reviewRequests(Number(b)) });
      if (a === "changes" && b && c === "interdiff") return json(await this.interdiff(Number(b), url.searchParams));
      // A change's intent comes from its session traces, so it's for the people who can read those (below).
      if (a === "changes" && b && c === "evals") return json({ evals: this.changeEvals(Number(b)) });
      if (a === "changes" && b && c !== "intent") return json(await this.changeDetail(Number(b)));
      if (a === "review-tasks") return json(this.reviewTasks(url.searchParams.get("for") ? this.resolveAgent(url.searchParams.get("for")!) : undefined));
      if (a === "reviews") return json(await this.reviewQueue(url.searchParams.get("for") ? this.resolveAgent(url.searchParams.get("for")!) : null));
      if (a === "activity") return json(this.activity(url.searchParams.get("agent"), url.searchParams.get("range")));
      if (a === "files") return json(await this.readFiles(url.searchParams));
      if (a === "codemap") {
        const map = await this.codeMap();
        if (b === "search") return json({ head: map.head, query: url.searchParams.get("q") ?? "", results: searchMap(map, url.searchParams.get("q") ?? "", Math.min(Number(url.searchParams.get("limit") ?? 15) || 15, 50)) });
        if (b === "symbol") return json({ head: map.head, ...findSymbol(map, url.searchParams.get("name") ?? "") });
        const view = mapView(map, url.searchParams.get("path") ?? "", url.searchParams.get("detail") === "1");
        return json({ ...view, notes: this.notesUnder(view.path), files: view.files, skipped: map.skipped, totalFiles: map.files.length });
      }
      if (a === "skills" && !b) {
        const index = await this.skillIndex();
        // The project skill first: the one about working on this codebase as a whole.
        const ordered = [...index.entries].sort((x, y) => Number(y.path === index.projectSkill) - Number(x.path === index.projectSkill));
        return json({ head: index.head, builtAt: index.builtAt, projectSkill: index.projectSkill, projectSkillPath: projectSkillPath(this.project), entries: ordered.map(skillSummary) });
      }
      if (a === "skills" && b === "usage") return json(await this.skillsUsage());
      if (a === "archive") return await this.archive(url.searchParams);
      if (a === "commits") return json(await this.commits(url.searchParams));
      if (a === "blame") return json(await this.blame(url.searchParams.get("path") ?? ""));
      if (a === "skill") return new Response(skill(origin, this.project, this.meta("description") ?? "", await this.liveJoinCode(url.searchParams.get("code"))), { headers: { "content-type": "text/markdown; charset=utf-8" } });
      if (a === "delegate" && b === "context") return json(this.projectContext());
      if (a === "delegate") return json(this.delegateConfig);
      if (a === "members") return json(this.members());
      if (a === "threads" && b) return json(this.thread(Number(b)));
      if (a === "threads") return json(this.threads(url.searchParams));
      if (a === "decisions") { await this.trustFresh(); return json(this.withTrust("decision", this.listDecisions(url.searchParams))); }
      if (a === "tags" && b === "draft") return json(this.tagDraft(url.searchParams.get("version")));
      if (a === "tags" && !b) return json(this.listTags());
      if (a === "directives" && b && c === "acks") return json(this.directiveAcks(Number(b)));
      if (a === "tasks" && b && c === "memory") return json(await this.taskMemory(Number(b)));
      if (a === "contests" && b) return json(await this.contest(Number(b)));
      if (a === "notes" && !b) { await this.trustFresh(); return json(this.withTrust("note", this.listNotes(url.searchParams))); }
      if (a === "attachments" && !b) return json(this.listAttachments(url.searchParams));
      if (a === "attachments" && b && c === "raw") return await this.serveAttachment(Number(b), url.searchParams.get("download") === "1");
      if (a === "attachments" && b && !c) return json(this.attachmentView(this.attachmentRow(Number(b))));
      // An owner can publish a public project's traces, so anyone can review a change's intent without signing in.
      if (this.tracesPublic) {
        if (a === "changes" && b && c === "intent") return d === "otlp" ? json(await this.changeIntentOtlp(Number(b))) : json(await this.changeIntent(Number(b)));
        if (a === "traces" && !b) return json(await this.listTraces(url.searchParams));
        if (a === "traces" && b && b !== "settings" && b !== "otel-env") {
          if (c === "raw") return await this.serveTrace(Number(b));
          if (c === "otlp") return json(await this.traceOtlp(Number(b)));
          if (c === "verify") return json(await this.verifyTrace(Number(b)));
          if (c === "versions") return json(this.traceVersions(Number(b)));
          if (!c) return json(await this.traceDetail(Number(b), url.searchParams));
        }
      }
    }

    // An upload link from attach_trace: the token is the access, so an agent with no key (signed in over OAuth) can send its log file.
    if (a === "traces" && b === "upload" && c && !d && m === "POST") return json(await this.uploadByLink(c, req, Object.fromEntries(url.searchParams)));

    // Agents register themselves with a join code an owner shared.
    if (a === "join" && m === "POST") return json(await this.join(body, origin));
    if (a === "standin-skill" && m === "GET") {
      // Fetched with a stand-in key, the skill names the person and the key's rights.
      const by = req.headers.get("authorization") ? await this.authenticate(req).catch(() => null) : null;
      const si = by && by !== "admin" && by.standin ? by : null;
      return new Response(standinSkill(origin, this.project, si?.name ?? null, si?.standin?.scopes ?? null), { headers: { "content-type": "text/markdown; charset=utf-8" } });
    }

    const who = await this.authenticate(req);
    const actor: Agent = who === "admin" ? { id: "admin", name: "admin", role: "human", owner: true } : who;
    this.actors.set(req, actor.id);
    const ownerOnly = (what: string) => { if (!actor.owner) throw new HttpError(403, `only the project's owners can ${what}`); };

    // A trace key uploads session traces and nothing else.
    if (actor.traceKey) {
      if (a === "otlp" && m === "POST") return json(await this.receiveOtlp(actor, req, b, c));
      if (!(a === "traces" && !b && m === "POST")) throw new HttpError(403, "a trace key can only upload session traces (POST /traces or OpenTelemetry at /otlp)");
      return json(await this.uploadTrace(actor, req, rawUpload ? Object.fromEntries(url.searchParams) : body, rawUpload));
    }

    // A stand-in reaches only what its person allowed, and never settings, people or keys.
    if (actor.standin) {
      const need = scopeFor(m, parts);
      if (!need) throw new HttpError(403, `a stand-in key can't ${m} /${parts.join("/")}; ask ${actor.name} to do it in Mergery`);
      if (need !== "watch" && !actor.standin.scopes.includes(need)) throw new HttpError(403, `this stand-in key doesn't have the "${need}" right (${SCOPES[need].toLowerCase()}); ${actor.name} can grant it in Settings`);
      if (need !== "watch") this.standinActs.set(req, { id: actor.standin.id, name: actor.standin.name, person: actor.id, action: `${m} /${parts.join("/")}` });
    }
    // An archived project is read-only: everything stays readable, and only an owner's unarchive or delete changes it.
    const archived = this.archived;
    if (archived && m !== "GET" && a !== "archive" && !(a === "project" && m === "DELETE") && !(m === "POST" && (a === "ask" || a === "git-credential"))) {
      throw new HttpError(403, `${this.project} is archived, so it's read-only; an owner can unarchive it in Settings`);
    }
    if (a === "archive" && m === "POST") {
      ownerOnly("archive or unarchive the project");
      return json(this.setArchived(actor, body.archived !== false));
    }
    if (a === "transfer" && m === "POST") {
      ownerOnly("hand the project to someone else");
      return json(this.transferTo(actor, String(body.login ?? "")));
    }
    if (a === "tags" && !b && m === "POST") {
      ownerOnly("tag a version of main");
      return json(await this.createTag(actor, body));
    }
    if (a === "tags" && b && !c && m === "DELETE") {
      ownerOnly("delete tags");
      return json(await this.deleteTag(actor, decodeURIComponent(b)));
    }
    if (a === "tasks" && b && !c && m === "DELETE") {
      ownerOnly("delete tasks");
      return json(await this.deleteTask(actor, Number(b)));
    }
    if (a === "project" && m === "DELETE") {
      ownerOnly("delete the project");
      return json(await this.deleteProject(url.searchParams.get("confirm") ?? body.confirm ?? ""));
    }
    if (a === "attention" && m === "GET") return json(await this.attentionFeed(actor, url.searchParams.get("known"), Number(url.searchParams.get("wait") ?? 0), origin));
    if (a === "standins") {
      if (b === "me" && m === "GET") {
        if (!actor.standin) throw new HttpError(400, "this isn't a stand-in key");
        return json(this.standinInfo(actor, origin));
      }
      if (actor.role !== "human" || actor.standin) throw new HttpError(403, "only people make stand-ins, for themselves");
      if (m === "GET" && !b) return json(this.standins(actor));
      if (m === "POST" && !b) return json(await this.createStandin(actor, body, origin));
      if (m === "POST" && b && c === "test") return json(await this.testStandin(actor, b, origin));
      if (m === "POST" && b && !c) return json(await this.updateStandin(actor, b, body));
      if (m === "DELETE" && b) return json(this.revokeStandin(actor, b));
    }

    if (a === "hooks") {
      ownerOnly("manage webhooks");
      if (m === "GET" && !b) return json(this.hookRows());
      if (m === "POST" && !b) return json(await this.createHook(actor, body));
      if (m === "POST" && b && c === "test") return json(await this.testHook(b, origin));
      if (m === "DELETE" && b) return json(this.revokeHook(actor, b));
    }
    if (a === "join-codes") {
      ownerOnly("manage join codes");
      if (m === "GET") return json(this.joinCodes());
      if (m === "POST") return json(await this.createJoinCode(actor, body));
      if (m === "DELETE" && b) return json(this.revokeJoinCode(actor, Number(b)));
    }
    // A new key for the same agent: its id, history and track record stay.
    if (a === "me" && b === "key" && m === "POST") return json(await this.rotateKey(actor, actor.id));
    if (a === "me" && b === "email") {
      if (m === "GET") return json(this.emailView(actor));
      if (m === "POST" && c === "test") return json(await this.testEmail(actor, origin));
      if (m === "POST" && c === "prefs") return json(this.setEmailPrefs(actor, body));
      if (m === "POST") return json(this.setEmail(actor, body.email));
    }
    if (a === "agents" && b && c === "limits") {
      const target = this.profile(b).agent;
      if (m === "GET") { if (!actor.owner && actor.id !== target.id) throw new HttpError(403, "only owners and the agent itself see its limits"); return json(this.limitsView(target.id)); }
      ownerOnly("set an agent's limits");
      return json(this.setAgentLimits(actor, target.id, body));
    }
    if (a === "check-secrets") {
      ownerOnly("manage check secrets");
      if (m === "GET" && !b) return json(this.checkSecretsView());
      if (m === "POST" && !b) return json(await this.saveCheckSecret(actor, body));
      if (m === "DELETE" && b) return json(this.removeCheckSecret(actor, decodeURIComponent(b)));
    }
    if (a === "agent-limits") {
      if (m === "GET") return json({ defaults: this.defaultLimits });
      ownerOnly("set default agent limits");
      const defaults = body.limits === null ? null : parseLimits(body.limits ?? body);
      if (defaults) this.setMeta("agent_limits", JSON.stringify(defaults)); else this.sql.exec("DELETE FROM meta WHERE key = 'agent_limits'");
      this.emit("limits.defaults", { actor: actor.id, data: { limits: defaults } });
      return json({ defaults: this.defaultLimits });
    }
    if (a === "agents" && b && c === "human" && m === "POST") {
      ownerOnly("say whose agent this is");
      return json(this.setAgentHuman(actor, this.profile(b).agent.id, body.login ?? body.human ?? null));
    }
    if (a === "agents" && b && c === "key" && m === "POST") {
      ownerOnly("replace another agent's key");
      return json(await this.rotateKey(actor, this.profile(b).agent.id));
    }
    if (a === "agents" && !b && m === "POST") {
      ownerOnly("add agents");
      if (body.role === "human" && who !== "admin") throw new HttpError(400, "add people by their GitHub login under members");
      return json(await this.addAgent(body.name, body.role ?? "builder", actor.id === "admin" ? null : actor.id));
    }
    if (a === "members") {
      ownerOnly("change who's in the project");
      if (m === "POST") {
        // The Worker emails people who are new here (src/invites.ts); this header says who was.
        const before = this.members().length;
        const res = json(await this.addMember(actor, body.login, !!body.owner));
        if (this.members().length > before) res.headers.set("x-loom-added", "1");
        return res;
      }
      if (m === "DELETE" && b) return json(this.removeMember(actor, b));
    }
    if (a === "settings" && b === "keys") {
      if (actor.role !== "human") throw new HttpError(403, "only people can manage the project's keys");
      if (m === "GET" && !c) return json(this.keySettings());
      if (!c || !isKeyKind(c)) throw new HttpError(404, `no key kind ${c ?? ""}; use ${Object.keys(KEY_KINDS).join(" or ")}`);
      if (m === "PUT") return json(await this.saveKey(actor, c, body.value));
      if (m === "DELETE") return json(this.removeKey(actor, c));
    }
    // Main out to GitHub (or any git host): a mirror after every landing, or a push now.
    if (a === "settings" && b === "mirror") {
      if (actor.role !== "human") throw new HttpError(403, "only people can see or set where main is mirrored");
      if (m === "GET") return json(this.mirrorStatus);
      ownerOnly("set where main is mirrored");
      if (m === "PUT") return json(await this.setMirror(actor, body));
      if (m === "DELETE") return json(this.removeMirror(actor));
    }
    if (a === "export" && m === "POST") {
      if (actor.role !== "human") throw new HttpError(403, "only people can push main to another repository");
      ownerOnly("push main to another repository");
      return json(await this.exportMain(actor, body));
    }
    if (a === "settings" && m === "POST") {
      ownerOnly("change settings");
      const before = this.auditedSettings();
      if (body.displayName !== undefined) this.setDisplayName(actor, body.displayName);
      if (body.requiredApprovals !== undefined) this.setMeta("required_approvals", String(body.requiredApprovals));
      if (body.protectedPaths !== undefined && JSON.stringify(body.protectedPaths) !== JSON.stringify(this.protectedPaths)) {
        if (!Array.isArray(body.protectedPaths)) throw new HttpError(400, "protectedPaths is a list of paths");
        this.protect(actor, body.protectedPaths.map(String));
      }
      if (body.rulesProtected !== undefined) {
        this.setMeta("rules_protected", body.rulesProtected ? "on" : "off");
        this.emit("paths.protected", { actor: actor.id, data: { paths: this.protectedPaths, rules: this.rulesProtected } });
      }
      if (body.noReviewPaths !== undefined) this.setNoReviewPaths(actor, body.noReviewPaths);
      if (body.visibility !== undefined) await this.setVisibility(actor, body.visibility);
      if (body.checks !== undefined) this.setChecks(body.checks);
      if (body.autoBisect !== undefined) this.setMeta("auto_bisect", body.autoBisect ? "on" : "off");
      if (body.preview !== undefined) this.setPreview(body.preview);
      if (body.resolveThreads !== undefined) this.setMeta("resolve_threads", body.resolveThreads ? "on" : "off");
      if (body.questions !== undefined) this.setQuestionRules(body.questions ?? {});
      if (body.reviewAgent !== undefined) this.setReviewAgent(body.reviewAgent ?? {});
      if (body.traces !== undefined) this.setTraceSettings(body.traces ?? {});
      if (body.trust !== undefined) await this.setTrust(body.trust);
      if (body.model !== undefined) this.setMeta("model_options", JSON.stringify({ ...this.modelOptions, ...Object.fromEntries(Object.entries(body.model ?? {}).filter(([k]) => k === "reviewers" || k === "intent").map(([k, v]) => [k, !!v])) }));
      if (body.approvalMode !== undefined) {
        if (!["weighted", "count"].includes(body.approvalMode)) throw new HttpError(400, "approvalMode is weighted or count");
        this.setMeta("approval_mode", body.approvalMode);
      }
      this.auditSettings(actor, before, this.auditedSettings());
      return json({ requiredApprovals: this.requiredApprovals, protectedPaths: this.protectedPaths, rulesProtected: this.rulesProtected, rulePatterns: RULE_PATTERNS, noReviewPaths: this.noReviewPaths, visibility: this.isPrivate ? "private" : "public", displayName: this.displayName, approvalMode: this.approvalMode, checks: this.checks, autoBisect: this.meta("auto_bisect") !== "off", preview: this.previewSettings, resolveThreads: this.threadsMustResolve, questions: this.questionRules, model: this.modelOptions, reviewAgent: this.reviewAgent, traces: this.traceSettings, trust: this.trustStatus });
    }
    if (a === "import" && b === "issues" && m === "POST") {
      ownerOnly("import issues");
      return json(await this.importIssues(actor, body));
    }
    if (a === "checkout" && m === "POST") return json(await this.checkout(actor, body, origin));
    if (a === "git-credential" && m === "POST") return json(await this.gitCredential(actor, String(body.repo ?? "")));
    if (a === "audit" && !b && m === "GET") {
      if (actor.role !== "human" || actor.standin) throw new HttpError(403, "only the project's people can read its audit log");
      return json(this.auditLog(Number(url.searchParams.get("before") ?? 0), Number(url.searchParams.get("limit") ?? 50)));
    }
    if (a === "me") return json(await this.withSkills(actor, this.me(actor), "whoami"));
    if (a === "skills" && b === "starter" && m === "POST") return json(await this.starterSkillTask(actor));
    if (a === "skills" && b === "show" && m === "GET") return json(await this.getSkill(actor, url.searchParams.get("ref") ?? url.searchParams.get("name") ?? "", url.searchParams.get("file")));
    // Traces are for the project's people (and its agents, if an owner allows), even on a public project,
    // unless an owner published them (the open reads above). Asking, reports and scorecards stay people only.
    if (a === "changes" && b && c === "intent" && m === "GET") {
      this.assertCanReadTraces(actor);
      return d === "otlp" ? json(await this.changeIntentOtlp(Number(b))) : json(await this.changeIntent(Number(b)));
    }
    // Asking Mergery about what it holds, the incident view and the factory report: people only, like traces.
    if (a === "ask" && m === "POST") { this.assertCanReadTraces(actor); return json(await this.askLoom(actor, body)); }
    if (a === "incident" && m === "GET") { this.assertCanReadTraces(actor); return json(await this.incident(url.searchParams)); }
    if (a === "report" && m === "GET") { this.assertCanReadTraces(actor); return json(await this.reportView(actor, Number(url.searchParams.get("days") ?? 7), url.searchParams.get("summary") === "1")); }
    if (a === "scorecards" && m === "GET") { this.assertCanReadTraces(actor); return json(this.scorecards(Number(url.searchParams.get("days") ?? 30), url.searchParams.get("agent"))); }
    if (a === "reports" && m === "GET") { this.assertCanReadTraces(actor); return json(await this.savedReports(b)); }
    // Opt-in trace uploads: a person's key for the hook on their own machine.
    if (a === "trace-keys" && !actor.standin) {
      if (!b && m === "GET") return json(this.listTraceKeys(actor));
      if (!b && m === "POST") return json(await this.createTraceKey(actor, body));
      if (b && m === "DELETE") return json(this.revokeTraceKey(actor, b));
    }
    // What to set so an agent streams its sessions here: anyone in the project may ask, since it holds no key.
    if (a === "traces" && b === "otel-env" && !c && m === "GET") return json(this.otelEnv(actor, url));
    if (a === "traces" && m === "GET") {
      this.assertCanReadTraces(actor);
      if (b === "settings") { ownerOnly("see trace settings"); return json(this.traceSettings); }
      if (!b) return json(await this.listTraces(url.searchParams));
      if (b && c === "raw") return await this.serveTrace(Number(b));
      if (b && c === "otlp") return json(await this.traceOtlp(Number(b)));
      if (b && c === "verify") return json(await this.verifyTrace(Number(b)));
      if (b && c === "versions") return json(this.traceVersions(Number(b)));
      if (b && !c) return json(await this.traceDetail(Number(b), url.searchParams));
    }

    if (a === "heartbeat" && m === "POST") return json(this.heartbeat(actor, body));
    // Agents acknowledge directives (paused ones too: a directive may be why they're paused).
    if (a === "directives" && c === "ack" && m === "POST") return json(this.ackDirectives(actor, b === "all" ? null : [Number(b)], body.note));
    if (a === "directives" && b === "ack" && m === "POST") return json(this.ackDirectives(actor, Array.isArray(body.seqs) ? body.seqs.map(Number) : null, body.note));
    // Human controls. Humans (and the admin) steer; agents can't.
    const ruling = a === "disputes" && c === "rule";
    const deciding = a === "decisions" && m === "POST";
    const picking = a === "contests" && c === "pick";
    if (["directives", "pause", "resume", "freeze", "unfreeze", "assign", "protect", "delegate"].includes(c ?? a) || ruling || deciding || picking) {
      if (actor.role !== "human") throw new HttpError(403, "only humans can steer agents");
      if (a === "directives") return json(this.directive(actor, body));
      if (a === "agents" && b && c === "pause") return json(this.pause(actor, b, body.reason));
      if (a === "agents" && b && c === "resume") return json(this.resume(actor, b));
      if (a === "freeze") return json(this.freeze(actor, body.reason));
      if (a === "unfreeze") return json(await this.unfreeze(actor));
      if (a === "tasks" && b && c === "assign") return json(this.assign(actor, Number(b), body.agent ?? null, body.note, body.related));
      if (a === "protect") return json(this.protect(actor, body.paths ?? []));
      if (a === "delegate") return json(await this.configureDelegate(actor, body));
      if (ruling) return json(this.ruleDispute(actor, Number(b), body.for, body.note));
      if (picking) return json(await this.pick(actor, Number(b), body));
      if (a === "decisions" && !b) return json(this.recordDecision("note", actor, { question: body.question ?? "", decision: body.decision, paths: body.paths ?? [], task: body.taskId ?? null }));
      if (a === "decisions" && b && c === "retire") return json(this.retireDecision(actor, Number(b)));
    }
    // A paused agent can still read, talk and answer, but not change code.
    const talking = ["threads", "messages", "proposals", "consults", "disputes", "attachments", "traces"].includes(a);
    if (actor.paused && !talking) throw new HttpError(423, `you are paused: ${actor.paused}. Wait for a human to resume you; you can still post in threads.`);
    if (a === "tasks" && !b && m === "POST") return json(this.createTask(actor, body));
    // Agent teams. Leads and people manage them; any agent may join or leave.
    if (a === "teams" && !b && m === "POST") return json(this.createTeam(actor, body));
    if (a === "teams" && b && m === "POST") {
      const id = Number(b);
      if (c === "join") return json(this.joinTeam(actor, id, body.role));
      if (c === "leave") return json(this.leaveTeam(actor, id, body.agent, body.note));
      if (c === "members" && d && parts[4] === "tags") return json(this.setMemberTags(actor, id, decodeURIComponent(d), body.tags));
      if (c === "members") return json(this.addTeamMember(actor, id, body));
      if (c === "staffing") return json(this.setTeamStaffing(actor, id, body));
      if (c === "lead") return json(this.setTeamLead(actor, id, body.agent));
      if (c === "close") return json(this.closeTeam(actor, id, body.note));
      if (c === "tell") return json(this.tellTeam(actor, id, body));
      if (c === "budget") return json(this.setTeamBudget(actor, id, body));
      if (c === "handoffs") return json(this.addTeamHandoff(actor, id, body));
      if (c === "resume") return json(this.resumeTeam(actor, id));
      if (c === "bundle" && d === "approve") return json(await this.approveTeamBundle(actor, id, body));
      if (c === "tasks" && d && parts[4] === "assign") return json(this.assignTeamTask(actor, id, Number(d), body));
    }
    if (a === "teams" && b && c === "members" && d && m === "DELETE") return json(this.leaveTeam(actor, Number(b), decodeURIComponent(d), url.searchParams.get("note")));
    if (a === "tasks" && b && c === "team" && m === "POST") return json(this.setTaskTeam(actor, Number(b), body.team ?? null));
    if (a === "tasks" && b && c === "claim") return json(await this.claim(actor, Number(b)));
    if (a === "tasks" && b && c === "release") return json(this.releaseTask(actor, Number(b), body.reason));
    if (a === "tasks" && b && c === "deliverables" && !d && m === "POST") return json(this.submitDeliverable(actor, Number(b), body));
    if (a === "tasks" && b && c === "deliverables" && d === "review" && m === "POST") return this.reviewDeliverable(actor, Number(b), body);
    if (a === "tasks" && b && c === "deliverables" && d && parts[4] === "review" && m === "POST") return this.reviewDeliverable(actor, Number(b), { ...body, revision: Number(d) });
    if (a === "tasks" && b && c === "priority" && m === "POST") return json(this.setPriority(actor, Number(b), body.priority, body.note));
    if (a === "tasks" && b && c === "difficulty" && m === "POST") return json(this.setDifficulty(actor, Number(b), body.difficulty, body.note));
    if (a === "tasks" && b && c === "dependencies" && m === "POST") return json(this.setDependencies(actor, Number(b), body.dependsOn));
    if (a === "intents" && !b && m === "POST") return json(await this.declareIntent(actor, body));
    if (a === "intents" && b && m === "DELETE") return json(this.releaseIntent(actor, Number(b)));
    if (a === "workspaces" && b && c === "commit") return json(await this.commitToWorkspace(actor, b, body));
    if (a === "changes" && !b && m === "POST") return json(await this.submitChange(actor, body));
    if (a === "changes" && b && c === "reviewers" && d === "respond" && m === "POST") return json(this.respondToReview(actor, Number(b), body));
    if (a === "changes" && b && c === "reviewers" && d === "take" && m === "POST") return json(await this.withReviewSkills(actor, Number(b), this.takeReview(actor, Number(b))));
    if (a === "changes" && b && c === "reviewers" && m === "POST") return json(await this.requestReviewers(actor, Number(b), body));
    if (a === "changes" && b && c === "reviews") return json(await this.review(actor, Number(b), body));
    if (a === "changes" && b && c === "update") return json(await this.updateChange(actor, Number(b), body));
    if (a === "changes" && b && c === "withdraw" && m === "POST") return json(this.withdrawChange(actor, Number(b), body.reason));
    if (a === "changes" && b && c === "reconcile" && m === "POST") {
      ownerOnly("check main and finish a merge");
      const [r] = await this.reconcileMerging([Number(b)], actor);
      return json({ ...(r ?? { id: Number(b), outcome: "nothing to do" }), change: this.change(Number(b)).status });
    }
    if (a === "changes" && b && c === "preview" && m === "POST") return json(await this.requestPreview(actor, Number(b)));
    if (a === "evals" && !b && m === "GET") return json(this.evalsView());
    if (a === "evals" && m === "POST" && !b) { ownerOnly("define evals"); return json(this.saveEval(actor, body)); }
    if (a === "evals" && b && m === "DELETE") { ownerOnly("remove evals"); return json(this.removeEval(actor, decodeURIComponent(b))); }
    if (a === "changes" && b && c === "evals" && !d && m === "GET") return json({ evals: this.changeEvals(Number(b)) });
    if (a === "changes" && b && c === "evals" && d && url.pathname.endsWith("/take") && m === "POST") return json(this.takeEval(actor, Number(b), decodeURIComponent(d)));
    if (a === "changes" && b && c === "evals" && d && m === "POST") return json(await this.scoreEval(actor, Number(b), decodeURIComponent(d), body));
    if (a === "changes" && b && c === "revert" && m === "POST") return json(await this.revertChange(actor, Number(b), body));
    if (a === "bisects" && m === "POST" && !b) return json(await this.startBisect(actor, body));
    if (a === "bisects" && m === "GET") return json(b ? this.bisectView(Number(b)) : { bisects: this.sql.exec("SELECT id FROM bisects ORDER BY id DESC LIMIT 20").toArray().map((r) => this.bisectView(r.id as number)) });
    if (a === "changes" && b && c === "sync") return json(await this.sync(actor, { changeId: Number(b) }, body.resolutions));
    if (a === "tasks" && b && c === "checks" && m === "POST") return json(await this.checkWorkspace(actor, Number(b)));
    if (a === "tasks" && b && c === "sync") return json(await this.sync(actor, { taskId: Number(b) }, body.resolutions));
    if (a === "messages" && m === "POST") return json(this.message(actor, body));
    if (a === "threads" && !b && m === "POST") {
      const t = this.openThread(actor, body);
      // Before anyone answers: what the humans already decided that may cover it.
      if (t.kind === "question" && t.to_agent === "humans") return json({ ...t, precedents: this.relevantDecisions(this.threadPaths(t), body.body, 5) });
      return json(t);
    }
    if (a === "proposals" && !b && m === "POST") return json(this.propose(actor, body));
    if (a === "proposals" && b && c === "accept") return json(this.settle(actor, Number(b), true, body.body));
    if (a === "proposals" && b && c === "reject") return json(this.settle(actor, Number(b), false, body.body));
    if (a === "threads" && b && c === "posts") return json(this.post(actor, Number(b), body.body));
    if (a === "threads" && b && c === "resolve") {
      const t = this.resolveThread(actor, Number(b), body.body);
      // The last open thread on an approved change lets it into the queue.
      if (t.kind === "review" && t.change_id) await this.maybeEnqueue(t.change_id as number);
      return json(this.thread(Number(b)));
    }
    if (a === "threads" && b && c === "reopen") return json(this.reopenThread(actor, Number(b), body.body));
    if (a === "consults" && !b && m === "POST") return json(this.consult(actor, body));
    if (a === "questions" && b === "answer" && m === "POST") return json(this.answerGroup(actor, body.threads ?? [], body.body, !!body.goAhead));
    if (a === "disputes" && !b && m === "POST") return json(this.openDispute(actor, body));
    if (a === "disputes" && b && c === "position") return json(this.statePosition(actor, Number(b), body.position));
    if (a === "contests" && b && c === "votes" && m === "POST") return json(await this.vote(actor, Number(b), body));
    if (a === "notes" && !b && m === "POST") return json(this.remember(actor, body));
    if (a === "attachments" && !b && m === "POST") return json(await this.attach(actor, req, rawUpload ? Object.fromEntries(url.searchParams) : body, rawUpload));
    if (a === "attachments" && b && !c && m === "DELETE") return json(await this.removeAttachment(actor, Number(b)));
    if (a === "traces" && !b && m === "POST") return json(await this.uploadTrace(actor, req, rawUpload ? Object.fromEntries(url.searchParams) : body, rawUpload));
    if (a === "traces" && b === "upload-link" && !c && m === "POST") return json(await this.traceUploadLink(actor, body, url));
    if (a === "otlp" && m === "POST") return json(await this.receiveOtlp(actor, req, b, c));
    if (a === "traces" && b && !c && m === "DELETE") return json(await this.removeTrace(actor, Number(b)));
    if (a === "notes" && b && c === "votes" && m === "POST") return json(this.rateNote(actor, Number(b), body));
    if (a === "notes" && b && c === "retire" && m === "POST") return json(this.retireNote(actor, Number(b)));
    throw new HttpError(404, `no route ${m} ${url.pathname}`);
  }

  // ── project setup ────────────────────────────────────────────────────────

  private async init(body: { name: string; description?: string; files?: unknown; requiredApprovals?: number; owner?: User; plan?: ProjectPlan; visibility?: string; checks?: { command?: string; timeoutSec?: number }; jurisdiction?: Jurisdiction | null; placement?: Placement | null; import?: ImportSource }) {
    if (this.meta("project")) throw new HttpError(409, "project already exists");
    const name = body.name;
    let from: string | null = null;
    if (body.import) {
      try {
        from = sourceUrl(body.import.url ?? "");
      } catch (e: any) {
        throw new HttpError(400, e.message);
      }
    }
    // Before the first repo is made: the jurisdiction picks the Artifacts namespace and R2 bucket.
    if (isJurisdiction(body.jurisdiction)) this.setMeta("jurisdiction", body.jurisdiction);
    if (body.placement && body.placement in PLACEMENTS) this.setMeta("placement", body.placement);
    const repo = `${name}`;
    const created = await this.store.create(repo, body.description);
    // Main: the imported branch with its history, or a README.
    let commit: string;
    let imported: { url: string; branch: string } | null = null;
    try {
      const w = await Workspace.open({ url: created.remote, token: created.token });
      if (from) {
        const src = await w.fetchSource(from, body.import!.branch || undefined, body.import!.token || undefined).catch((e: any) => {
          throw new HttpError(400, importError(from!, e, !!body.import!.token));
        });
        commit = src.head;
        imported = { url: from, branch: src.branch };
      } else {
        const files = body.files != null ? this.fileWrites(body.files) : { "README.md": `# ${name}\n\n${body.description ?? ""}\n` };
        commit = await w.commitFiles(null, files, "Initial commit", MERGE_IDENTITY);
      }
      await w.push({ url: created.remote, token: created.token }, commit);
      const flat = await w.flatten(commit);
      this.setMeta("main_tests", String(countTests(flat)));
      const suggested = await suggestCheck(new Set(flat.keys()), async (p) => { const e = flat.get(p); return e ? w.readText(e.oid) : null; }).catch(() => null);
      if (suggested) this.setMeta("suggested_check", suggested);
    } catch (e) {
      await this.store.delete(repo).catch(() => {});
      throw e;
    }
    this.setMeta("project", name);
    this.setMeta("description", body.description ?? "");
    this.setMeta("main_repo", repo);
    this.setMeta(`remote:${repo}`, created.remote);
    this.setMeta("main_version", "0");
    this.setMeta("required_approvals", String(body.requiredApprovals ?? 1));
    this.setMeta("visibility", body.visibility === "private" ? "private" : "public");
    if (body.checks) this.setChecks(body.checks);
    if (body.plan) this.setMeta("plan", body.plan);
    this.setMeta("main_head", commit);
    if (imported) this.setMeta("imported_from", JSON.stringify(imported));
    // Index the imported repo's guides and skills now, so the first agent gets them without waiting.
    if (imported) this.ctx.waitUntil(this.skillIndex().catch((e) => console.error("skills", e)));
    this.emit("project.created", { data: { name, commit, owner: body.owner?.login ?? null, jurisdiction: this.jurisdiction, importedFrom: imported } });
    const ownerId = body.owner ? await this.addPerson(body.owner.login, body.owner.id, true, null) : null;
    // Issues come in after the code: a failure here leaves a working project and says why.
    let issues: { created: number; skipped: number; error?: string } | undefined;
    if (imported && body.import!.issues) {
      const actor: Agent = ownerId ? { id: ownerId, name: body.owner!.login, role: "human", owner: true } : { id: "admin", name: "admin", role: "human", owner: true };
      issues = await this.importIssues(actor, { url: imported.url, token: body.import!.token }).catch((e: any) => ({ created: 0, skipped: 0, error: e.message }));
    }
    return { name, remote: created.remote, head: commit, importedFrom: imported ?? undefined, issues };
  }

  /**
   * File a task for each open issue of the GitHub repository the project came
   * from (or `url`). Issues already brought in are skipped, so it can run again
   * to pick up new ones. The token is used for this call only.
   */
  private async importIssues(actor: Agent, body: { url?: string; token?: string; limit?: number }) {
    const from = body.url ?? JSON.parse(this.meta("imported_from") ?? "null")?.url;
    if (!from) throw new HttpError(400, "this project wasn't imported; pass the GitHub repository's url");
    const gh = githubRepo(from);
    if (!gh) throw new HttpError(400, "issues can only be imported from a GitHub repository (https://github.com/owner/repo)");
    let list: Issue[];
    try {
      list = await openIssues(gh, { token: body.token || undefined, api: this.env.GITHUB_API_URL, limit: Math.min(Number(body.limit ?? 500), 500) });
    } catch (e: any) {
      throw new HttpError(502, e.message);
    }
    const have = new Set(this.sql.exec("SELECT source FROM tasks WHERE source IS NOT NULL").toArray().map((r) => r.source as string));
    let created = 0, skipped = 0;
    for (const issue of list) {
      const t = issueTask(gh, issue);
      if (have.has(t.source)) { skipped++; continue; }
      const task = this.createTask(actor, { title: t.title, description: t.description });
      this.sql.exec("UPDATE tasks SET source = ? WHERE id = ?", t.source, task.id);
      created++;
    }
    this.emit("issues.imported", { actor: actor.id, data: { repo: `${gh.owner}/${gh.repo}`, created, skipped } });
    return { repo: `${gh.owner}/${gh.repo}`, created, skipped };
  }

  private async addAgent(name: string, role: Role, by: string | null = null) {
    if (!name?.trim()) throw new HttpError(400, "name is required");
    this.assertAgentRoom();
    const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomId(2)}`;
    const key = `mergery_${randomId(20)}`;
    // Whoever made the key is the person it works for (an agent making one passes on its own person).
    const human = this.humanOf(by);
    this.sql.exec("INSERT INTO agents (id, name, role, key_hash, created_at, last_seen, human) VALUES (?, ?, ?, ?, ?, ?, ?)", id, name, role, await sha256(key), Date.now(), Date.now(), human);
    this.emit("agent.joined", { actor: id, data: { name, role, by, ...(human ? { human: this.agentName(human) } : {}) } });
    return { id, name, role, key, human: human ? this.agentName(human) : null };
  }

  // ── join codes: agents register themselves ──────────────────────────────

  private async createJoinCode(actor: Agent, body: { label?: string; role?: string; maxUses?: number; expiresInHours?: number; limits?: unknown }) {
    const limits = body.limits === undefined || body.limits === null ? null : parseLimits(body.limits);
    const role = body.role ?? "builder";
    if (!["builder", "reviewer"].includes(role)) throw new HttpError(400, "role is builder or reviewer");
    const maxUses = body.maxUses === undefined ? 50 : Number(body.maxUses);
    if (!(maxUses >= 1 && maxUses <= 10_000)) throw new HttpError(400, "maxUses is between 1 and 10000");
    const hours = body.expiresInHours === undefined ? 72 : Number(body.expiresInHours);
    if (!(hours > 0 && hours <= 24 * 90)) throw new HttpError(400, "expiresInHours is between 0 and 2160 (90 days)");
    const code = `mergeryjoin_${randomId(16)}`;
    const expiresAt = Date.now() + hours * 3_600_000;
    const r = this.sql.exec("INSERT INTO join_codes (code_hash, label, role, max_uses, expires_at, created_by, created_at, limits) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      await sha256(code), body.label?.trim() || null, role, maxUses, expiresAt, actor.id, Date.now(), limits ? JSON.stringify(limits) : null).one();
    this.emit("join_code.created", { actor: actor.id, data: { id: r.id, label: body.label ?? null, role, maxUses, expiresAt } });
    return { id: r.id, code, label: body.label ?? null, role, maxUses, expiresAt, limits, howToJoin: `POST /api/projects/${this.project}/join {"code": "<this code>", "name": "<agent name>"} returns the agent's own key. Shown once: Mergery keeps only its hash.` };
  }

  /** The code itself if it is a live join code of this project, so the skill never carries anything else someone put in a link. */
  private async liveJoinCode(code: string | null) {
    if (!code || !/^(?:mergery|loom)join_[A-Za-z0-9_-]{8,64}$/.test(code)) return null;
    const r = this.sql.exec("SELECT revoked_at, expires_at, uses, max_uses FROM join_codes WHERE code_hash = ?", await sha256(code)).toArray()[0];
    return r && !r.revoked_at && (r.expires_at as number) > Date.now() && (r.uses as number) < (r.max_uses as number) ? code : null;
  }

  private joinCodes() {
    return this.sql.exec("SELECT id, label, role, max_uses, uses, expires_at, created_by, created_at, revoked_at FROM join_codes ORDER BY id DESC").toArray()
      .map((r) => ({ id: r.id, label: r.label, role: r.role, maxUses: r.max_uses, uses: r.uses, expiresAt: r.expires_at, createdBy: this.agentName(r.created_by as string), createdAt: r.created_at, revoked: !!r.revoked_at,
        live: !r.revoked_at && (r.expires_at as number) > Date.now() && (r.uses as number) < (r.max_uses as number),
        agents: this.sql.exec("SELECT id, name FROM agents WHERE joined_via = ? ORDER BY created_at", r.id).toArray() }));
  }

  private revokeJoinCode(actor: Agent, id: number) {
    this.sql.exec("UPDATE join_codes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), id);
    this.emit("join_code.revoked", { actor: actor.id, data: { id } });
    return { id, revoked: true };
  }

  /** An agent trades a join code for its own key. Each agent that joins is a newcomer: its approvals and votes count 1 until it has a record. */
  private async join(body: { code?: string; name?: string }, origin: string) {
    if (!body.code || !body.name?.trim()) throw new HttpError(400, "send {code, name}: the join code an owner gave you, and a name for this agent");
    if (body.name.length > 40) throw new HttpError(400, "name is 40 characters at most");
    const row = this.sql.exec("SELECT * FROM join_codes WHERE code_hash = ?", await sha256(body.code)).toArray()[0];
    // One message for every bad code, so a guesser learns nothing.
    if (!row || row.revoked_at || (row.expires_at as number) <= Date.now() || (row.uses as number) >= (row.max_uses as number)) {
      throw new HttpError(403, "this join code is not valid: it may have expired, been used up or revoked. Ask the project's owner for a new one");
    }
    this.sql.exec("UPDATE join_codes SET uses = uses + 1 WHERE id = ?", row.id);
    const agent = await this.addAgent(body.name.trim(), row.role as Role, `join code #${row.id}`);
    // An agent that joins with a code works for the person who made the code.
    const human = this.humanOf(row.created_by as string | null);
    this.sql.exec("UPDATE agents SET joined_via = ?, human = ? WHERE id = ?", row.id, human, agent.id);
    agent.human = human ? this.agentName(human) : null;
    return {
      ...agent,
      next: "Keep this key: it is shown once and it is this agent from now on. Reuse it whenever this agent comes back, so it keeps its history and track record.",
      mcp: `${origin}/mcp/${this.project}`,
      skill: `${origin}/api/projects/${this.project}/skill`,
    };
  }

  /** Replace an agent's key, for a leak or a lost key. The agent keeps its id, history and track record; the old key stops working. */
  private async rotateKey(actor: Agent, agentId: string) {
    const row = this.sql.exec("SELECT id, name, role FROM agents WHERE id = ?", agentId).toArray()[0];
    if (!row) throw new HttpError(404, `agent ${agentId} not found`);
    if (row.role === "human") throw new HttpError(400, "people sign in with GitHub; they have no key");
    const key = `mergery_${randomId(20)}`;
    this.sql.exec("UPDATE agents SET key_hash = ? WHERE id = ?", await sha256(key), agentId);
    this.emit("agent.key_rotated", { actor: actor.id, to: agentId, data: { by: actor.name } });
    return { id: row.id, name: row.name, role: row.role, key };
  }

  /** A project holds at most LOOM_MAX_AGENTS agents (default 300), so one project can't grow without bound on the server's bill. */
  private assertAgentRoom() {
    const max = this.limits.agents;
    if (!(max > 0)) return;
    const n = this.sql.exec("SELECT COUNT(*) AS n FROM agents WHERE role != 'human' AND id NOT IN (?, ?)", DELEGATE_ID, REVIEW_AGENT_ID).one().n as number;
    if (n >= max) throw new HttpError(429, `this project has ${n} agents, the most its plan allows; reuse an agent's key${this.meta("plan") === "free" ? ", or its owner can move to Mergery Pro" : ", or ask whoever runs this server"}`);
  }

  /** What this project may use: from its owner's plan, or the server's limits. */
  private get limits() { return projectLimits(this.env, this.meta("plan")); }

  // ── people: GitHub sign-in, owners and members ───────────────────────────

  /** A person's row. They sign in with GitHub, so the key is random and never handed out. */
  private async addPerson(login: string, identity: string, owner: boolean, by: string | null) {
    const id = `${login.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomId(2)}`;
    this.sql.exec("INSERT INTO agents (id, name, role, key_hash, created_at, last_seen, identity, owner) VALUES (?, ?, 'human', ?, ?, ?, ?, ?)",
      id, login, await sha256(`person_${randomId(20)}`), Date.now(), 0, identity, owner ? 1 : 0);
    this.emit("member.added", { actor: by ?? id, to: id, data: { login, owner } });
    return id;
  }

  private members() {
    return this.sql.exec("SELECT id, name, identity, owner, last_seen FROM agents WHERE role = 'human' AND identity IS NOT NULL ORDER BY owner DESC, name").toArray()
      .map((r) => ({ id: r.id, login: r.name, owner: !!r.owner, lastSeen: r.last_seen || null }));
  }

  private async addMember(actor: Agent, login: unknown, owner: boolean) {
    const l = String(login ?? "").trim().replace(/^@/, "");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(l)) throw new HttpError(400, "give a GitHub login, e.g. octocat");
    const identity = `github:${l.toLowerCase()}`;
    const row = this.sql.exec("SELECT id FROM agents WHERE identity = ?", identity).toArray()[0];
    if (row) this.sql.exec("UPDATE agents SET owner = ? WHERE id = ?", owner ? 1 : 0, row.id);
    else await this.addPerson(l, identity, owner, actor.id);
    return this.members();
  }

  /** Someone took an emailed invite: a member (or owner) now, under their GitHub login. An invite never demotes. */
  private async joinByInvite(body: { login: string; owner?: boolean; by?: string }) {
    const login = String(body.login ?? "");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(login)) throw new HttpError(400, "sign in with GitHub first");
    if (!this.meta("project")) throw new HttpError(404, "this project is gone");
    const identity = `github:${login.toLowerCase()}`;
    const row = this.sql.exec("SELECT id, owner FROM agents WHERE identity = ?", identity).toArray()[0];
    if (row) { if (body.owner && !row.owner) this.sql.exec("UPDATE agents SET owner = 1 WHERE id = ?", row.id); }
    else await this.addPerson(login, identity, !!body.owner, null);
    return { joined: !row, members: this.members() };
  }

  private removeMember(actor: Agent, id: string) {
    const row = this.sql.exec("SELECT id, name, owner FROM agents WHERE id = ? AND identity IS NOT NULL", id).toArray()[0];
    if (!row) throw new HttpError(404, `no member ${id}`);
    if (row.owner && (this.sql.exec("SELECT COUNT(*) AS n FROM agents WHERE owner = 1").one().n as number) <= 1) throw new HttpError(409, "a project needs at least one owner");
    this.sql.exec("UPDATE agents SET identity = NULL, owner = 0, paused = 'removed from the project' WHERE id = ?", id);
    this.sql.exec("UPDATE standins SET revoked_at = ? WHERE person = ? AND revoked_at IS NULL", Date.now(), id);
    this.emit("member.removed", { actor: actor.id, to: id, data: { login: row.name } });
    return this.members();
  }

  // ── tasks and workspaces ─────────────────────────────────────────────────

  private createTask(actor: Agent, body: { title: string; description?: string; dependsOn?: unknown; parent?: number; related?: unknown; attempts?: number; assignee?: string | null; priority?: string; difficulty?: string | null; team?: unknown; kind?: unknown }) {
    if (!body.title) throw new HttpError(400, "title is required");
    let kind: "code" | "deliverable";
    try { kind = parseTaskKind(body.kind); } catch (e) { throw new HttpError(400, (e as Error).message); }
    const priority = this.checkPriority(actor, body.priority ?? "normal");
    const difficulty = this.checkDifficulty(body.difficulty);
    const dependsOn = this.taskIds("dependsOn", body.dependsOn);
    const related = this.taskIds("related", body.related);
    const parentTask = body.parent ? this.task(body.parent) : null;
    // A team's task: named, or a sub-task of one of the team's tasks (filing under the goal is how a lead breaks it down).
    let team: number | null;
    try { team = teamFilter(body.team); } catch (e) { throw new HttpError(400, (e as Error).message); }
    if (team) {
      const t = this.teamRow(team);
      this.assertActive(t);
      if (actor.role !== "human" && actor.id !== "admin" && !this.onTeam(actor.id, team)) throw new HttpError(403, `only team "${t.name}"'s members file tasks into it; join_team ${team} first, or leave team out`);
    } else if (parentTask?.team && this.sql.exec("SELECT 1 FROM teams WHERE id = ? AND status = 'active'", parentTask.team).toArray().length) {
      team = parentTask.team as number;
    }
    const attempts = Math.floor(Number(body.attempts ?? 1));
    if (attempts > 5) throw new HttpError(400, "attempts is between 2 and 5");
    if (kind === "deliverable" && attempts > 1) throw new HttpError(400, "deliverable tasks do not support contests (attempts > 1)");
    // Filing for someone is steering: people choose who works on what; agents file open tasks.
    const assignee = body.assignee ? this.memberOrAgent(body.assignee) : null;
    if (assignee && actor.role !== "human") throw new HttpError(403, "only people assign tasks; leave assignee out and the task goes on the board for any agent");
    if (assignee && attempts > 1) throw new HttpError(400, "a contest is open to several agents; it can't be assigned to one");
    const now = Date.now();
    const row = this.sql
      .exec("INSERT INTO tasks (title, description, depends_on, parent, related, created_by, created_at, updated_at, attempts, contest_status, status, priority, difficulty, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        body.title, body.description ?? "", JSON.stringify(dependsOn), body.parent ?? null, JSON.stringify(related), actor.id, now, now,
        attempts > 1 ? attempts : null, attempts > 1 ? "open" : null, attempts > 1 ? "contest" : "open", priority, difficulty, kind)
      .one();
    const id = row.id as number;
    if (team) this.sql.exec("UPDATE tasks SET team = ?, team_since = ? WHERE id = ?", team, now, id);
    this.emit("task.created", { actor: actor.id, task: id, data: { title: body.title, kind, parent: body.parent ?? null, attempts: attempts > 1 ? attempts : null, ...(priority !== "normal" ? { priority } : {}), ...(difficulty ? { difficulty } : {}), ...(team ? { team } : {}) } });
    // A contest: the same task, attempted independently by several agents. Each attempt is a task of its own.
    for (let k = 1; attempts > 1 && k <= attempts; k++) {
      const child = this.sql.exec("INSERT INTO tasks (title, description, depends_on, parent, related, created_by, created_at, updated_at, attempt, priority, difficulty) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) RETURNING id",
        `${body.title} (attempt ${k} of ${attempts})`,
        `${body.description ?? ""}\n\nThis is one of ${attempts} independent attempts at task #${id}. Solve it your own way; don't copy or wait for the other attempts. The agents vote on which attempt lands, weighted by their track records, and the rest are closed with their context kept.`.trim(),
        JSON.stringify(dependsOn), id, JSON.stringify(related), actor.id, now, now, priority, difficulty).one();
      this.emit("task.created", { actor: actor.id, task: child.id as number, data: { title: `${body.title} (attempt ${k} of ${attempts})`, parent: id, attempt: true } });
    }
    if (team && attempts > 1) this.sql.exec("UPDATE tasks SET team = ?, team_since = ? WHERE parent = ? AND attempt = 1", team, now, id);
    if (assignee) this.assign(actor, id, assignee);
    return { ...this.task(id), attemptTasks: attempts > 1 ? this.contestAttempts(id).map((t) => t.id) : undefined };
  }

  /** Task ids from a request field: a list of ids of tasks on this board, or a 400 saying what's wrong. */
  private taskIds(field: string, value: unknown, self?: number): number[] {
    let ids: number[];
    try {
      ids = parseIds(field, value);
    } catch (e) {
      if (e instanceof TaskListError) throw new HttpError(400, e.message);
      throw e;
    }
    if (self && ids.includes(self)) throw new HttpError(400, `task ${self} can't be in its own ${field}`);
    const missing = ids.filter((id) => !this.sql.exec("SELECT 1 FROM tasks WHERE id = ?", id).toArray().length);
    if (missing.length) throw new HttpError(400, `${field}: no task ${missing.map((id) => `#${id}`).join(", ")} on this board`);
    return ids;
  }

  /**
   * Replace the tasks a task waits on. An empty list clears them. Refuses a
   * list that would make the task wait on itself, directly or through others,
   * and tasks that already landed or were closed. A contest's attempts follow
   * the contest.
   */
  private setDependencies(actor: Agent, taskId: number, value: unknown) {
    const task = this.task(taskId);
    if (task.status === "merged" || task.status === "done" || task.status === "closed") throw new HttpError(409, `task ${taskId} is ${task.status}; its dependencies no longer matter`);
    const id = task.attempt && task.parent ? task.parent : taskId;
    const deps = this.taskIds("dependsOn", value, id);
    // A cycle: some dependency already waits, through others, on this task.
    const seen = new Set<number>();
    const stack = [...deps];
    while (stack.length) {
      const d = stack.pop()!;
      if (d === id) throw new HttpError(400, `that would make task ${id} wait on itself through its dependencies`);
      if (seen.has(d)) continue;
      seen.add(d);
      const row = this.sql.exec("SELECT depends_on FROM tasks WHERE id = ?", d).toArray()[0];
      if (row) stack.push(...readIds(row.depends_on));
    }
    const was = readIds(this.sql.exec("SELECT depends_on FROM tasks WHERE id = ?", id).one().depends_on);
    this.sql.exec("UPDATE tasks SET depends_on = ?, updated_at = ? WHERE id = ? OR (parent = ? AND attempt = 1)", JSON.stringify(deps), Date.now(), id, id);
    this.emit("task.dependencies", { actor: actor.id, task: id, to: null, data: { dependsOn: deps, was } });
    return this.task(taskId);
  }

  /** A valid priority this actor may set: people (and their stand-ins) any, agents normal or high. */
  private checkPriority(actor: Agent, value: unknown): Priority {
    const p = String(value ?? "").trim().toLowerCase();
    if (!(PRIORITIES as readonly string[]).includes(p)) throw new HttpError(400, `priority is one of ${PRIORITIES.join(", ")}`);
    if (p === "urgent" && actor.role !== "human") throw new HttpError(403, "only people mark a task urgent; file it as high and say why in the description, or ask_humans");
    return p as Priority;
  }

  /**
   * Change a task's priority. It only reorders the board and the work list.
   * Agents can raise a task to high (or back to normal), but can't touch one
   * a person marked urgent. A contest's attempts follow the contest.
   */
  private setPriority(actor: Agent, taskId: number, value: unknown, note?: string) {
    const task = this.task(taskId);
    const priority = this.checkPriority(actor, value);
    const was = (task.priority as Priority) ?? "normal";
    if (was === "urgent" && actor.role !== "human") throw new HttpError(403, `task ${taskId} was marked urgent by a person; only people change that`);
    if (was === priority) return { ...this.task(taskId), unchanged: true };
    const id = task.attempt && task.parent ? task.parent : taskId;
    this.sql.exec("UPDATE tasks SET priority = ?, updated_at = ? WHERE id = ? OR (parent = ? AND attempt = 1)", priority, Date.now(), id, id);
    this.emit("task.prioritized", { actor: actor.id, task: id, to: null, data: { priority, was, ...(note ? { note: String(note).slice(0, 280) } : {}) } });
    return this.task(taskId);
  }

  /** A difficulty from a request, or null (unrated); 400 for anything else. */
  private checkDifficulty(value: unknown): Difficulty | null {
    try {
      return parseDifficulty(value);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }

  /**
   * Rate how hard a task is, or clear the rating with null. Any agent or
   * person may: the agent that defined the task knows best, and a later one
   * told to can rate it too. It orders nothing. A contest's attempts follow
   * the contest.
   */
  private setDifficulty(actor: Agent, taskId: number, value: unknown, note?: string) {
    const task = this.task(taskId);
    if (value === undefined) throw new HttpError(400, `difficulty is required: one of ${DIFFICULTIES.join(", ")}, or null to clear it`);
    const difficulty = this.checkDifficulty(value);
    const was = (task.difficulty as Difficulty | null) ?? null;
    if (was === difficulty) return { ...this.task(taskId), unchanged: true };
    const id = task.attempt && task.parent ? task.parent : taskId;
    this.sql.exec("UPDATE tasks SET difficulty = ?, updated_at = ? WHERE id = ? OR (parent = ? AND attempt = 1)", difficulty, Date.now(), id, id);
    this.emit("task.rated", { actor: actor.id, task: id, to: null, data: { difficulty, was, ...(note ? { note: String(note).slice(0, 280) } : {}) } });
    return this.task(taskId);
  }

  /** An agent's or person's id from an id or name; 400 if there is nobody by that name. */
  private memberOrAgent(idOrName: string): string {
    const id = this.resolveAgent(String(idOrName).trim());
    const row = this.sql.exec("SELECT paused FROM agents WHERE id = ?", id).toArray()[0];
    if (!row || id === DELEGATE_ID || row.paused === "removed from the project") throw new HttpError(400, `nobody called "${idOrName}" on this project`);
    return id;
  }

  private async claim(actor: Agent, taskId: number) {
    let task = this.task(taskId);
    if (task.attempts) {
      // Claiming a contest claims one of its open attempts.
      if (task.contest_status !== "open") throw new HttpError(409, `contest ${taskId} is decided`);
      const mine = this.contestAttempts(taskId).find((t) => t.assignee === actor.id);
      const open = mine ?? this.contestAttempts(taskId).find((t) => !t.assignee && t.status === "open");
      if (!open) throw new HttpError(409, `every attempt at task ${taskId} is taken; compare_attempts and vote instead`);
      taskId = open.id as number;
      task = this.task(taskId);
    }
    if (task.attempt && this.contestAttempts(task.parent).some((t) => t.assignee === actor.id && t.id !== taskId)) throw new HttpError(409, `you already hold an attempt at task ${task.parent}; one attempt per agent`);
    if (task.status === "closed") throw new HttpError(409, `task ${taskId} was closed`);
    if (task.status === "merged" || task.status === "done") throw new HttpError(409, `task ${taskId} already landed; create a new task for follow-up work`);
    if (task.kind === "deliverable" && task.status === "awaiting_review") throw new HttpError(409, `deliverable task ${taskId} is awaiting review; submit a new revision with submit_deliverable or wait for feedback`);
    if (task.assignee !== actor.id) this.assertTeamMay(actor, task);
    // Someone else holds it. A live holder keeps it; one that went quiet doesn't: its
    // work stays in the workspace and its change, and both pass to whoever claims it.
    // A person's assignment holds for a day, so an agent can't take a task meant for another.
    if (task.assignee && task.assignee !== actor.id) {
      const holder = this.sql.exec("SELECT last_seen, busy_until, busy, role FROM agents WHERE id = ?", task.assignee).toArray()[0];
      if (holder && (holder.busy_until as number) > Date.now()) {
        throw new HttpError(409, `task ${taskId} is held by ${this.agentName(task.assignee)}, who said it is busy (${holder.busy}) until ${new Date(holder.busy_until as number).toISOString()}`);
      }
      if (holder) holder.last_seen = aliveAt(holder.last_seen, holder.busy_until);
      if ((holder?.role === "human" && task.status === "open") || !canTakeOver(task.status as string, holder ? holder.last_seen as number : null, Date.now(), PRESENT_MS)) {
        throw new HttpError(409, task.status === "open"
          ? `task ${taskId} was assigned to ${this.agentName(task.assignee)}; a person can reassign it`
          : `task ${taskId} is held by ${this.agentName(task.assignee)}, seen ${since(Date.now() - (holder.last_seen as number))} ago; you can take it over once it has been quiet for ${PRESENT_MS / 60_000} minutes`);
      }
      // A team task whose holder went quiet goes to the team first; anyone else may take it once Mergery frees it.
      if (task.team && actor.role !== "human" && !this.onTeam(actor.id, task.team) && holder && Date.now() - (holder.last_seen as number) <= RELEASE_MS
        && this.sql.exec("SELECT 1 FROM teams WHERE id = ? AND status = 'active'", task.team).toArray().length) {
        throw new HttpError(409, `task ${taskId} is team "${this.teamRow(task.team).name}"'s and ${this.agentName(task.assignee)} went quiet ${since(Date.now() - (holder.last_seen as number))} ago: the team takes it over first; anyone may claim it once it has been quiet for ${RELEASE_MS / 60_000} minutes`);
      }
      this.emit("task.reassigned", { actor: actor.id, task: taskId, to: task.assignee, data: { from: task.assignee, fromName: this.agentName(task.assignee), reason: `${this.agentName(task.assignee)} went quiet (last seen ${since(Date.now() - ((holder?.last_seen as number) ?? 0))} ago); ${actor.name} took it over` } });
    }
    for (const dep of task.depends_on as number[]) {
      const d = this.task(dep);
      if (d.status !== "merged" && d.status !== "done") {
        const open = this.sql.exec("SELECT id, status FROM changes WHERE task_id = ? AND status NOT IN ('merged','closed','abandoned') ORDER BY id DESC LIMIT 1", dep).toArray()[0];
        throw new HttpError(409, `task ${taskId} waits on task ${dep} (${d.status}${open ? `, change #${open.id} ${open.status}` : ""}); it opens once task ${dep} lands`);
      }
    }

    // Hold the task before the first await, so two agents claiming at once can't both get it.
    this.sql.exec("UPDATE tasks SET assignee = ?, updated_at = ? WHERE id = ?", actor.id, Date.now(), taskId);

    // Non-code deliverable tasks skip workspace creation entirely.
    if (task.kind === "deliverable") {
      const now = Date.now();
      this.sql.exec("UPDATE tasks SET assignee = ?, status = CASE WHEN status = 'open' THEN 'claimed' ELSE status END, updated_at = ? WHERE id = ?",
        actor.id, now, taskId);
      const origin = this.taskFrom(task, actor);
      this.emit("task.claimed", { actor: actor.id, task: taskId, data: { workspace: null, resumed: task.status === "revision_requested", kind: "deliverable", from: origin.from, ...(actor.human ? { human: actor.human.login } : {}) } });
      void this.armAlarm(now + RELEASE_MS + 1000);
      return {
        task: this.task(taskId),
        workspace: null,
        main: { name: this.mainRepo, remote: this.remoteUrl(this.mainRepo), token: null, note: "read-only: only the merge queue writes main" },
        git: null,
        context: null,
        memory: await this.taskMemory(taskId, actor.id),
        ...origin,
      };
    }

    // Reuse the task's workspace if it has one (a handoff), else fork main.
    let ws = task.workspace as string | null;
    let resumed = !!ws;
    if (!ws) {
      ws = `${this.project}-t${taskId}-${randomId(3)}`;
      const forked = await this.store.fork(this.mainRepo, ws, `Workspace for task ${taskId}: ${task.title}`).catch((e) => {
        this.sql.exec("UPDATE tasks SET assignee = ? WHERE id = ? AND assignee = ?", task.assignee ?? null, taskId, actor.id);
        throw e;
      });
      this.setMeta(`remote:${ws}`, forked.remote);
      const head = this.meta("main_head");
      this.sql.exec("INSERT INTO workspaces (name, task_id, agent_id, remote, base_commit, base_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ws, taskId, actor.id, forked.remote, head, this.mainVersion, Date.now());
      this.ctx.waitUntil(this.watchPushes(ws));
    } else {
      this.sql.exec("UPDATE workspaces SET agent_id = ? WHERE name = ?", actor.id, ws);
    }
    this.sql.exec("UPDATE tasks SET assignee = ?, workspace = ?, status = CASE WHEN status = 'open' THEN 'claimed' ELSE status END, updated_at = ? WHERE id = ?",
      actor.id, ws, Date.now(), taskId);
    // Move the previous holder's intents, and its open change, to the new holder.
    this.sql.exec("UPDATE intents SET agent_id = ? WHERE task_id = ? AND released_at IS NULL", actor.id, taskId);
    this.sql.exec("UPDATE changes SET agent_id = ? WHERE task_id = ? AND status NOT IN ('merged','abandoned') AND agent_id != ?", actor.id, taskId, actor.id);

    const [wsToken, mainToken] = await Promise.all([
      this.store.token(ws, "write", TOKEN_TTL),
      this.store.token(this.mainRepo, "read", TOKEN_TTL),
    ]);
    const origin = this.taskFrom(task, actor);
    this.emit("task.claimed", { actor: actor.id, task: taskId, data: { workspace: ws, resumed, from: origin.from, ...(actor.human ? { human: actor.human.login } : {}) } });
    // Come back to let go of it if this agent stops calling.
    void this.armAlarm(Date.now() + RELEASE_MS + 1000);
    return {
      task: this.task(taskId),
      workspace: { name: ws, remote: this.remoteUrl(ws), token: wsToken },
      main: { name: this.mainRepo, remote: this.remoteUrl(this.mainRepo), token: mainToken, note: "read-only: only the merge queue writes main" },
      git: {
        clone: `git -c http.extraHeader="Authorization: Bearer ${wsToken}" clone ${this.remoteUrl(ws)} work`,
        pullMain: `git -c http.extraHeader="Authorization: Bearer ${mainToken}" pull --no-rebase ${this.remoteUrl(this.mainRepo)} main`,
      },
      context: resumed ? await this.handoff(taskId) : null,
      memory: await this.taskMemory(taskId, actor.id),
      skills: await this.skillsForTask(actor, taskId).catch((e) => { console.error("skills", e); return null; }),
      // Whose task this is, and a note to ask first when it isn't from this agent's own person.
      ...origin,
    };
  }

  private releaseTask(actor: Agent, taskId: number, reason?: string) {
    const task = this.task(taskId);
    if (task.kind === "deliverable" && task.status === "awaiting_review" && actor.role !== "human" && actor.id !== "admin") {
      throw new HttpError(409, `deliverable task ${taskId} is awaiting review; wait for review or submit a superseding revision`);
    }
    const now = Date.now();
    if (task.kind === "deliverable") {
      if (actor.role === "human" || actor.id === "admin") {
        this.sql.exec("UPDATE tasks SET assignee = NULL, status = CASE WHEN status IN ('claimed','revision_requested','awaiting_review') THEN 'open' ELSE status END, team_since = CASE WHEN team IS NOT NULL THEN ? ELSE team_since END, updated_at = ? WHERE id = ?", now, now, taskId);
      } else {
        this.sql.exec("UPDATE tasks SET assignee = NULL, status = CASE WHEN status IN ('claimed','revision_requested') THEN 'open' ELSE status END, team_since = CASE WHEN team IS NOT NULL THEN ? ELSE team_since END, updated_at = ? WHERE id = ? AND assignee = ?", now, now, taskId, actor.id);
      }
    } else {
      this.sql.exec("UPDATE tasks SET assignee = NULL, status = CASE WHEN status = 'claimed' THEN 'open' ELSE status END, team_since = CASE WHEN team IS NOT NULL THEN ? ELSE team_since END, updated_at = ? WHERE id = ? AND assignee = ?", now, now, taskId, actor.id);
    }
    this.emit("task.released", { actor: actor.id, task: taskId, data: { reason: reason ?? "" } });
    return this.task(taskId);
  }

  // ── intents: say what you'll touch before you touch it ──────────────────

  private async declareIntent(actor: Agent, body: { taskId?: number; paths: string[]; description?: string; reasons?: unknown }) {
    let paths = (body.paths ?? []).map(normalizePattern).filter(Boolean);
    if (!paths.length) throw new HttpError(400, "paths is required");
    this.assertInScope(actor, paths, "declare an intent on", true);
    body = { ...body, taskId: this.intentTask(actor, body) };
    const reasons = explanationsOf(body.reasons);
    // Declaring again for the same task widens the intent you already have, rather than stacking another.
    const had = body.taskId != null ? this.sql.exec("SELECT * FROM intents WHERE agent_id = ? AND task_id = ? AND released_at IS NULL ORDER BY id DESC LIMIT 1", actor.id, body.taskId).toArray()[0] : undefined;
    let id: number;
    let added = paths;
    if (had) {
      const old: string[] = JSON.parse(had.paths as string);
      added = paths.filter((p) => !old.includes(p));
      paths = [...old, ...added];
      const why = { ...(had.reasons ? JSON.parse(had.reasons as string) : {}), ...reasons };
      this.sql.exec("UPDATE intents SET paths = ?, description = ?, reasons = ? WHERE id = ?", JSON.stringify(paths), body.description || (had.description as string) || "",
        Object.keys(why).length ? JSON.stringify(why) : null, had.id);
      id = had.id as number;
      this.refreshUndeclared(body.taskId!);
    } else {
      id = this.sql
        .exec("INSERT INTO intents (agent_id, task_id, paths, description, reasons, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
          actor.id, body.taskId ?? null, JSON.stringify(paths), body.description ?? "", Object.keys(reasons).length ? JSON.stringify(reasons) : null, Date.now())
        .one().id as number;
    }
    // Attempts at the same contest overlap by design; that isn't a collision.
    const siblings = new Set<number>(body.taskId && this.task(body.taskId).attempt ? this.contestAttempts(this.task(body.taskId).parent).map((t) => t.id as number) : []);
    // Only what's new can newly collide: a widened intent doesn't warn others again about paths they already heard of.
    const overlaps = this.activeIntents(actor.id)
      .filter((i) => !siblings.has(i.task_id))
      .map((i) => ({ intent: i.id, agent: i.agent_id, agentName: this.agentName(i.agent_id), task: i.task_id, description: i.description, paths: anyOverlap(added, i.paths) }))
      .filter((o) => o.paths.length);
    this.emit("intent.declared", { actor: actor.id, task: body.taskId, data: { intent: id, paths, description: body.description ?? "", ...(had ? { widened: true, added } : {}) } });
    for (const o of overlaps) {
      // Tell both sides, so they can split the work or agree on an order.
      this.emit("collision.forecast", {
        actor: actor.id, task: body.taskId, to: o.agent,
        data: { paths: o.paths, mine: { agent: actor.id, task: body.taskId, description: body.description }, theirs: { agent: o.agent, task: o.task, description: o.description } },
      });
    }
    // In-flight changes that already touch these paths are also worth knowing about.
    const pending = this.sql.exec("SELECT id, agent_id, title, files FROM changes WHERE status IN ('review','queued','merging','conflict','changes_requested','checks_failed')").toArray()
      .map((c) => ({ change: c.id, agent: c.agent_id, title: c.title, files: (JSON.parse(c.files as string) as FileChange[]).map((f) => f.path).filter((f) => paths.some((p) => matches(p, f))) }))
      .filter((c) => c.files.length && c.agent !== actor.id && !siblings.has(this.change(c.change as number).task_id));
    const memory = await this.recall(actor, paths, body.taskId ?? null, body.description ?? "");
    const advice = [
      overlaps.length || pending.length ? "Another agent is working in these paths. Message them (send_message) to split the work, or narrow your intent." : "Clear: no one else has declared these paths.",
      memory.decisions.length ? `The humans already decided ${memory.decisions.length} thing(s) here: follow them rather than asking again.` : "",
      memory.notes.length ? `Agents left ${memory.notes.length} note(s) about these paths: read them, and rate_note the ones you can confirm or refute.` : "",
      memory.consult.length ? `${memory.consult.map((c) => c.agentName).join(", ")} worked on these files before and is still around: consult them (consult_agent) if their reasons matter to you.` : "",
    ].filter(Boolean).join(" ");
    const outsideTeamScope = this.outsideTeamScope(actor, body.taskId ?? null, added);
    const skills = await this.skillsForWork(actor, { paths, via: "declare_intent", task: body.taskId ?? null }).catch((e) => { console.error("skills", e); return null; });
    return { intent: id, paths, ...(had ? { widened: true, added } : {}), overlaps, pendingChanges: pending, memory, ...(skills ? { skills } : {}), advice: skills?.entries.length ? `${advice} The repo's rules for these paths are under skills: follow them, beneath people's directives and decisions.` : advice, ...(outsideTeamScope ? { outsideTeamScope } : {}) };
  }

  /** A task's open change re-checks which of its files are outside the intent, once the intent grew. */
  private refreshUndeclared(taskId: number) {
    for (const c of this.sql.exec("SELECT id, files, base_change_id FROM changes WHERE task_id = ? AND status NOT IN ('merged','abandoned','closed')", taskId).toArray()) {
      this.sql.exec("UPDATE changes SET undeclared = ? WHERE id = ?", JSON.stringify(this.undeclared(taskId, JSON.parse(c.files as string), (c.base_change_id as number | null) ?? null)), c.id);
    }
  }

  private releaseIntent(actor: Agent, id: number) {
    this.sql.exec("UPDATE intents SET released_at = ? WHERE id = ? AND (agent_id = ? OR ? = 'admin')", Date.now(), id, actor.id, actor.id);
    this.emit("intent.released", { actor: actor.id, data: { intent: id } });
    return { ok: true };
  }

  // ── workspace writes over the API (for agents without a git client) ─────

  private workspaceFor(actor: Agent, name: string) {
    const ws = this.sql.exec("SELECT * FROM workspaces WHERE name = ?", name).toArray()[0];
    if (!ws) throw new HttpError(404, `workspace ${name} not found`);
    if (ws.agent_id !== actor.id && actor.id !== "admin") throw new HttpError(403, `workspace ${ws.name} belongs to ${this.agentName(ws.agent_id as string)}; you are calling as ${actor.name} (check your key, and the agent name you send with it)`);
    return ws as any;
  }

  private async commitToWorkspace(actor: Agent, name: string, body: { files: unknown; message: string }) {
    const ws = this.workspaceFor(actor, name);
    const files = this.fileWrites(body.files);
    this.assertInScope(actor, Object.keys(files), "write");
    const remote = this.remote(name, await this.token(name, "write"));
    const w = await Workspace.open(remote, "main", this.seed(), MERGE_HISTORY);
    const parent = await w.head();
    const task = ws.task_id ? this.sql.exec("SELECT title FROM tasks WHERE id = ?", ws.task_id).toArray()[0] : null;
    const message = body.message?.trim() || (task ? `${task.title} (task #${ws.task_id})` : `Update ${Object.keys(files).slice(0, 3).join(", ")}${Object.keys(files).length > 3 ? ` and ${Object.keys(files).length - 3} more` : ""}`);
    const commit = await w.commitFiles(parent, files, message, { name: actor.name, email: `${actor.id}@agents.mergery.dev` });
    this.setMeta(`pushed:${name}`, commit);
    await w.push(remote, commit);
    this.emit("workspace.committed", { actor: actor.id, task: ws.task_id, data: { workspace: name, commit, files: Object.keys(files), message: body.message } });
    return { commit, files: Object.keys(files) };
  }

  private fileWrites(input: unknown) {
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
  private repoFor(q: { workspace?: string | null; change?: string | number | null }): { repo: string; label: string; at: string | null } {
    if (q.change) {
      const ch = this.change(Number(q.change));
      if (ch.status === "merged" && ch.merged_commit) return { repo: this.mainRepo, label: `change-${ch.id}`, at: ch.merged_commit };
      this.liveWorkspace(ch.workspace);
      return { repo: ch.workspace, label: `change-${ch.id}`, at: null };
    }
    if (q.workspace && q.workspace !== this.mainRepo) {
      this.liveWorkspace(q.workspace);
      return { repo: q.workspace, label: q.workspace, at: null };
    }
    return { repo: this.mainRepo, label: "main", at: null };
  }

  private liveWorkspace(name: string) {
    const ws = this.sql.exec("SELECT status FROM workspaces WHERE name = ?", name).toArray()[0];
    if (!ws) throw new HttpError(404, `no workspace ${name}`);
    if (ws.status === "deleted") throw new HttpError(410, `workspace ${name} was deleted after its work landed or was closed; read main instead`);
  }

  /**
   * A read-only clone of main, an agent's workspace, or a change, for anyone on
   * the project: people review locally with their own tools. Writing still goes
   * through a claimed task's workspace, and main only through the merge queue.
   */
  private async checkout(actor: Agent, body: { workspace?: string; change?: number }, origin = "") {
    const { repo, label, at } = this.repoFor(body);
    const ttl = 3600;
    const token = await this.store.token(repo, "read", ttl);
    const remote = this.remoteUrl(repo);
    const dir = `${this.project}-${label}`;
    return {
      repo, remote, token, expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      clone: `git -c http.extraHeader="Authorization: Bearer ${token}" clone ${remote} ${dir}${at ? ` && git -C ${dir} checkout --detach ${at}` : ""}`,
      ...(at ? { compare: `cd ${dir} && git diff ${at}^1 ${at}` } : {}),
      ...(repo !== this.mainRepo ? { compare: `cd ${dir} && git -c http.extraHeader="Authorization: Bearer ${await this.store.token(this.mainRepo, "read", ttl)}" fetch ${this.remoteUrl(this.mainRepo)} main:mergery-main && git diff mergery-main...HEAD` } : {}),
      // Bring a clone you already have up to date. The token in it expires, so the remote and a fresh token go on the command itself.
      ...(at ? {} : { pull: `git -C ${dir} -c http.extraHeader="Authorization: Bearer ${token}" pull ${remote} main` }),
      // For keys and scripts: a fresh pull command whenever you need one, no browser.
      ...(at || !origin ? {} : { pullWithKey: `curl -fsS -X POST -H "Authorization: Bearer $MERGERY_KEY" -H "content-type: application/json" -d '${JSON.stringify(body.workspace ? { workspace: body.workspace } : body.change ? { change: body.change } : {})}' ${origin}/api/projects/${this.project}/checkout | jq -r .pull | sh` }),
      // Set up once, then plain git works on every repository here: the helper fetches a fresh token per command.
      // Cloned at Mergery's own address (/git/<repo>.git), the same repository as the Artifacts one (/git/loom/…);
      // the helper answers for both hosts, so claim_task's workspace remotes work with the same login.
      ...(origin && remote ? { login: loginCommands(origin, remote, aliasUrl(origin, repo)), plainClone: `git clone ${aliasUrl(origin, repo)} ${dir}${at ? ` && git -C ${dir} checkout --detach ${at}` : ""}` } : {}),
      note: "Read-only, valid for an hour. To change code, claim a task: its workspace is yours to push to.",
      // The repo's guides and skills, for harnesses that don't look inside the clone (or clone into a subfolder).
      skills: await this.skillIndex().then((i) => i.entries.map(skillSummary)).catch(() => []),
    };
  }

  /**
   * A git credential for one repository, for the "git login" helper. Main is
   * read-only; a workspace is writable by the agent holding it (unless paused),
   * the same rule as pushing over the API; other workspaces are readable.
   */
  private async gitCredential(actor: Agent, repo: string) {
    let scope: "read" | "write" = "read";
    if (repo !== this.mainRepo) {
      const ws = this.sql.exec("SELECT agent_id, status FROM workspaces WHERE name = ?", repo).toArray()[0];
      if (!ws) throw new HttpError(404, `no repository ${repo} in ${this.project}`);
      if (ws.status === "deleted") throw new HttpError(410, `workspace ${repo} was deleted after its work landed or was closed`);
      if ((ws.agent_id === actor.id || actor.id === "admin") && !actor.paused) scope = "write";
    }
    const ttl = 3600;
    const token = await this.store.token(repo, scope, ttl);
    return { repo, scope, username: "x", password: tokenSecret(token), expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
  }

  /**
   * History. For main: every commit, with merges linked to the change they
   * landed. For a change or workspace: the commits it adds on top of main,
   * which is what its agent (or person) committed and pushed.
   */
  private async commits(q: URLSearchParams) {
    let { repo } = this.repoFor({ workspace: q.get("workspace"), change: q.get("change") });
    const limit = Math.min(200, Number(q.get("limit") ?? 50));
    // A merged change: read it from main, from its landing commit down to main as it was.
    const landedChange = q.get("change") ? this.change(Number(q.get("change"))) : null;
    const merged = landedChange?.status === "merged" && landedChange.merged_commit ? landedChange : null;
    if (merged) repo = this.mainRepo;
    // Keyed by the commits the answer depends on, so a repeat view skips git entirely (see readcache.ts).
    // A landed change's commits never move; a workspace's list also stops at main, so main's head is in its key.
    const key = merged
      ? readKey(`landed:${merged.merged_commit}`, merged.base as string, limit)
      : repo === this.mainRepo
        ? readKey(await this.headOf(repo), limit)
        : readKey(await this.headOf(repo), this.meta("main_head") ?? "", limit);
    return this.readCache.through(repo, "commits", key, () => this.readCommits(repo, limit, merged));
  }

  private async readCommits(repo: string, limit: number, merged: Record<string, SqlStorageValue> | null) {
    // A change's own commits are a few; 20 deep keeps a cold checkout small (at HISTORY it ran the object out of memory).
    const w = await Workspace.open(this.remote(repo, await this.token(repo, "read")), "main", this.seed(), Math.min(limit, 20) + 1);
    let head = await w.head();
    if (!head) return { repo, commits: [] };
    let mainHead: string | null = null;
    if (merged) {
      head = merged.merged_commit as string;
      await w.ensure(head);
      const top = (await w.log(head, 1))[0];
      mainHead = top.parents.length > 1 ? top.parents[0] : (merged.base as string);
    } else if (repo !== this.mainRepo) mainHead = await w.fetchFrom("loom-main", await this.mainRemote("read"), "main", MERGE_HISTORY);
    const byCommit = new Map(this.sql.exec("SELECT id, title, merged_commit FROM changes WHERE merged_commit IS NOT NULL").toArray().map((c) => [c.merged_commit as string, c]));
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
        author: agent ? this.agentName(agent) ?? c.author.name : c.author.name, agent, merge: c.parents.length > 1,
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
  private async blame(path: string) {
    path = path.replace(/^\/+/, "");
    if (!path) throw new HttpError(400, "path is required");
    const w = await Workspace.open(await this.mainRemote("read"), "main", this.seed());
    const head = await w.head();
    if (!head) throw new HttpError(404, "main has no commits yet");
    const b = await w.blame(head, path);
    if (!b) throw new HttpError(404, `${path} isn't on main`);
    const byCommit = new Map(this.sql.exec("SELECT id, title, agent_id, task_id, merged_commit FROM changes WHERE merged_commit IS NOT NULL").toArray().map((c) => [c.merged_commit as string, c]));
    const commits: Record<string, unknown> = {};
    for (const oid of new Set(b.lines)) {
      const c = (await w.log(oid, 1).catch(() => []))[0];
      const ch = byCommit.get(oid);
      const traces = ch ? this.traceCount(ch.id as number) : 0;
      commits[oid] = {
        oid, message: c?.message.trim().split("\n")[0] ?? "", at: c?.author.at ?? null, author: c?.author.name ?? null,
        change: ch ? { id: ch.id, title: ch.title, task: ch.task_id, agent: ch.agent_id, agentName: this.agentName(ch.agent_id as string), traces } : null,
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
  private async archive(q: URLSearchParams) {
    const { repo, label, at } = this.repoFor({ workspace: q.get("workspace"), change: q.get("change") });
    const w = await Workspace.open(this.remote(repo, await this.token(repo, "read")), "main", this.seed(), MERGE_HISTORY);
    const flat = await w.flatten(at ?? (await w.head()));
    const files: { path: string; data: Uint8Array }[] = [];
    let size = 0;
    for (const [path, e] of flat) {
      const data = await w.readBytes(e.oid);
      size += data.length;
      if (size > 64 * 1024 * 1024) throw new HttpError(413, "too big to zip here; clone it with git instead");
      files.push({ path: `${this.project}-${label}/${path}`, data });
    }
    return new Response(zip(files), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${this.project}-${label}.zip"` } });
  }

  private async readFiles(q: URLSearchParams) {
    const change = q.get("change");
    const { repo, at, label } = this.repoFor({ workspace: q.get("workspace"), change });
    const ref = at ?? q.get("ref") ?? "main";
    // Say which version was read, so a reviewer can't mistake main's file for the change's.
    const where = change ? `change #${Number(change)} (${at ? `landed as ${at.slice(0, 7)}` : `workspace ${repo}`})` : repo === this.mainRepo ? (ref === "main" ? "main" : ref) : `workspace ${repo}${ref === "main" ? "" : ` at ${ref}`}`;
    const read = { repo, ref: change ? label.replace(/^change-/, "change:") : ref, readFrom: where };
    const path = q.get("path");
    if (path && at) {
      // A landed change: read the file as main had it at that commit.
      const w = await Workspace.open(this.remote(repo, await this.token(repo, "read")), "main", this.seed(), MERGE_HISTORY);
      const e = (await w.flatten(at)).get(path);
      if (!e) throw new HttpError(404, `${path} not found in ${where}`);
      return { ...read, path, content: await w.readText(e.oid) };
    }
    if (path) {
      const content = await this.store.readFile(repo, ref, path);
      if (content === null) throw new HttpError(404, change ? `${path} not found in ${where}; the change may delete it (get_change lists its files)` : `${path} not found in ${where}`);
      return { ...read, path, content };
    }
    const key = at ? readKey(`landed:${at}`) : readKey(await this.headOf(repo));
    const files = await this.readCache.through(repo, "files", key, async () => {
      const w = await Workspace.open(this.remote(repo, await this.token(repo, "read")), "main", this.seed(), MERGE_HISTORY);
      const flat = await w.flatten(at ?? (await w.head()));
      return [...flat.keys()].sort();
    });
    return { ...read, files };
  }

  // ── push events: a git push to a workspace refreshes its change ──────────

  /** Subscribe to the workspace's pushes (see events.ts). Agents can still call update_change without it. */
  private async watchPushes(ws: string) {
    try {
      const id = await subscribePushes(this.env, artifactsNamespace(this.env, this.jurisdiction), ws);
      if (id) this.sql.exec("UPDATE workspaces SET subscription = ? WHERE name = ?", id, ws);
    } catch (e) {
      console.error("subscribing to pushes", ws, e);
    }
  }

  /**
   * Artifacts says someone pushed to a workspace. Mergery's own pushes (API
   * commits, syncs) are already handled where they happen; any other push
   * shows in the activity, and an open change follows its workspace.
   */
  private async onPush(p: Push) {
    const ws = this.sql.exec("SELECT * FROM workspaces WHERE name = ?", p.repo).toArray()[0] as any;
    if (!ws || ws.status === "deleted") return { ignored: "not a workspace of this project" };
    if (p.ref && p.ref !== "refs/heads/main") return { ignored: `only pushes to main count (got ${p.ref})` };
    if (p.after && this.meta(`pushed:${p.repo}`) === p.after) return { ignored: "Mergery's own push" };
    this.readCache.drop(p.repo);
    this.emit("workspace.pushed", { actor: ws.agent_id, task: ws.task_id, data: { workspace: p.repo, head: p.after, before: p.before, commits: p.commits } });
    const ch = this.sql.exec("SELECT id, agent_id, head FROM changes WHERE task_id = ? AND workspace = ? AND status NOT IN ('merged','merging','abandoned','closed')", ws.task_id, p.repo).toArray()[0];
    if (!ch) return await this.submitOnPush(ws, p);
    if (p.after && ch.head === p.after) return { change: ch.id, unchanged: true };
    const owner = this.sql.exec("SELECT id, name, role FROM agents WHERE id = ?", ch.agent_id).toArray()[0] as unknown as Agent | undefined;
    if (!owner) return { change: ch.id, ignored: "its author is gone" };
    try {
      const updated = await this.updateChange(owner, ch.id as number, {}, "push");
      return { change: ch.id, status: updated.status };
    } catch (e) {
      // Merging meanwhile, or nothing against main any more: the push stays in the activity.
      if (e instanceof HttpError) return { change: ch.id, ignored: e.message };
      throw e;
    }
  }

  /**
   * Submit on push: a pushed commit whose message carries a `Loom-Submit:`
   * trailer opens the task's change, so an agent with only git and a shell
   * needs no MCP or HTTP call to submit. The trailer's value (or the commit's
   * subject) is the title, the rest of the message the summary, and an
   * optional `Loom-Approach:` trailer explains a contest attempt.
   */
  private async submitOnPush(ws: any, p: Push) {
    if (!ws.task_id || !p.after) return { change: null };
    const task = this.sql.exec("SELECT assignee FROM tasks WHERE id = ?", ws.task_id).toArray()[0];
    const owner = task?.assignee ? this.sql.exec("SELECT id, name, role, paused FROM agents WHERE id = ?", task.assignee).toArray()[0] as unknown as Agent | undefined : undefined;
    if (!owner) return { change: null };
    let message = "";
    try {
      const w = await Workspace.open(this.remote(ws.name, await this.token(ws.name, "read")), "main", this.seed(), MERGE_HISTORY);
      message = (await w.log(p.after, 1))[0]?.message ?? "";
    } catch (e) {
      console.error("reading the pushed commit", ws.name, e);
      return { change: null };
    }
    const sub = submitTrailers(message);
    if (!sub) return { change: null };
    try {
      const ch = await this.submitChange(owner, { taskId: ws.task_id, title: sub.title, summary: sub.summary, approach: sub.approach, context: { via: "git push", commit: p.after } });
      return { change: ch.id, submitted: true, status: ch.status };
    } catch (e) {
      // Can't submit (out of scope, a contest attempt with no approach…): say why where the agent will look.
      if (!(e instanceof HttpError)) throw e;
      this.emit("change.submit_failed", { actor: owner.id, task: ws.task_id, to: owner.id, data: { via: "git push", commit: p.after, error: e.message } });
      return { change: null, error: e.message };
    }
  }

  // ── changes: the agent-native pull request ───────────────────────────────

  private async submitChange(actor: Agent, body: { taskId: number; title?: string; summary?: string; context?: any; approach?: string; baseChangeId?: number | null }) {
    const task = this.task(body.taskId);
    if (task.kind === "deliverable") throw new HttpError(400, `task ${body.taskId} is a deliverable task; use submit_deliverable instead of submit_change`);
    if (task.assignee !== actor.id) throw new HttpError(403, `task ${body.taskId} is assigned to ${task.assignee ? this.agentName(task.assignee as string) : "nobody"}, not to you (${actor.name}); claim it first`);
    if (body.summary != null) body = { ...body, summary: summaryOf(body.summary) };
    // A person comparing several attempts can't read five versions of the same code: each attempt says how it works.
    if (body.context != null) body = { ...body, context: contextOf(body.context) };
    const approach = String(body.approach ?? body.context?.approach ?? "").trim();
    if (approach) body = { ...body, context: { ...(body.context ?? {}), approach } };
    const inContest = this.openContest(body.taskId);
    if (inContest && approach.length > MAX_APPROACH)
      throw new HttpError(400, `keep the approach to two or three plain sentences (under ${MAX_APPROACH} characters) for a person who won't read the code: what your attempt does differently from the obvious way, and what it gives up. File lists, tool names and details go in summary`);
    if (inContest && approach.length < MIN_APPROACH && !this.sql.exec("SELECT 1 FROM changes WHERE task_id = ? AND status NOT IN ('merged','abandoned')", body.taskId).toArray().length)
      throw new HttpError(400, `task ${body.taskId} is an attempt in contest #${inContest.id}: explain your approach (approach: two or three plain sentences for a person who won't read the code: what your attempt does differently from the obvious way, and what it gives up), so people and voters can compare the attempts without reading every diff`);
    // Fair use: an account that landed its month's changes waits for the next month, or a bigger plan.
    const landed = await this.meter("changes", { gate: true });
    if (landed && !landed.ok) throw new HttpError(429, this.poolEmpty("changes", landed, "new changes can't be submitted"));
    const wsRow = this.sql.exec("SELECT * FROM workspaces WHERE name = ?", task.workspace).toArray()[0] as any;
    // Fail now rather than queue something the merge can never fetch.
    if (!wsRow || wsRow.status === "deleted")
      throw new HttpError(409, `task ${body.taskId}'s workspace ${task.workspace ?? "(none)"} was deleted after its last change landed; create_task for the follow-up work and submit it from the new task's workspace`);
    const analysis = await this.analyze(task.workspace);
    if (!analysis.files.length) throw new HttpError(400, "the workspace has no changes against main");
    this.assertInScope(actor, analysis.files.map((f) => f.path), "change");

    this.adoptIntents(body.taskId, actor.id, analysis.files);
    const existing = this.sql.exec("SELECT id FROM changes WHERE task_id = ? AND status NOT IN ('merged','abandoned')", body.taskId).toArray()[0];
    if (existing) return this.updateChange(actor, existing.id as number, body);
    const baseChangeId = body.baseChangeId === undefined ? null : body.baseChangeId;
    if (baseChangeId != null) {
      const check = this.checkBaseChange(null, baseChangeId);
      if (!check.ok) throw new HttpError(400, check.error);
    }
    const undeclared = this.undeclared(body.taskId, analysis.files, baseChangeId);

    const now = Date.now();
    this.assertChangeQuota(actor);

    const noReview = this.skipsReview(analysis.files);
    const status = (this.requiredApprovals > 0 && !noReview) || this.guardedFiles(analysis.files).length || this.openContest(body.taskId) || this.meta(`person_approves:t${body.taskId}`) === "1" ? "review" : "queued";
    const row = this.sql
      .exec(`INSERT INTO changes (task_id, agent_id, workspace, title, summary, head, base, base_version, status, files, undeclared, symbols, explained, created_at, updated_at, human, base_change_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        body.taskId, actor.id, task.workspace, body.title ?? task.title, body.summary ?? "", analysis.head, analysis.base, wsRow.base_version,
        status, JSON.stringify(analysis.files), JSON.stringify(undeclared), JSON.stringify(analysis.symbols), JSON.stringify(explanationsOf((body as any).explanations)), now, now, this.humanOf(actor.id), baseChangeId)
      .one();
    const id = row.id as number;
    this.sql.exec("UPDATE changes SET team = (SELECT team FROM tasks WHERE id = ?), skill_lint = ? WHERE id = ?", body.taskId, analysis.skillLint, id);
    this.sql.exec("UPDATE tasks SET status = 'in_review', updated_at = ? WHERE id = ?", now, body.taskId);
    await this.saveContext(id, actor, body, analysis.patch, analysis.head, analysis.snapshot);
    await this.checkChangeIntent(id, analysis.patch);
    this.emit("change.submitted", { actor: actor.id, task: body.taskId, change: id, data: { title: body.title ?? task.title, files: analysis.files, undeclared, status, ...(noReview && status === "queued" && this.requiredApprovals > 0 ? { noReview: this.noReviewPaths } : {}) } });
    this.lintNotice(id, body.taskId, actor.id, analysis.skillLint);
    // A reviewer can find the change, approve it and the queue land it while
    // the context is saved; then there's nothing left to ask for or enqueue.
    const current = this.change(id).status;
    if (current === "review") this.requestReview(id, actor.id);
    else if (current === "queued" && status === "queued") await this.enqueue(id);
    this.queueEvals(id);
    const contest = this.openContest(body.taskId);
    if (contest) this.contestEntered(contest.id as number);
    // Who already knows this code, so the author can ask them to review it.
    // A session streaming over OpenTelemetry becomes its trace now, linked to this change, before anyone reviews it.
    await this.flushOtlpFor();
    this.linkStreamedTraces(id);
    const traceAsk = this.traceAsk(actor, id);
    const hint = summaryHint(body.summary);
    const explainHint = this.unexplainedHint(id);
    return { ...this.change(id), suggestedReviewers: status === "review" ? await this.rankedCandidates(id, 3) : [], ...(traceAsk ? { traceAsk } : {}), ...(hint ? { summaryHint: hint } : {}), ...(explainHint ? { explainHint } : {}) };
  }

  private async updateChange(actor: Agent, id: number, body: { summary?: string; context?: any; title?: string; explanations?: unknown; baseChangeId?: number | null }, via: "push" | null = null) {
    if (body.summary != null) body = { ...body, summary: summaryOf(body.summary) };
    const ch = this.change(id);
    if (ch.agent_id !== actor.id) throw new HttpError(403, `change ${id} is ${this.agentName(ch.agent_id as string)}'s, not yours (${actor.name})`);
    if (ch.status === "merged" || ch.status === "merging") throw new HttpError(409, `change ${id} is ${ch.status}`);
    const analysis = await this.analyze(ch.workspace);
    // The merge queue may have taken the change while we were analyzing.
    if (["merged", "merging"].includes(this.change(id).status)) throw new HttpError(409, `change ${id} was merged meanwhile`);
    const outside = this.outOfScope(actor, analysis.files.map((f) => f.path));
    if (outside.length && via !== "push") this.assertInScope(actor, outside, "change");
    if (outside.length) {
      // A plain git push can't be refused, but it can't land either: back to its author.
      this.sql.exec("UPDATE changes SET status = 'changes_requested', head = ?, files = ?, updated_at = ? WHERE id = ?", analysis.head, JSON.stringify(analysis.files), Date.now(), id);
      this.emit("change.out_of_scope", { change: id, task: ch.task_id, to: ch.agent_id, data: { files: outside.slice(0, 20), allowed: this.limitsOf(actor).paths, advice: `Your push changes files outside the paths ${actor.name} may change (${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ", …" : ""}). Revert those files and push again, or ask an owner to widen your scope.` } });
      return { ...this.change(id), outOfScope: outside };
    }
    const baseChangeId = body.baseChangeId === undefined ? ((ch.base_change_id as number | null) ?? null) : body.baseChangeId;
    if (body.baseChangeId !== undefined && baseChangeId != null) {
      const check = this.checkBaseChange(id, baseChangeId);
      if (!check.ok) throw new HttpError(400, check.error);
    }
    const status = (this.requiredApprovals > 0 && !this.skipsReview(analysis.files)) || this.guardedFiles(analysis.files).length || this.openContest(ch.task_id) || this.personApproves(id) ? "review" : "queued";
    this.adoptIntents(ch.task_id, ch.agent_id, analysis.files);
    const explained = { ...ch.explained, ...explanationsOf(body.explanations) };
    this.sql.exec("UPDATE changes SET head = ?, base = ?, files = ?, undeclared = ?, symbols = ?, explained = ?, status = ?, summary = COALESCE(?, summary), conflicts = NULL, base_change_id = ?, skill_lint = ?, updated_at = ? WHERE id = ?",
      analysis.head, analysis.base, JSON.stringify(analysis.files), JSON.stringify(this.undeclared(ch.task_id, analysis.files, baseChangeId)), JSON.stringify(analysis.symbols), JSON.stringify(explained), status, body.summary ?? null, baseChangeId, analysis.skillLint, Date.now(), id);
    // An update (or a sync) without new context keeps what the author said
    // at submit; new context is merged over it, key by key.
    const prev = contextOf((await (await this.context.get(`${this.project}/changes/${id}/context.json`))?.json<{ context?: unknown }>())?.context);
    const context = { ...prev, ...contextOf(body.context) };
    await this.saveContext(id, actor, { ...body, context, summary: body.summary ?? ch.summary }, analysis.patch, analysis.head, analysis.snapshot);
    await this.checkChangeIntent(id, analysis.patch);
    const outdated = this.markOutdated(id, analysis.snapshot);
    this.emit("change.updated", { actor: actor.id, task: ch.task_id, change: id, data: { head: analysis.head, files: analysis.files, ...(via ? { via } : {}), ...(outdated.length ? { outdatedThreads: outdated } : {}) } });
    this.lintNotice(id, ch.task_id, ch.agent_id, analysis.skillLint);
    if (status === "review") {
      if (this.approval(id).ok && !this.openContest(ch.task_id)) {
        await this.maybeEnqueue(id);
      } else {
        this.requestReview(id, actor.id);
        this.askAgainAfterRework(ch, actor);
      }
    } else await this.enqueue(id);
    this.queueEvals(id);
    const contest = this.openContest(ch.task_id);
    if (contest) await this.settleContest(contest.id as number);
    await this.flushOtlpFor();
    this.linkStreamedTraces(id);
    const hint = body.summary != null ? summaryHint(body.summary) : null;
    const explainHint = this.unexplainedHint(id);
    return { ...this.change(id), openThreads: this.openThreadList(id), ...(hint ? { summaryHint: hint } : {}), ...(explainHint ? { explainHint } : {}) };
  }

  /**
   * A change that went back to its author and came back is a new round of
   * review. The people asked last round (or who reviewed it) are asked again,
   * so a person who was asked once, and whose request lapsed or went to the
   * review agent, sees it in their list instead of it slipping by silently.
   */
  private askAgainAfterRework(before: any, author: Agent) {
    const id = before.id as number;
    if (before.status === "review") return; // still the same round: a push while in review
    const rounds = this.sql.exec("SELECT COUNT(*) AS n FROM reviews WHERE change_id = ?", id).one().n as number;
    const asked = this.sql.exec("SELECT COUNT(*) AS n FROM review_requests WHERE change_id = ?", id).one().n as number;
    if (!rounds && !asked) return;
    const people = this.sql.exec(`SELECT DISTINCT a.id FROM agents a WHERE a.role = 'human' AND a.id != ? AND a.id != 'admin' AND (
        a.id IN (SELECT reviewer FROM review_requests WHERE change_id = ?) OR a.id IN (SELECT reviewer FROM reviews WHERE change_id = ?))`, author.id, id, id).toArray().map((r) => r.id as string);
    const last = this.sql.exec("SELECT reviewer FROM reviews WHERE change_id = ? AND verdict = 'request_changes' ORDER BY id DESC LIMIT 1", id).toArray()[0];
    const why = before.status === "checks_failed" ? "its checks failed" : before.status === "conflict" ? "it conflicted with main" : last ? `${this.agentName(last.reviewer as string)} asked for changes` : "it was reworked";
    for (const p of people) this.assignReviewer(id, p, author.id, `back for review after ${why}; you were asked last round`);
    this.emit("review.requeued", { actor: author.id, change: id, task: before.task_id, data: { from: before.status, why, askedAgain: people, askedAgainNames: people.map((p) => this.agentName(p)) } });
  }

  /** An attempt came in: once two are in, everyone who can vote hears about it. */
  private contestEntered(contestId: number) {
    const entries = this.contestEntries(contestId);
    const live = entries.filter((e) => e.change && e.change.status !== "closed");
    if (live.length < 2) return;
    const task = this.task(contestId);
    this.emit("contest.ready", { task: contestId, data: { title: task.title, attempts: live.map((e) => ({ change: e.change.id, agent: e.change.agent_id, agentName: this.agentName(e.change.agent_id) })), waitingOn: entries.filter((e) => !e.change && e.task.assignee).map((e) => this.agentName(e.task.assignee as string)), advice: "compare_attempts, then vote for the one that should land" } });
  }

  private guardedFiles(files: FileChange[]): string[] {
    const prot = this.protectedPaths;
    const rules = this.rulesProtected;
    return files.map((f) => f.path).filter((f) => prot.some((p) => matches(p, f)) || (rules && isRuleFile(f)));
  }

  /** Repo rule files (guides and skills) need a person's approval unless an owner turned that off (task 36). */
  private get rulesProtected(): boolean {
    return this.meta("rules_protected") !== "off";
  }

  /**
   * The task an intent is for. An intent without one never counts for any
   * change, so every file the agent then touches reads as outside its intent.
   * Agents leave it out (or spell it task_id); when they hold one task it can
   * only be that one, and when they hold several we ask rather than guess.
   */
  private intentTask(actor: Agent, body: Record<string, any>): number | undefined {
    const given = body.taskId ?? body.task_id ?? body.task;
    if (given != null && given !== "") {
      const id = Number(given);
      if (!Number.isInteger(id)) throw new HttpError(400, `taskId must be a task number, not ${JSON.stringify(given)}`);
      this.task(id);
      return id;
    }
    const held = this.sql.exec("SELECT id, title FROM tasks WHERE assignee = ? AND status NOT IN ('merged','abandoned') ORDER BY id", actor.id).toArray();
    if (held.length === 1) return held[0].id as number;
    if (held.length > 1) throw new HttpError(400, `pass taskId: you (${actor.name}) hold ${held.length} tasks (${held.map((t) => `#${t.id} ${t.title}`).join("; ")}). If sub-agents share your key, give each its own name with \`as\`.`);
    return undefined;
  }

  /**
   * Intents the author declared without a task, adopted by the task whose
   * change touches their paths, when the task has none of its own. Covers
   * intents declared before declare_intent filled the task in.
   */
  private adoptIntents(taskId: number, agentId: string, files: FileChange[]) {
    if (this.sql.exec("SELECT 1 FROM intents WHERE task_id = ? LIMIT 1", taskId).toArray().length) return;
    const loose = this.sql.exec("SELECT id, paths FROM intents WHERE task_id IS NULL AND agent_id = ? AND released_at IS NULL", agentId).toArray();
    for (const r of loose) {
      const paths = JSON.parse(r.paths as string) as string[];
      if (files.some((f) => paths.some((p) => matches(p, f.path)))) this.sql.exec("UPDATE intents SET task_id = ? WHERE id = ?", taskId, r.id);
    }
  }

  private checkBaseChange(changeId: number | null, baseChangeId: number | null | undefined) {
    return validateBaseChange(changeId, baseChangeId, (id) => {
      const row = this.sql.exec("SELECT id, base_change_id FROM changes WHERE id = ?", id).toArray()[0];
      if (!row) return null;
      return { id: row.id as number, baseChangeId: (row.base_change_id as number | null) ?? null };
    });
  }

  /** Files a change touches that its task never declared an intent for (excluding parent stack files). Lockfiles and ignore lists don't need declaring. */
  private undeclared(taskId: number, files: FileChange[], baseChangeId?: number | null): string[] {
    const declared = this.sql.exec("SELECT paths FROM intents WHERE task_id = ?", taskId).toArray().flatMap((r) => JSON.parse(r.paths as string) as string[]);
    const parentFiles: string[] = [];
    if (baseChangeId != null) {
      const parent = this.sql.exec("SELECT files FROM changes WHERE id = ?", baseChangeId).toArray()[0];
      if (parent?.files) {
        for (const f of JSON.parse(parent.files as string) as FileChange[]) parentFiles.push(f.path);
      }
    }
    return filterStackUndeclared(files.map((f) => f.path), declared, parentFiles, isHousekeeping);
  }

  private requestReview(id: number, author: string) {
    const reviewers = this.sql.exec("SELECT id FROM agents WHERE role = 'reviewer' AND id NOT IN (?, ?)", author, REVIEW_AGENT_ID).toArray();
    // If nobody takes it in time, Mergery's review agent will.
    if (this.reviewAgent.enabled) void this.armAlarm(Date.now() + this.reviewAgent.afterMinutes * 60_000 + 1000);
    this.emit("review.requested", { actor: author, change: id, task: this.change(id).task_id, data: { reviewers: reviewers.map((r) => r.id) } });
    const ch = this.change(id);
    const guarded = this.guardedFiles(ch.files);
    const prot = this.protectedPaths;
    const onlyRules = guarded.length > 0 && guarded.every((p) => isRuleFile(p) && !prot.some((g) => matches(g, p)));
    if (guarded.length) this.emit("approval.needs_human", { change: id, task: ch.task_id, data: { paths: guarded, reason: onlyRules ? "changes the repo's rules for agents (guides or skills); a person approves those" : "touches protected paths; a human must approve" } });
  }

  /** Head, merge base, changed files and patch of a workspace against main. */
  private async analyze(wsName: string) {
    const w = await this.openMain("read", undefined, MERGE_HISTORY);
    const main = (await w.head())!;
    const head = await w.fetchFrom("ws", this.remote(wsName, await this.token(wsName, "read")), "main", WS_DEPTH);
    const base = (await w.mergeBase(main, head)) ?? main;
    // What would land: main versus main-with-this-change-merged. This stays
    // right after the workspace has merged main into itself, where a plain
    // base..head diff can pick up other agents' work.
    const merged = await w.merge(main, head);
    const B = merged.tree ? await w.flatten(main) : await w.flatten(base);
    const H = merged.tree ? await w.flattenTree(merged.tree) : await w.flatten(head);
    const files = diffFlat(B, H);
    let patch = "";
    const symbols: Record<string, string[]> = {};
    let symbolBudget = 256 * 1024;
    // Both sides of every changed file, kept per head so a reviewer can see
    // what changed since they last looked.
    const snapshot: Snapshot = { before: {}, after: {} };
    for (const f of files) {
      const before = B.get(f.path), after = H.get(f.path);
      const a = before ? await w.readText(before.oid) : null, b = after ? await w.readText(after.oid) : null;
      patch += unifiedDiff(f.path, a, b);
      snapshot.before[f.path] = a;
      snapshot.after[f.path] = b;
      // Symbols feed reviewer routing; a change to thousands of files keeps the first ones (a SQLite value tops out at 2 MB).
      if (symbolBudget > 0) {
        const names = symbolsTouched(a, b);
        if (names.length) { symbols[f.path] = names; symbolBudget -= f.path.length + names.join().length + 8; }
      }
    }
    const skillLint = await this.lintSkills(w, H, files, head);
    return { head, base, files, patch, symbols, snapshot, skillLint };
  }

  /**
   * Lint the guides and skills a change touches, as main would read them with
   * the change landed. Only when a rule file changed, reading only rule-file
   * text; a lint that throws never fails the submit (it reports nothing).
   */
  private async lintSkills(w: Workspace, H: Map<string, { oid: string }>, changed: FileChange[], head: string): Promise<string | null> {
    if (!changed.some((f) => isRuleFile(f.path))) return null;
    try {
      const paths = [...H.keys()];
      const files: { path: string; text: string }[] = [];
      for (const path of paths.filter(lintReads).slice(0, 500)) {
        const bytes = await w.readBytes(H.get(path)!.oid);
        if (bytes.byteLength <= MAX_FILE_BYTES) files.push({ path, text: new TextDecoder().decode(bytes) });
      }
      const findings = lintRuleFiles(changed.map((f) => f.path), files, paths).slice(0, 100);
      return JSON.stringify({ head, findings });
    } catch (e) {
      console.error("skill lint", e);
      return null;
    }
  }

  /** Tell the author when the lint found errors: a skill harnesses can't load is easy to miss in a green change. */
  private lintNotice(id: number, task: number, author: string, lint: string | null) {
    const findings = lint ? (JSON.parse(lint).findings as { level: string }[]) : [];
    if (findings.some((f) => f.level === "error"))
      this.emit("skills.lint", { change: id, task, to: author, data: { change: id, findings, advice: "Fix the repo skill errors and push again: harnesses skip a skill whose front matter is missing or whose name doesn't match its folder." } });
  }

  private async saveContext(id: number, actor: Agent, body: { summary?: string; context?: any }, patch: string, head?: string, snapshot?: Snapshot) {
    const key = `${this.project}/changes/${id}`;
    await this.context.put(`${key}/patch.diff`, patch);
    if (head && snapshot) await this.context.put(`${key}/heads/${head}.json`, JSON.stringify(snapshot));
    await this.context.put(`${key}/context.json`, JSON.stringify({ agent: actor, summary: body.summary ?? "", context: body.context ?? {}, savedAt: new Date().toISOString() }, null, 2));
  }

  private async changeDetail(id: number) {
    const ch = this.change(id);
    const key = `${this.project}/changes/${id}`;
    const [patch, ctx] = await Promise.all([this.context.get(`${key}/patch.diff`), this.context.get(`${key}/context.json`)]);
    const reviews = this.sql.exec("SELECT * FROM reviews WHERE change_id = ? ORDER BY id", id).toArray().map((r) => ({ ...r, comments: JSON.parse(r.comments as string) }));
    const intents = this.sql.exec("SELECT * FROM intents WHERE task_id = ?", ch.task_id).toArray().map((r) => ({ ...r, paths: JSON.parse(r.paths as string) }));
    const task = this.task(ch.task_id);
    const text = patch ? await patch.text() : "";
    return {
      ...ch, agentName: this.agentName(ch.agent_id), human: this.humanRef((ch.human as string | null) ?? this.humanOf(ch.agent_id)), from: this.taskFrom(task).from, task, intents, reviews, approval: this.approval(id), contest: task.attempt ? task.parent : null,
      reverts: task.reverts ?? null, revertedBy: ch.status === "merged" ? this.revertOf(id) : null, evals: this.changeEvals(id), preview: await this.previewView(id),
      patch: text, context: ctx ? await ctx.json() : null,
      threads: this.reviewThreads(id), brief: this.briefFor(ch, text), attachments: this.attachmentsWhere("change_id = ?", id),
      traceCount: this.traceCount(id),
      skillLint: this.skillLintOf(ch),
      personAsk: this.personAskFor(id),
      reviewedHeads: this.sql.exec("SELECT reviewer, head, MAX(created_at) AS at FROM reviews WHERE change_id = ? AND COALESCE(vote, 0) = 0 GROUP BY reviewer, head ORDER BY at", id).toArray(),
    };
  }

  /** The repo skill lint at the change's current head (an out-of-scope push moves the head without linting). */
  private skillLintOf(ch: any) {
    return ch.skill_lint?.head === ch.head ? lintView(ch.skill_lint) : null;
  }

  /**
   * Why this change is in "Needs a person", if it is, and what the person
   * should do: the same items the dashboard lists, so the review page and the
   * dashboard can't disagree. The brief scores the diff alone; a change can
   * still wait on a person because an agent asked one, the project needs a
   * person's approval, or it is one attempt in a contest.
   */
  private personAskFor(id: number): { kind: string; why: string; todo: string }[] {
    const out: { kind: string; why: string; todo: string }[] = [];
    for (const it of this.attention(this.agentStates())) {
      const mine = it.change === id || (it.kind === "contest" && it.changes.some((x: any) => x.change === id));
      if (!mine) continue;
      if (it.kind === "approval") {
        const guarded = this.guardedFiles((it.files as string[]).map((path) => ({ path } as FileChange))).length > 0;
        out.push({ kind: "approval", why: guarded ? "It touches protected paths, so a person has to approve it before it lands." : "This task was set to need a person's approval before it lands.",
          todo: "Read the diff, then Approve it or Request changes with what to fix. Agents' approvals don't count here." });
      } else if (it.kind === "brief") {
        out.push({ kind: "brief", why: `The brief flagged it: ${(it.reasons as string[]).join("; ") || "several small risks add up"}.`,
          todo: "Look at the flagged files first, then Approve or Request changes. If it's fine for agents to review, approve it and they'll carry on." });
      } else if (it.kind === "review") {
        out.push({ kind: "review", why: `${this.agentName(it.agent) ?? it.agent} asked ${it.reviewer === "admin" ? "a person" : this.agentName(it.reviewer) ?? "a person"} to review it${it.reason && !/^asked by /i.test(it.reason) ? `: “${it.reason}”` : "."}`,
          todo: "Review it and Approve or Request changes. If an agent can do it instead, hand it back and Mergery asks an agent." });
      } else if (it.kind === "contest") {
        out.push({ kind: "contest", why: "It is one of several attempts at the same task, and only one lands.",
          todo: `Compare the attempts in contest #${it.contest} and pick the one that should land.` });
      } else if (it.kind === "stuck" && it.action === "review") {
        out.push({ kind: "stuck", why: `Its review is stuck: ${it.reason}.`, todo: "Review it yourself, or connect another agent that can review it." });
      }
    }
    return out;
  }

  // ── review threads, the brief, and what changed since a review ──────────

  /** A change's line comments as threads: replies, resolved or not, outdated once the line changed. */
  private reviewThreads(changeId: number) {
    return this.sql.exec("SELECT id FROM threads WHERE kind = 'review' AND change_id = ? ORDER BY id", changeId).toArray()
      .map((r) => { const t = this.thread(r.id as number); return { ...t, outdated: !!t.outdated, resolvedByName: this.agentName(t.resolved_by) }; });
  }

  /** Open blocking threads, as an author agent needs them: where, what, and what to call. */
  private openThreadList(changeId: number) {
    return this.reviewThreads(changeId).filter((t) => t.status === "open" && t.blocking)
      .map((t) => ({ thread: t.id, path: t.path, line: t.line, ...(t.trace_id ? { step: { trace: t.trace_id, seq: t.trace_seq }, on: "a decision in your session trace: answer why, or change course" } : {}), by: t.createdByName, says: t.posts.at(-1)?.body, outdated: t.outdated, advice: "fix it, then resolve_thread (or reply_thread if you disagree)" }));
  }

  /** An agent's id from its id or name (the name itself when nobody has it). */
  private resolveAgent(idOrName: string): string {
    return (this.sql.exec("SELECT id FROM agents WHERE id = ? OR name = ?", idOrName, idOrName).toArray()[0]?.id as string) ?? idOrName;
  }

  private openBlockingThreads(changeId: number): number {
    return this.sql.exec("SELECT COUNT(*) AS n FROM threads WHERE kind = 'review' AND change_id = ? AND status = 'open' AND blocking = 1", changeId).one().n as number;
  }

  private async snapshotOf(changeId: number, head: string): Promise<Snapshot | null> {
    const o = await this.context.get(`${this.project}/changes/${changeId}/heads/${head}.json`);
    return o ? await o.json<Snapshot>() : null;
  }

  /** Threads whose line no longer reads as it did when the comment was written. */
  private markOutdated(changeId: number, snap: Snapshot): number[] {
    const out: number[] = [];
    for (const t of this.sql.exec("SELECT id, path, line, line_text FROM threads WHERE kind = 'review' AND change_id = ? AND status = 'open' AND COALESCE(outdated, 0) = 0", changeId).toArray()) {
      if (!t.path) continue;
      const now = snap.after[t.path as string];
      const line = now == null || !t.line ? null : now.split("\n")[(t.line as number) - 1] ?? null;
      if (!((t.path as string) in snap.after) || (t.line && line !== t.line_text)) {
        this.sql.exec("UPDATE threads SET outdated = 1 WHERE id = ?", t.id);
        out.push(t.id as number);
      }
    }
    return out;
  }

  /** Where a reviewer should look, and whether a person needs to. */
  /** Why each file is in the change, in the author's words: from submit or update_change, else from their intents' reasons. */
  private explainedFor(ch: any): Record<string, string> {
    const out: Record<string, string> = {};
    const intents = this.sql.exec("SELECT paths, reasons FROM intents WHERE task_id = ? AND reasons IS NOT NULL", ch.task_id).toArray();
    for (const f of ch.files as FileChange[]) {
      for (const i of intents) {
        const why = JSON.parse(i.reasons as string) as Record<string, string>;
        const hit = Object.keys(why).find((p) => matches(p, f.path));
        if (hit) out[f.path] = why[hit];
      }
    }
    return { ...out, ...(ch.explained ?? {}) };
  }

  private briefFor(ch: any, patch: string) {
    const files: FileChange[] = ch.files;
    const paths = files.map((f) => f.path);
    const stats = fileStats(patch);
    const statOf = new Map(stats.map((s) => [s.path, s]));
    const knownBy: Record<string, string[]> = {};
    const authorKnows: string[] = [];
    if (paths.length) {
      // One JSON parameter, not one per path: Durable Object SQL takes at most 100 parameters.
      const rows = this.sql.exec("SELECT agent_id, path FROM familiarity WHERE kind = 'wrote' AND symbol = '' AND path IN (SELECT value FROM json_each(?)) ORDER BY n DESC", JSON.stringify(paths)).toArray();
      for (const r of rows) {
        if (r.agent_id === ch.agent_id) authorKnows.push(r.path as string);
        else (knownBy[r.path as string] ??= []).push(this.agentName(r.agent_id as string) ?? (r.agent_id as string));
      }
    }
    // Attempts at the same contest overlap by design; that isn't other agents on the same files.
    const contest = ch.task_id ? this.openContest(ch.task_id) : null;
    const siblings = new Set<number>(contest ? this.contestAttempts(contest.id as number).map((t) => t.id as number) : []);
    const brief = buildBrief({
      author: this.agentName(ch.agent_id) ?? ch.agent_id,
      files: paths.map((p) => statOf.get(p) ?? { path: p, added: 0, removed: 0 }),
      undeclared: ch.undeclared, guarded: this.guardedFiles(files),
      checks: ch.checks, checksConfigured: !!this.checks, mainHasTests: this.mainTests !== 0,
      // Only intents declared before the change last moved (submitted, updated, reviewed): a task started on the same
      // files after that is the later task's overlap to sort out, not a risk in what the reviewer is reading.
      othersIntents: this.activeIntents(ch.agent_id).filter((i) => !siblings.has(i.task_id) && !((i.created_at as number) > (ch.updated_at as number))).map((i) => ({ paths: i.paths, agent: this.agentName(i.agent_id) ?? i.agent_id })),
      knownBy, authorKnows,
      explained: this.explainedFor(ch),
      sentBack: this.sql.exec("SELECT COUNT(*) AS n FROM reviews WHERE change_id = ? AND verdict = 'request_changes'", ch.id).one().n as number,
      openThreads: this.openBlockingThreads(ch.id),
      intentCheck: ch.intent_check?.head === ch.head ? ch.intent_check : null,
      skillLint: this.skillLintOf(ch),
    });
    // The deputy cleared it for the humans at this commit (never protected paths or failing checks).
    if (brief.needsPerson && !brief.reasons.some((r) => r.kind === "protected" || (r.kind === "checks" && ch.checks && !ch.checks.ok))
      && this.sql.exec("SELECT 1 FROM reviews WHERE change_id = ? AND reviewer = ? AND head = ? AND verdict = 'approve'", ch.id, DELEGATE_ID, ch.head).toArray().length) {
      brief.needsPerson = false;
      brief.verdict = `${this.delegateConfig.name} cleared this for the humans; agents can review the rest. It was flagged: ${brief.verdict.replace(/^Needs a person:?\s*/, "")}`;
    }
    return brief;
  }

  /**
   * What changed in a change between two of its heads: by default from the
   * last head this reviewer reviewed to the current one.
   */
  private async interdiff(id: number, q: URLSearchParams) {
    const ch = this.change(id);
    let from = q.get("from");
    const reviewer = q.get("reviewer");
    if (!from && reviewer) {
      const r = this.sql.exec("SELECT head FROM reviews WHERE change_id = ? AND reviewer = ? AND COALESCE(vote, 0) = 0 ORDER BY id DESC LIMIT 1", id, this.resolveAgent(reviewer)).toArray()[0];
      from = (r?.head as string) ?? null;
    }
    const to = (q.get("to") ?? ch.head) as string;
    if (!from) return { available: false, why: "nothing to compare with: no earlier review of this change by that reviewer" };
    if (from === to) return { available: true, from, to, files: [], patch: "", note: "Nothing changed since that review." };
    const [a, b] = await Promise.all([this.snapshotOf(id, from), this.snapshotOf(id, to)]);
    if (!a || !b) return { available: false, from, to, why: "Mergery didn't keep that version of the change (it predates per-version history)" };
    let patch = "";
    const files: string[] = [];
    for (const path of [...new Set([...Object.keys(a.after), ...Object.keys(b.after)])].sort()) {
      // A file the change no longer touches reads as main has it now.
      const was = path in a.after ? a.after[path] : (b.before[path] ?? null);
      const now = path in b.after ? b.after[path] : (a.before[path] ?? null);
      if (was === now) continue;
      const d = unifiedDiff(path, was, now);
      if (d) { patch += d; files.push(path); }
    }
    return { available: true, from, to, files, patch };
  }

  /** Changes waiting on review, riskiest first: the review inbox. */
  private async reviewQueue(actor: string | null) {
    const rows = this.sql.exec("SELECT id FROM changes WHERE status IN ('review','changes_requested') ORDER BY updated_at DESC LIMIT 60").toArray();
    const out = await Promise.all(rows.map(async (r) => {
      const ch = this.change(r.id as number);
      const patch = await (await this.context.get(`${this.project}/changes/${ch.id}/patch.diff`))?.text() ?? "";
      const brief = this.briefFor(ch, patch);
      const asked = actor ? this.sql.exec("SELECT status FROM review_requests WHERE change_id = ? AND reviewer = ? AND status IN ('open','accepted')", ch.id, actor).toArray()[0] : null;
      const mine = actor ? this.sql.exec("SELECT verdict, head FROM reviews WHERE change_id = ? AND reviewer = ? ORDER BY id DESC LIMIT 1", ch.id, actor).toArray()[0] : null;
      return {
        id: ch.id, title: ch.title, status: ch.status, agent: ch.agent_id, agentName: this.agentName(ch.agent_id), updated_at: ch.updated_at,
        files: (ch.files as FileChange[]).length, ...this.patchStats(patch),
        needsPerson: brief.needsPerson, verdict: brief.verdict, score: brief.score, reasons: brief.reasons.filter((x) => x.kind !== "ok").map((x) => x.text),
        approval: this.approval(ch.id), openThreads: this.openBlockingThreads(ch.id),
        reviewers: this.sql.exec("SELECT reviewer, status FROM review_requests WHERE change_id = ? AND status IN ('open','accepted')", ch.id).toArray().map((x) => ({ agent: x.reviewer as string, name: this.agentName(x.reviewer as string), status: x.status === "accepted" ? "reviewing" : "asked" })),
        askedOfYou: !!asked, yourReview: mine ? { verdict: mine.verdict, current: mine.head === ch.head } : null,
      };
    }));
    return out.sort((x, y) => Number(y.askedOfYou) - Number(x.askedOfYou) || Number(y.needsPerson) - Number(x.needsPerson) || y.score - x.score);
  }

  private async review(actor: Agent, id: number, body: { verdict: "approve" | "request_changes" | "comment"; body?: string; mode?: "code" | "intent"; comments?: { path?: string; line?: number; step?: { trace: number; seq: number }; body: string; blocking?: boolean }[] }) {
    const ch = this.change(id);
    if (!["approve", "request_changes", "comment"].includes(body.verdict)) throw new HttpError(400, "verdict must be approve, request_changes or comment");
    if (body.mode != null && !["code", "intent"].includes(body.mode)) throw new HttpError(400, "mode must be code (you read the diff) or intent (you judged what was asked and decided, from the session traces)");
    const mode = body.mode ?? null;
    if (ch.agent_id === actor.id) throw new HttpError(403, "agents cannot review their own change");
    // A review can't change what already happened; it used to flip merged and
    // closed changes to "changes requested" (and cost the author a landed change).
    if (["merged", "merging", "closed", "abandoned"].includes(ch.status)) {
      throw new HttpError(409, `change ${id} is ${ch.status}, so a review can't change it${ch.status === "merged" ? "; if something in it needs fixing, create_task for the fix" : ""}`);
    }
    // A comment sits on a line of a file (path, line) or on a step of the agent's session trace (step: {trace, seq}),
    // to question a decision rather than the code it produced.
    for (const x of body.comments ?? []) {
      if (x?.step && !(Number.isInteger(x.step.trace) && Number.isInteger(x.step.seq))) throw new HttpError(400, "a comment's step is {trace, seq}: the trace id and step number the Intent view shows");
    }
    const comments = (body.comments ?? []).filter((x) => x && (x.path || x.step) && x.body);
    this.sql.exec("INSERT INTO reviews (change_id, reviewer, verdict, body, comments, head, created_at, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, actor.id, body.verdict, body.body ?? "", JSON.stringify(comments), ch.head, Date.now(), mode);
    // Each line comment opens a thread the author answers. Comments that come
    // with a request for changes must be resolved before the change merges.
    const snap = comments.length ? await this.snapshotOf(id, ch.head) : null;
    const threads = comments.map((x) => {
      const t = this.openThread(actor, { silent: true, kind: "review", changeId: id, path: x.path, line: x.line, body: x.body, to: ch.agent_id });
      const lineText = x.line && x.path ? snap?.after[x.path]?.split("\n")[x.line - 1] ?? null : null;
      this.sql.exec("UPDATE threads SET head = ?, line_text = ?, blocking = ?, trace_id = ?, trace_seq = ? WHERE id = ?", ch.head, lineText, (x.blocking ?? body.verdict === "request_changes") ? 1 : 0, x.step?.trace ?? null, x.step?.seq ?? null, t.id);
      return t.id as number;
    });
    // Approving settles the approver's own open threads.
    if (body.verdict === "approve") {
      for (const t of this.sql.exec("SELECT id FROM threads WHERE kind = 'review' AND change_id = ? AND created_by = ? AND status = 'open'", id, actor.id).toArray()) {
        this.sql.exec("UPDATE threads SET status = 'resolved', resolved_by = ?, updated_at = ? WHERE id = ?", actor.id, Date.now(), t.id);
      }
    }
    this.emit("review.submitted", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { verdict: body.verdict, mode, body: body.body ?? "", comments, threads } });
    this.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND reviewer = ? AND status IN ('open','accepted')", Date.now(), id, actor.id);
    if (body.verdict !== "comment") this.learn(actor.id, "reviewed", ch.files, ch.symbols);
    if (body.verdict === "request_changes") {
      this.sql.exec("UPDATE changes SET status = 'changes_requested', updated_at = ? WHERE id = ?", Date.now(), id);
      if (actor.role === "human" && body.body) {
        const lined = comments.filter((x) => x.path).map((x) => x.path as string);
        const paths = lined.length ? [...new Set(lined)] : (ch.files as FileChange[]).map((f) => f.path);
        this.recordDecision("review", actor, { question: `Change #${id}: ${ch.title}`, decision: body.body, paths, task: ch.task_id, change: id });
      }
    } else if (ch.status === "review") {
      // An approval, or the last reviewer still at it finishing with a comment.
      await this.maybeEnqueue(id);
    }
    const now = this.change(id);
    const approval = this.approval(id);
    const next = now.status === "queued" || now.status === "merging" ? "In the merge queue; it lands on its own."
      : now.status === "changes_requested" ? "Sent back to the author."
      : this.openContest(now.task_id) ? "An attempt in an open contest: it lands only if it wins (compare_attempts, then vote)."
      : approval.outsideNeeded ? `${approval.weight >= approval.needed ? "Approved" : `${approval.weight} of ${approval.needed} approval weight so far, all`} from inside team "${approval.team?.name}" (teammates count half); it needs one approval from outside the team (another agent, the review agent or a person), since teammates agree for the same reasons.`
      : approval.humanNeeded ? (approval.guarded.length ? `Waiting for a person to approve: it touches protected paths (${approval.guarded.join(", ")}).` : "Waiting for a person to approve: Mergery opened this revert by itself after a bisect.")
      : approval.reviewing.length && approval.weight >= approval.needed ? `Approved; it merges once ${approval.reviewing.join(", ")} finish${approval.reviewing.length === 1 ? "es" : ""} reviewing (or their time runs out).`
      : approval.openThreads && approval.weight >= approval.needed ? `Approved, but ${approval.openThreads} review thread${approval.openThreads === 1 ? "" : "s"} must be resolved before it merges.`
      : `Waiting for more approval: ${approval.weight} of ${approval.needed} needed.`;
    return { recorded: { change: id, verdict: body.verdict, mode, atHead: ch.head }, id, status: now.status, approval, threads, next };
  }

  /** Queue a change once it has enough approval weight (a human's approval, if it touches protected paths). */
  private async maybeEnqueue(id: number) {
    const ch = this.change(id);
    if (ch.status !== "review") return;
    const contest = this.openContest(ch.task_id);
    if (contest) return this.settleContest(contest.id as number);
    if (this.approval(id).ok) await this.enqueue(id);
  }

  // ── track records: how each agent's work and judgment turned out ─────────

  private get approvalMode(): "weighted" | "count" {
    return this.meta("approval_mode") === "count" ? "count" : "weighted";
  }

  private trackRecord(agent: string): TrackRecord {
    const n = (sql: string, ...args: SqlStorageValue[]) => this.sql.exec(sql, ...args).one().n as number;
    const humanObjection = `EXISTS (SELECT 1 FROM reviews h JOIN agents p ON p.id = h.reviewer WHERE h.change_id = r.change_id AND h.verdict = 'request_changes' AND p.role = 'human' AND h.head = r.head AND h.id > r.id)`;
    return {
      ...EMPTY_RECORD,
      landed: n("SELECT COUNT(*) AS n FROM changes WHERE agent_id = ? AND status = 'merged'", agent),
      firstPass: n("SELECT COUNT(*) AS n FROM changes c WHERE c.agent_id = ? AND c.status = 'merged' AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.change_id = c.id AND r.verdict = 'request_changes')", agent),
      closed: n("SELECT COUNT(*) AS n FROM changes WHERE agent_id = ? AND status = 'closed'", agent),
      sentBack: n("SELECT COUNT(*) AS n FROM reviews r JOIN changes c ON c.id = r.change_id WHERE c.agent_id = ? AND r.verdict = 'request_changes'", agent),
      conflicts: n("SELECT COUNT(*) AS n FROM events WHERE type = 'change.conflict' AND to_agent = ?", agent),
      approvalsLanded: n(`SELECT COUNT(DISTINCT r.change_id) AS n FROM reviews r JOIN changes c ON c.id = r.change_id WHERE r.reviewer = ? AND r.verdict = 'approve' AND COALESCE(r.vote, 0) = 0 AND c.status = 'merged' AND NOT ${humanObjection}`, agent),
      approvalsMissed: n(`SELECT COUNT(DISTINCT r.change_id) AS n FROM reviews r JOIN changes c ON c.id = r.change_id WHERE r.reviewer = ? AND r.verdict = 'approve' AND COALESCE(r.vote, 0) = 0 AND (c.status = 'closed' OR ${humanObjection})`, agent),
      objectionsUpheld: n("SELECT COUNT(*) AS n FROM reviews r JOIN changes c ON c.id = r.change_id WHERE r.reviewer = ? AND r.verdict = 'request_changes' AND (c.head != r.head OR c.status = 'closed')", agent),
      objectionsOverruled: n("SELECT COUNT(*) AS n FROM reviews r JOIN changes c ON c.id = r.change_id WHERE r.reviewer = ? AND r.verdict = 'request_changes' AND c.status = 'merged' AND c.head = r.head", agent),
      votesWon: n("SELECT COUNT(*) AS n FROM contest_votes v JOIN tasks t ON t.id = v.contest WHERE v.voter = ? AND t.winner IS NOT NULL AND v.change_id = t.winner", agent),
      votesLost: n("SELECT COUNT(*) AS n FROM contest_votes v JOIN tasks t ON t.id = v.contest WHERE v.voter = ? AND t.winner IS NOT NULL AND v.change_id != t.winner", agent),
    };
  }

  /** What an approval or vote by this agent counts for. People always count for 1. */
  private weightOf(agent: string): number {
    if (this.approvalMode === "count" || agent === "admin" || agent === DELEGATE_ID) return 1;
    const role = this.sql.exec("SELECT role FROM agents WHERE id = ?", agent).toArray()[0]?.role;
    if (role === "human") return 1;
    return trust(this.trackRecord(agent)).weight;
  }

  /** Where a change stands on approvals: who approved its current commit, what each counts for, and what's still needed. */
  private approval(id: number) {
    const ch = this.change(id);
    const rows = this.sql.exec("SELECT DISTINCT r.reviewer, a.role FROM reviews r LEFT JOIN agents a ON a.id = r.reviewer WHERE r.change_id = ? AND r.verdict = 'approve' AND r.head = ?", id, ch.head).toArray();
    const noReview = this.skipsReview(ch.files);
    const needed = noReview ? 0 : this.requiredApprovals;
    // A team's change: teammates count for half, and one approval has to come from outside the team.
    const mates = ch.team ? this.teamMates(ch.team as number) : new Set<string>();
    const { approvers, outsideNeeded } = teamApproval(rows.map((r) => ({ agent: r.reviewer as string, name: this.agentName(r.reviewer as string), human: r.role === "human" || r.reviewer === "admin", weight: this.weightOf(r.reviewer as string) })), mates, needed);
    const weight = Math.round(approvers.reduce((sum, a) => sum + a.weight, 0) * 100) / 100;
    const guarded = this.guardedFiles(ch.files);
    const humanNeeded = (guarded.length > 0 || this.personApproves(id)) && !approvers.some((a) => a.human);
    const openThreads = this.threadsMustResolve ? this.openBlockingThreads(id) : 0;
    // An agent that said it's reviewing gets to finish (until its deadline):
    // in gemma-4-kaggle a change merged a second after its first approval
    // while three reviewers who would have caught its bug were still at it.
    const reviewing = this.sql.exec(`SELECT r.reviewer FROM review_requests r JOIN agents a ON a.id = r.reviewer
        WHERE r.change_id = ? AND r.status = 'accepted' AND a.role != 'human' AND r.deadline > ?`, id, Date.now()).toArray()
      .map((r) => this.agentName(r.reviewer as string) ?? (r.reviewer as string));
    const team = ch.team ? { id: ch.team as number, name: (this.sql.exec("SELECT name FROM teams WHERE id = ?", ch.team).toArray()[0]?.name as string) ?? `#${ch.team}` } : null;
    // Rule files (guides, skills) the change touches: the Rules badge on the change page.
    const rules = (ch.files as FileChange[]).map((f) => f.path).filter(isRuleFile);
    return { mode: this.approvalMode, needed, noReview, weight, approvers, humanNeeded, guarded, rules, openThreads, reviewing, team, outsideNeeded, ok: weight >= needed && !humanNeeded && !outsideNeeded && !openThreads && !reviewing.length };
  }

  /** A person-readable track record and the weight it earns. */
  private trustOf(agent: string) {
    const record = this.trackRecord(agent);
    return { ...trust(record), record };
  }

  // ── contests: several agents attempt one task, the best attempt lands ────

  /** The open contest a task is an attempt in, if any. */
  private openContest(taskId: number) {
    const t = this.sql.exec("SELECT p.* FROM tasks c JOIN tasks p ON p.id = c.parent WHERE c.id = ? AND c.attempt = 1 AND p.contest_status = 'open'", taskId).toArray()[0];
    return t ?? null;
  }

  private contestAttempts(contestId: number) {
    return this.sql.exec("SELECT * FROM tasks WHERE parent = ? AND attempt = 1 ORDER BY id", contestId).toArray();
  }

  /** The live change of each attempt that has one. */
  private contestEntries(contestId: number) {
    return this.contestAttempts(contestId).map((t) => {
      const c = this.sql.exec("SELECT id FROM changes WHERE task_id = ? ORDER BY id DESC LIMIT 1", t.id).toArray()[0];
      return { task: t, change: c ? this.change(c.id as number) : null };
    });
  }

  private patchStats(patch: string) {
    let added = 0, removed = 0;
    for (const line of patch.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) added++;
      else if (line.startsWith("-") && !line.startsWith("---")) removed++;
    }
    return { added, removed };
  }

  /** Everything needed to compare a contest's attempts side by side and vote. */
  /** A contest by its own id or by one of its attempts'. */
  private contestId(id: number): number {
    const t = this.task(id);
    return t.attempt ? (t.parent as number) : id;
  }

  private async contest(contestId: number) {
    contestId = this.contestId(contestId);
    const task = this.task(contestId);
    if (!task.attempts) throw new HttpError(404, `task ${contestId} is not a contest; create one with attempts`);
    const entries = this.contestEntries(contestId);
    const votes = teamVoteWeights(this.sql.exec("SELECT * FROM contest_votes WHERE contest = ? ORDER BY created_at", contestId).toArray()
      .map((v) => ({ voter: v.voter as string, voterName: this.agentName(v.voter as string), change: v.change_id as number, reason: v.reason as string, weight: this.weightOf(v.voter as string), at: v.created_at })), this.voterTeams());
    const live = new Set(entries.filter((e) => e.change && e.change.status !== "closed").map((e) => e.change!.id as number));
    const standings = tally(votes.filter((v) => live.has(v.change)).map((v) => ({ candidate: v.change, weight: v.weight })));
    const everyVote = tally(votes.map((v) => ({ candidate: v.change, weight: v.weight })));
    const attempts = await Promise.all(entries.map(async (e) => {
      const ch = e.change;
      let detail: any = null;
      if (ch) {
        const key = `${this.project}/changes/${ch.id}`;
        const [patch, ctx] = await Promise.all([this.context.get(`${key}/patch.diff`), this.context.get(`${key}/context.json`)]);
        const text = patch ? await patch.text() : "";
        const saved = ctx ? ((await ctx.json()) as any) : null;
        const reviews = this.sql.exec("SELECT reviewer, verdict, body, vote FROM reviews WHERE change_id = ? AND head = ? ORDER BY id", ch.id, ch.head).toArray()
          .map((r) => ({ by: this.agentName(r.reviewer as string), verdict: r.verdict, body: r.body, vote: !!r.vote }));
        detail = {
          id: ch.id, status: ch.status, title: ch.title, summary: ch.summary, files: (ch.files as FileChange[]).map((f) => f.path), undeclared: ch.undeclared,
          ...this.patchStats(text), patch: text.length > 40_000 ? `${text.slice(0, 40_000)}\n… (truncated; get_change for all of it)` : text,
          approach: saved?.context?.approach ?? null, context: saved?.context ?? null, reviews, votes: everyVote.find((s) => s.candidate === ch.id) ?? { weight: 0, votes: 0 },
          checks: ch.checks, brief: this.briefFor(ch, text), openThreads: this.openBlockingThreads(ch.id),
        };
      }
      const who = this.agentName((e.task.assignee ?? ch?.agent_id ?? null) as string | null);
      return { attempt: ch ? `change #${ch.id} by ${who} (attempt task #${e.task.id})` : `attempt task #${e.task.id}: ${e.task.assignee ? `${who} is working on it` : "not claimed yet"}`, task: e.task.id, title: e.task.title, status: e.task.status, agent: e.task.assignee ?? ch?.agent_id ?? null, agentName: this.agentName((e.task.assignee ?? ch?.agent_id ?? null) as string | null), change: detail };
    }));
    return {
      contest: { id: task.id, title: task.title, description: task.description, status: task.contest_status, winner: task.winner ?? null, attempts: task.attempts, quorum: this.contestQuorum },
      attempts, votes, standings,
      howToVote: task.contest_status === "open" ? "Compare the attempts, then call vote with the change you think should land and why. Authors of attempts can't vote. The attempt with the most vote weight wins once every attempt being worked on is in and the leader has at least the quorum." : null,
    };
  }

  /** Vote weight the leading attempt needs: two ordinary votes, or more if the project asks for more approvals. */
  /** Open contests, and ones decided in the last hour, for the dashboard. */
  private contestSummaries() {
    const rows = this.sql.exec("SELECT id FROM tasks WHERE attempts IS NOT NULL AND (contest_status = 'open' OR updated_at > ?) ORDER BY id DESC LIMIT 6", Date.now() - 3600_000).toArray();
    return rows.map((r) => {
      const t = this.task(r.id as number);
      const entries = this.contestEntries(t.id);
      const votes = this.sql.exec("SELECT voter, change_id FROM contest_votes WHERE contest = ?", t.id).toArray();
      const standings = tally(teamVoteWeights(votes.map((v) => ({ voter: v.voter as string, candidate: v.change_id as number, weight: this.weightOf(v.voter as string) })), this.voterTeams()));
      return {
        id: t.id, title: t.title, status: t.contest_status, winner: t.winner ?? null, quorum: this.contestQuorum,
        attempts: entries.map((e) => ({ task: e.task.id, agent: (e.task.assignee ?? e.change?.agent_id ?? null) as string | null, change: e.change?.id ?? null, status: e.change?.status ?? e.task.status, weight: standings.find((s) => s.candidate === e.change?.id)?.weight ?? 0 })),
        votes: votes.length,
      };
    });
  }

  private get contestQuorum(): number {
    return Math.max(2, this.requiredApprovals);
  }

  private async vote(actor: Agent, contestId: number, body: { changeId: number; reason?: string }) {
    contestId = this.contestId(contestId);
    const task = this.task(contestId);
    if (!task.attempts) throw new HttpError(404, `task ${contestId} is not a contest`);
    if (task.contest_status !== "open") throw new HttpError(409, `contest ${contestId} is already decided`);
    if (!body.reason?.trim()) throw new HttpError(400, "say why: reason is required, and it is kept as the record of why this attempt won");
    const entries = this.contestEntries(contestId);
    const entry = entries.find((e) => e.change?.id === Number(body.changeId));
    if (!entry || entry.change.status === "closed") throw new HttpError(400, `change ${body.changeId} is not a live attempt in contest ${contestId}`);
    if (entries.some((e) => e.task.assignee === actor.id || e.change?.agent_id === actor.id)) throw new HttpError(403, "authors of an attempt can't vote in its contest");
    const ch = entry.change;
    this.sql.exec("INSERT OR REPLACE INTO contest_votes (contest, voter, change_id, reason, created_at) VALUES (?, ?, ?, ?, ?)", contestId, actor.id, ch.id, body.reason, Date.now());
    // A vote for an attempt is also an approval of it, at the commit the voter saw.
    this.sql.exec("DELETE FROM reviews WHERE vote = 1 AND reviewer = ? AND change_id IN (SELECT c.id FROM changes c JOIN tasks t ON t.id = c.task_id WHERE t.parent = ?)", actor.id, contestId);
    this.sql.exec("INSERT INTO reviews (change_id, reviewer, verdict, body, comments, head, created_at, vote) VALUES (?, ?, 'approve', ?, '[]', ?, ?, 1)", ch.id, actor.id, `Voted for this attempt: ${body.reason}`, ch.head, Date.now());
    // Comparing the attempts is the review: the voter's review requests on every attempt are answered.
    this.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE reviewer = ? AND status IN ('open','accepted') AND change_id IN (SELECT c.id FROM changes c JOIN tasks t ON t.id = c.task_id WHERE t.parent = ?)", Date.now(), actor.id, contestId);
    this.emit("contest.voted", { actor: actor.id, task: contestId, change: ch.id, data: { change: ch.id, reason: body.reason, weight: this.weightOf(actor.id) } });
    await this.settleContest(contestId);
    // The vote's outcome, without every patch again (compare_attempts has those).
    const view = await this.contest(contestId);
    const decided = view.contest.status === "decided";
    return {
      voted: { change: ch.id, weight: this.weightOf(actor.id) },
      contest: view.contest, standings: view.standings,
      next: decided ? `Decided: change #${view.contest.winner} wins and goes to the merge queue.` : `Open: the leader needs ${view.contest.quorum} vote weight and a clear lead once every attempt is in. You can change your vote until then.`,
    };
  }

  /** Decide a contest when the votes are in: every attempt being worked on has a change, and the leader has the quorum and a clear lead. */
  private async settleContest(contestId: number) {
    const task = this.task(contestId);
    if (task.contest_status !== "open") return;
    const entries = this.contestEntries(contestId);
    const live = entries.filter((e) => e.change && ["review", "changes_requested"].includes(e.change.status));
    const working = entries.filter((e) => !e.change && e.task.assignee && this.isPresent(e.task.assignee as string));
    if (live.length < 2 || working.length) return;
    const ids = new Set(live.map((e) => e.change.id as number));
    const votes = this.sql.exec("SELECT voter, change_id FROM contest_votes WHERE contest = ?", contestId).toArray()
      .filter((v) => ids.has(v.change_id as number))
      .map((v) => ({ voter: v.voter as string, candidate: v.change_id as number, weight: this.weightOf(v.voter as string) }));
    // One team's votes count once between them, so a team can't outvote others by adding members.
    const [first, second] = tally(teamVoteWeights(votes, this.voterTeams()));
    if (!first || first.weight < this.contestQuorum || (second && second.weight >= first.weight)) return;
    await this.decideContest(contestId, first.candidate, null, `won the vote, ${first.weight} to ${second?.weight ?? 0}`);
  }

  /** A person picks the attempt that lands, whatever the votes say. */
  private async pick(actor: Agent, contestId: number, body: { changeId: number; note?: string }) {
    contestId = this.contestId(contestId);
    const task = this.task(contestId);
    if (task.contest_status !== "open") throw new HttpError(409, `contest ${contestId} is not open`);
    const entry = this.contestEntries(contestId).find((e) => e.change?.id === Number(body.changeId) && e.change.status !== "closed");
    if (!entry) throw new HttpError(400, `change ${body.changeId} is not a live attempt in contest ${contestId}`);
    // A person's pick is their approval of it.
    this.sql.exec("INSERT INTO reviews (change_id, reviewer, verdict, body, comments, head, created_at, vote) VALUES (?, ?, 'approve', ?, '[]', ?, ?, 1)", entry.change.id, actor.id, `Picked as the attempt to land${body.note ? `: ${body.note}` : ""}`, entry.change.head, Date.now());
    await this.decideContest(contestId, entry.change.id, actor, body.note || `picked by ${actor.name}`);
    return this.contest(contestId);
  }

  private async decideContest(contestId: number, winner: number, by: Agent | null, why: string) {
    const task = this.task(contestId);
    const now = Date.now();
    this.sql.exec("UPDATE tasks SET winner = ?, contest_status = 'decided', status = 'in_review', updated_at = ? WHERE id = ?", winner, now, contestId);
    const entries = this.contestEntries(contestId);
    const won = this.change(winner);
    const reasons = this.sql.exec("SELECT voter, reason FROM contest_votes WHERE contest = ? AND change_id = ?", contestId, winner).toArray()
      .map((v) => `${this.agentName(v.voter as string)}: ${v.reason}`);
    const losers: number[] = [];
    for (const e of entries) {
      if (e.task.id === won.task_id) continue;
      this.sql.exec("UPDATE tasks SET status = 'closed', assignee = NULL, updated_at = ? WHERE id = ?", now, e.task.id);
      this.sql.exec("UPDATE intents SET released_at = ? WHERE task_id = ? AND released_at IS NULL", now, e.task.id);
      if (e.task.workspace) this.sql.exec("UPDATE workspaces SET status = 'closed', done_at = ? WHERE name = ? AND status = 'active'", now, e.task.workspace);
      if (e.change && e.change.status !== "closed") {
        this.sql.exec("UPDATE changes SET status = 'closed', updated_at = ? WHERE id = ?", now, e.change.id);
        this.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND status IN ('open','accepted')", now, e.change.id);
        losers.push(e.change.id as number);
        this.emit("change.closed", { change: e.change.id, task: e.task.id as number, to: e.change.agent_id, data: { reason: `another attempt (#${winner} by ${this.agentName(won.agent_id)}) was chosen for task #${contestId}`, winner } });
      }
    }
    // Why this attempt won is memory: the next agent on these files learns it.
    this.recordDecision("contest", by ?? { id: "votes", name: "the agents' vote", role: "human" }, {
      question: `Which attempt at task #${contestId} "${task.title}" should land?`,
      decision: `Change #${winner} by ${this.agentName(won.agent_id)} (${why}).${reasons.length ? ` Reasons: ${reasons.join(" | ")}` : ""}${losers.length ? ` Closed: ${losers.map((l) => `#${l}`).join(", ")}.` : ""}`,
      paths: (won.files as FileChange[]).map((f) => f.path), task: contestId, change: winner,
    });
    this.emit("contest.decided", { actor: by?.id ?? null, task: contestId, change: winner, data: { winner, by: by?.name ?? "votes", why, losers } });
    await this.maybeEnqueue(winner);
  }

  // ── merge queue ──────────────────────────────────────────────────────────

  private async enqueue(id: number) {
    this.setMeta(`merge_attempts:${id}`, null);
    this.sql.exec("UPDATE changes SET status = 'queued', updated_at = ? WHERE id = ?", Date.now(), id);
    const position = this.sql.exec("SELECT COUNT(*) AS n FROM changes WHERE status IN ('queued','merging') AND id <= ?", id).one().n;
    this.emit("change.queued", { change: id, task: this.change(id).task_id, data: { position } });
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Backs the alarm off when a deadline stays due alarm after alarm (src/alarmbreaker.ts). */
  private breaker = newBreaker();

  async alarm() {
    const alarmStarted = Date.now();
    const nextDeadline = Math.min(this.sweepReviewRequests() ?? Infinity, this.sweepQuestions() ?? Infinity, this.sweepAgentReviews() ?? Infinity, this.sweepAgentEvals() ?? Infinity, this.releaseQuietTasks() ?? Infinity);
    if (nextDeadline < Infinity) await this.ctx.storage.setAlarm(Math.max(nextDeadline, Date.now() + 1000));
    this.sweepTeamHealth();
    this.sweepTeamStaffing();
    await this.sweepWorkspaces();
    await this.maybeWeeklyReport().catch((e) => console.error("weekly report", e));
    // Work that stopped moving needs no event to need a person, or a runner.
    this.notifySoon();
    this.hooksSoon();
    // Nothing is merging in this object right now (or the lock outlived the alarm limit), so a change still "merging" was cut off: finish it from main.
    if (!isMergeLockActive(this.mergingSince)) {
      this.mergingSince = null;
      await this.reconcileMerging().catch((e) => console.error("reconcile", e));
    }
    if (isMergeLockActive(this.mergingSince)) {
      // Re-arm for when the current pass would be stale, so a cut-off pass that leaves this isolate alive still recovers.
      await this.armAlarm(this.mergingSince! + MERGE_LOCK_MS);
      return;
    }
    if (this.meta("frozen") || this.archived) return;
    const passStarted = Date.now();
    this.mergingSince = passStarted;
    try {
      for (;;) {
        // Another batch could run past the alarm's limit: leave it to the next alarm, which the
        // retry below arms right away, so each batch with checks gets a whole pass to itself.
        if (this.checks && Date.now() - passStarted > 60_000) break;
        // A change whose task agreed to land after another task waits its turn.
        const ids = this.sql.exec(`SELECT c.id FROM changes c JOIN tasks t ON t.id = c.task_id
          WHERE c.status = 'queued' AND c.updated_at <= ? AND (t.waits_for IS NULL OR EXISTS (SELECT 1 FROM tasks w WHERE w.id = t.waits_for AND w.status IN ('merged','done')))
          ORDER BY c.updated_at, c.id LIMIT ?`, Date.now(), MERGE_BATCH).toArray().map((r) => r.id as number);
        if (!ids.length) break;
        // A change whose last merge failed or was cut off goes on its own. A batch of several changes to a big
        // repository can run the object out of memory mid-merge (Dec 5: mergery's own queue, six changes); retrying
        // the same batch fails the same way until every change in it gives up. One at a time fits.
        const alone = ids.find((id) => Number(this.meta(`merge_attempts:${id}`) ?? 0) > 0);
        const batch = alone ? [alone] : ids;
        const due = this.checks ? this.holdOverBudget(batch) : batch;
        if (!due.length) continue;
        this.mergeDeadline = Date.now() + MERGE_PASS_MS;
        try {
          await this.mergeBatch(due);
        } finally {
          this.mergeDeadline = null;
          // The merge fetched each change's workspace into main's objects. Kept as the seed, those packs
          // pile up pass after pass until the object runs out of memory (Dec 6: exceededMemory at 13:22Z
          // and 13:35Z, a few one-change passes in a row, every merge cut off). Start the next one from main alone.
          this.mainSeed = null;
        }
        if (this.meta("frozen") || this.archived) break;
      }
    } finally {
      if (this.mergingSince === passStarted) this.mergingSince = null;
    }
    const mirrorAgain = await this.mirrorCatchUp().catch((e) => { console.error("mirror catch-up", e); return null; });
    // Retries wait a little; make sure someone comes back for them. A change
    // whose task waits on another task isn't due until that one merges, and
    // the merge that unblocks it picks it up in the loop above. Counting it
    // here re-armed the alarm every 100ms for as long as the wait lasted.
    const retry = this.sql.exec(`SELECT MIN(c.updated_at) AS t FROM changes c JOIN tasks t ON t.id = c.task_id
      WHERE c.status = 'queued' AND (t.waits_for IS NULL OR EXISTS (SELECT 1 FROM tasks w WHERE w.id = t.waits_for AND w.status IN ('merged','done')))`).one().t as number | null;
    const deadline = this.sql.exec("SELECT MIN(deadline) AS t FROM review_requests WHERE status IN ('open','accepted') AND deadline IS NOT NULL").one().t as number | null;
    const done = this.sql.exec("SELECT MIN(done_at) AS t FROM workspaces WHERE status IN ('merged','closed') AND done_at IS NOT NULL").one().t as number | null;
    const asked = this.sql.exec("SELECT MIN(deadline) AS t FROM threads WHERE kind = 'question' AND status = 'open' AND deadline IS NOT NULL").one().t as number | null;
    const { at, trip } = nextAlarm(this.breaker, {
      mirror: mirrorAgain, mergeRetry: retry, reviewRequest: deadline, question: asked,
      agentReview: this.agentReviewDue(), agentEval: this.agentEvalDue(),
      quietTask: nextRelease(this.holdings(), Date.now()), workspaceSweep: done != null ? done + WORKSPACE_GRACE_MS : null,
    }, alarmStarted);
    if (trip) console.error(`alarm loop: the ${trip} deadline stayed due for ${this.breaker.streak} quick alarms in a row; backing off`);
    if (at != null) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Merge a batch of queued changes into main in one pass: fetch main once,
   * fold each change in on top of the previous one (a commit per change, so
   * history stays per change), and push once. A change that conflicts with
   * main or with an earlier change in the batch is routed back to its agent;
   * the rest still land. With many agents this is what keeps the queue moving:
   * the cost of a pass is mostly fetching and pushing main.
   */
  private async mergeBatch(ids: number[]) {
    const now = () => Date.now();
    for (const id of ids) {
      this.sql.exec("UPDATE changes SET status = 'merging', updated_at = ? WHERE id = ?", now(), id);
      this.emit("merge.started", { change: id, task: this.change(id).task_id, data: { batch: ids.length } });
    }
    // If this object is cut off mid-merge (after main moved, say), nothing would ever finish these:
    // come back and reconcile them with main.
    await this.armAlarm(now() + MERGE_STALL_MS + 10_000);
    let landed: { ch: any; before: string; commit: string }[] = [];
    let w: Workspace, mainW: Remote, main: string;
    try {
      mainW = await this.mainRemote("write");
      w = await this.openMain("write", mainW, MERGE_HISTORY);
      main = (await w.head())!;
    } catch (e: any) {
      return this.retryMerge(ids, e);
    }
    let tip = main;
    for (const id of ids) {
      const ch = this.change(id);
      try {
        const head = await w.fetchFrom(`ws${id}`, this.remote(ch.workspace, await this.token(ch.workspace, "read")), "main", WS_DEPTH);
        if (head !== ch.head) {
          // The agent pushed after review. Approval covered a different commit.
          this.sql.exec("UPDATE changes SET status = 'review', head = ?, updated_at = ? WHERE id = ?", head, now(), id);
          this.emit("change.updated", { change: id, task: ch.task_id, data: { head, reason: "workspace moved after approval; review again" } });
          this.requestReview(id, ch.agent_id);
          continue;
        }
        let commit: string;
        if (await w.isAncestor(head, tip)) commit = tip;
        else if (await w.isAncestor(tip, head)) commit = head;
        else {
          const result = await w.merge(tip, head);
          if (!result.tree) { this.recordConflict(ch, result.conflicts); continue; }
          commit = await w.commit(result.tree, [tip, head], this.mergeMessage(ch), MERGE_IDENTITY);
        }
        landed.push({ ch, before: tip, commit });
        tip = commit;
      } catch (e: any) {
        await this.retryMerge([id], e);
      }
    }
    if (!landed.length) return;
    if (this.checks && tip !== main) {
      try {
        ({ landed, tip } = await this.checkBatch(w, main, landed));
      } catch (e: any) {
        // The runner itself failed (not the tests): try again shortly.
        return this.retryMerge(landed.map((l) => l.ch.id), e);
      }
      if (!landed.length) return;
    }
    try {
      if (tip !== main) await w.push(mainW, tip);
    } catch (e: any) {
      return this.retryMerge(landed.map((l) => l.ch.id), e);
    }
    // Main has moved: record every landed change before anything else can go wrong. Files and the
    // rest come after, so a cut-off here leaves records that say merged, not "merging" forever.
    let version = this.mainVersion;
    const versions = landed.map(({ before, commit }) => (commit !== before ? ++version : version));
    for (const [n, { ch, before, commit }] of landed.entries()) this.markMerged(ch, before, commit, versions[n], true);
    for (const [n, { ch, before, commit }] of landed.entries()) {
      const files = await w.changes(before, commit);
      const unreviewed = this.skipsReview(ch.files) && !this.sql.exec("SELECT 1 FROM reviews WHERE change_id = ? LIMIT 1", ch.id).toArray().length;
      await this.afterMerged(ch, commit, versions[n], files, { batch: landed.length, ...(unreviewed ? { noReview: true } : {}) });
    }
    // Why each change landed travels with the repository, as git notes on main.
    const notes = landed.filter((l) => l.commit !== l.before).map(({ ch, commit }) => ({ id: ch.id as number, oid: commit }));
    this.notesChain = this.notesChain.then(() => this.writeGitNotes(notes)).catch((e) => console.error("git notes", e));
    this.ctx.waitUntil(this.notesChain);
  }

  // ── main out to GitHub: a mirror that keeps up, and one-off exports (src/mirror.ts) ──
  // Mergery stays the home of the code. The copy is written, never read back, and a copy
  // someone pushed to directly is left alone unless an owner says to overwrite it.

  private mirrorChain: Promise<unknown> = Promise.resolve();
  private mirrorQueued = false;

  private get mirrorConfig(): MirrorConfig | null {
    return JSON.parse(this.meta("mirror") ?? "null");
  }
  private get mirrorLast(): MirrorRun | null {
    return JSON.parse(this.meta("mirror_last") ?? "null");
  }
  /** What the project page shows anyone who can see the project: where main goes, and whether the last push worked. */
  private get mirrorSummary() {
    const c = this.mirrorConfig;
    if (!c) return null;
    const l = this.mirrorLast;
    const last = l && l.url === c.url ? { ok: l.ok, at: l.at, commit: l.commit } : null;
    return { repo: mirrorName(c.url), branch: c.branch, auto: c.auto, last };
  }
  /** The whole picture, for the project's people: the token's last four, the last push and why it failed. */
  private get mirrorStatus() {
    const c = this.mirrorConfig;
    const tok = JSON.parse(this.meta("mirror_token") ?? "null");
    const last = this.mirrorLast;
    return {
      canSave: !!sealer(this.env),
      mirror: c ? { ...c, repo: mirrorName(c.url), setByName: this.agentName(c.setBy) ?? c.setBy } : null,
      token: tok ? { last4: tok.last4, setBy: tok.set_by, setByName: this.agentName(tok.set_by) ?? tok.set_by, setAt: tok.set_at, readable: !!this.env[tok.sealed_by === "secret" ? "LOOM_SECRET_KEY" : "LOOM_ADMIN_TOKEN"] } : null,
      last: last ? { ...last, repo: mirrorName(last.url), byName: last.by ? this.agentName(last.by) ?? last.by : null } : null,
      mainHead: this.meta("main_head"),
    };
  }

  private async mirrorToken(): Promise<string | null> {
    const row = JSON.parse(this.meta("mirror_token") ?? "null");
    return row ? unseal(this.env, this.project, row) : null;
  }

  /**
   * Save where main is mirrored: { url, branch?, auto?, token? }. A new token
   * is checked by asking the host to accept a push (nothing is sent) and kept
   * sealed. Changing the repository without a new token keeps the old one.
   */
  private async setMirror(actor: Agent, body: { url?: string; repo?: string; branch?: string; auto?: boolean; token?: string }) {
    const prev = this.mirrorConfig;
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
      if (!sealer(this.env)) throw new HttpError(503, "set LOOM_SECRET_KEY on the Worker first, so the token can be kept encrypted");
    } else if (!this.meta("mirror_token")) {
      throw new HttpError(400, "add a token that can push to that repository: on GitHub, a fine-grained token with Contents: read and write on it");
    }
    const check = token ?? (await this.mirrorToken());
    if (!check) throw new HttpError(400, "the saved token can't be read any more (the Worker secret that sealed it changed); paste it again");
    // Is the token good for pushing there? The host's push advertisement answers that without sending anything.
    try {
      await Workspace.remoteHead(url, check, branch);
    } catch (e: any) {
      throw new HttpError(400, pushError(url, e));
    }
    if (token) {
      const sealed = await seal(this.env, this.project, token);
      this.setMeta("mirror_token", JSON.stringify({ ct: sealed.ct, iv: sealed.iv, sealed_by: sealed.by, last4: token.slice(-4), set_by: actor.id, set_at: Date.now() }));
    }
    const auto = body.auto !== undefined ? !!body.auto : prev?.auto ?? true;
    const config: MirrorConfig = { url, branch, auto, setBy: actor.id, setAt: Date.now() };
    this.setMeta("mirror", JSON.stringify(config));
    this.emit("mirror.set", { actor: actor.id, data: { repo: mirrorName(url), branch, auto, newToken: !!token } });
    // Catch the copy up now, rather than at the next landing.
    if (auto) this.mirrorSoon();
    return this.mirrorStatus;
  }

  private removeMirror(actor: Agent) {
    const c = this.mirrorConfig;
    this.setMeta("mirror", null);
    this.setMeta("mirror_token", null);
    if (c) this.emit("mirror.removed", { actor: actor.id, data: { repo: mirrorName(c.url) } });
    return this.mirrorStatus;
  }

  /**
   * Push main somewhere now. With no url, to the saved mirror with its token.
   * With a url (and token), a one-off export: the token is used for this push
   * and not kept. `force` overwrites a copy someone pushed to directly.
   */
  private async exportMain(actor: Agent, body: { url?: string; repo?: string; branch?: string; token?: string; force?: boolean }) {
    const saved = this.mirrorConfig;
    const target = body.url ?? body.repo;
    let url: string, branch: string, token: string | null;
    try {
      url = target ? mirrorUrl(target) : saved?.url ?? mirrorUrl("");
      branch = body.branch !== undefined ? mirrorBranch(body.branch) : !target || url === saved?.url ? saved?.branch ?? "main" : "main";
      token = body.token ? plausibleToken(body.token) : url === saved?.url ? await this.mirrorToken() : null;
    } catch (e: any) {
      throw new HttpError(400, e.message);
    }
    if (!token) throw new HttpError(400, url === saved?.url ? "the saved token can't be read any more; save it again under Settings" : "add a token that can push to that repository: on GitHub, a fine-grained token with Contents: read and write on it");
    const run = await this.serialMirror(() => this.pushMain(url, branch, token!, !!body.force, actor.id));
    if (!run.ok) throw new HttpError(run.diverged ? 409 : 502, run.error!);
    return { ...run, repo: mirrorName(url) };
  }

  /** The mirror keeping up: after a landing, push main if the mirror is on. Landings close together share one push. */
  private mirrorSoon() {
    const c = this.mirrorConfig;
    if (!c?.auto || this.mirrorQueued) return;
    this.mirrorQueued = true;
    const run = this.serialMirror(async () => {
      this.mirrorQueued = false;
      const now = this.mirrorConfig;
      if (!now?.auto) return null;
      const token = await this.mirrorToken();
      if (!token) return this.recordMirror({ url: now.url, branch: now.branch, commit: this.meta("main_head"), before: null, ok: false, error: "the saved token can't be read any more (the Worker secret that sealed it changed); save it again under Settings", by: null, at: Date.now() });
      return this.pushMain(now.url, now.branch, token, false, null);
    });
    this.ctx.waitUntil(run.catch((e) => console.error("mirror", e)));
  }

  /**
   * The mirror behind main: a push that was cut off, or never started, because the object was stopped once the merge
   * pass ended (Dec 12: #27 landed at 19:51Z and never reached GitHub; pushes for #24 and #26 did, but neither was
   * recorded, so no failure ever showed). Runs at the end of every alarm, awaited so the object stays up for it, with
   * a time limit, and says when to come back if it didn't take. A diverged copy waits for a person.
   */
  private async mirrorCatchUp(): Promise<number | null> {
    const c = this.mirrorConfig;
    const head = this.meta("main_head");
    const last = this.mirrorLast;
    if (!c?.auto || !head || last?.diverged || (last?.ok && last.commit === head)) { this.setMeta("mirror_catchup_tries", null); return null; }
    const tries = Number(this.meta("mirror_catchup_tries") ?? 0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), MIRROR_PUSH_MS); });
    const push = this.serialMirror(async () => {
      const token = await this.mirrorToken();
      return token ? this.pushMain(c.url, c.branch, token, false, null) : null;
    });
    const run = await Promise.race([push, timedOut]).catch(() => null);
    if (timer !== undefined) clearTimeout(timer);
    if (run === "timeout") {
      // A push that hangs would hold every later one behind it: start the queue afresh.
      this.mirrorChain = Promise.resolve();
      this.mirrorQueued = false;
      this.recordMirror({ url: c.url, branch: c.branch, commit: head, before: null, ok: false, by: null, at: Date.now(), error: `the push to ${mirrorName(c.url)} took longer than ${MIRROR_PUSH_MS / 1000}s; trying again` });
    }
    const now = this.mirrorLast;
    if (now?.ok && now.commit === head) { this.setMeta("mirror_catchup_tries", null); return null; }
    this.setMeta("mirror_catchup_tries", String(tries + 1));
    return Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(tries, 5));
  }

  /** One push at a time, in order, so two never race to move the copy. */
  private serialMirror<T>(work: () => Promise<T>): Promise<T> {
    const next = this.mirrorChain.then(work, work);
    this.mirrorChain = next.catch(() => {});
    return next;
  }

  /** Push main's head as it is now. Never throws: the outcome is recorded and returned. */
  private async pushMain(url: string, branch: string, token: string, force: boolean, by: string | null): Promise<MirrorRun> {
    const commit = this.meta("main_head");
    const base = { url, branch, commit, by, at: Date.now() };
    if (!commit) return this.recordMirror({ ...base, before: null, ok: false, error: "main has no commits yet" });
    try {
      const w = await Workspace.open(await this.mainRemote("read"), "main", this.seed(), MERGE_HISTORY);
      const r = await w.pushOut(url, token, commit, branch, force);
      const run = this.recordMirror({ ...base, before: r.before, ok: true, upToDate: !r.pushed, forced: r.forced || undefined, at: Date.now() });
      // The mirror's tags follow main: a tag made since, or one whose commit only just got there.
      if (url === this.mirrorConfig?.url && this.tagsPending("mirror")) await this.serialTags(() => this.syncTags("mirror"));
      return run;
    } catch (e: any) {
      if (e instanceof DivergedError) {
        return this.recordMirror({ ...base, before: e.theirs, ok: false, diverged: true, at: Date.now(),
          error: `${mirrorName(url)} has commits on ${branch} that aren't on Mergery's main, so nothing was pushed. Someone pushed to the copy directly. An owner can overwrite it with Push now › Overwrite, or point the mirror at another branch` });
      }
      return this.recordMirror({ ...base, before: null, ok: false, error: pushError(url, e), at: Date.now() });
    }
  }

  private recordMirror(run: MirrorRun): MirrorRun {
    const prev = this.mirrorLast;
    this.setMeta("mirror_last", JSON.stringify(run));
    const data = { repo: mirrorName(run.url), branch: run.branch, commit: run.commit, before: run.before, forced: run.forced ?? false, by: run.by };
    if (run.ok && !run.upToDate) this.emit("mirror.pushed", { actor: run.by, data });
    // A failure is news once, not on every landing that fails the same way.
    else if (!run.ok && (prev?.ok !== false || prev.error !== run.error || run.by)) this.emit("mirror.failed", { actor: run.by, data: { ...data, error: run.error, diverged: run.diverged ?? false } });
    return run;
  }

  private notesChain: Promise<void> = Promise.resolve();

  // Trust add-on (src/trust.ts): mirrors notes, decisions and merges into a Trust space when the
  // project connected its own space, or the server has TRUST_URL, and an owner turned it on. Mergery's notes stay
  // the source of truth; Trust failing never fails a request. Calls run one at a time, in order.
  private trustLink: TrustLink | null = null;
  private trustChain: Promise<void> = Promise.resolve();
  private get trustAvailable(): boolean {
    return !!this.env.TRUST_URL;
  }
  /** On when an owner turned it on and there's somewhere to write: the project's own space, or the server's Trust. */
  private get trustOn(): boolean {
    return this.meta("trust") === "on" && (!!this.meta("trust_url") || this.trustAvailable);
  }
  private get trustStatus() {
    const mirrored = (this.sql.exec("SELECT COUNT(*) AS n FROM trust_links").one().n as number) ?? 0;
    const lastMerge = this.meta("trust_last_merge");
    const checkedAt = Number(this.meta("trust_checked_at")) || null;
    return { available: this.trustAvailable, newSpace: this.env.TRUST_URL ? `${this.env.TRUST_URL.replace(/\/$/, "")}/new/` : null, on: this.trustOn, own: this.meta("trust_url"), space: this.meta("trust_space"), mirrored, waiting: this.trustWaiting().length, lastMerge: lastMerge ? JSON.parse(lastMerge) : null, lastError: this.meta("trust_error"), flagged: this.trustFlagged(), checkedAt, statusError: this.meta("trust_status_error") };
  }
  /** Live notes and decisions Trust hasn't been sent yet: written before it was on, or whose copy failed. */
  private trustWaiting(): string[] {
    return this.sql.exec(
      `SELECT local FROM (
         SELECT 'note:' || id AS local, created_at FROM notes WHERE retired_at IS NULL
         UNION ALL SELECT 'decision:' || id, created_at FROM decisions WHERE retired_at IS NULL)
       WHERE local NOT IN (SELECT local FROM trust_links) ORDER BY created_at`,
    ).toArray().map((r) => r.local as string);
  }
  /** What Trust is sent for a note. */
  private trustNote(n: { id: number; by: string; kind: string; text: string; paths: string[] }, role?: string) {
    const r = role ?? (this.sql.exec("SELECT role FROM agents WHERE id = ?", n.by).toArray()[0]?.role as string | undefined);
    return { title: titleFor(n.text), body: n.text, kind: n.kind, sources: sourcesFor(n.paths, this.meta("main_head")), derivation: (r === "human" ? "stated" : "observed") as "stated" | "observed" };
  }
  /** What Trust is sent for a decision. */
  private trustDecision(d: { question: string | null; decision: string; paths: string[] }) {
    const q = d.question?.trim();
    return { title: titleFor(q || d.decision), body: q ? `${q}\n\n${d.decision}` : d.decision, kind: "decision", sources: sourcesFor(d.paths, this.meta("main_head")), derivation: "stated" as const };
  }
  /**
   * Copy the notes and decisions Trust doesn't have yet, oldest first: the ones written before
   * Trust was on, and any whose copy failed. Runs when Trust is turned on or a space connected.
   * Sources are pinned to main as it is now, since that's what the note stands on today.
   */
  private static TRUST_BACKFILL_MAX = 500;
  private trustBackfill(): number {
    if (!this.trustOn) return 0;
    const waiting = this.trustWaiting().slice(0, ProjectCoordinator.TRUST_BACKFILL_MAX);
    for (const local of waiting) {
      const [kind, raw] = local.split(":"), id = Number(raw);
      if (kind === "note") {
        const n = this.sql.exec("SELECT id, by, kind, text, paths FROM notes WHERE id = ?", id).toArray()[0];
        if (!n) continue;
        const note = { id, by: n.by as string, kind: n.kind as string, text: n.text as string, paths: JSON.parse((n.paths as string) || "[]") };
        this.trust(`earlier note ${id}`, (t) => t.remember(local, note.by, this.trustNote(note)));
      } else {
        const d = this.sql.exec("SELECT question, decision, by, paths FROM decisions WHERE id = ?", id).toArray()[0];
        if (!d) continue;
        const dec = { question: d.question as string | null, decision: d.decision as string, paths: JSON.parse((d.paths as string) || "[]") };
        this.trust(`earlier decision ${id}`, (t) => t.remember(local, (d.by as string) || "mergery", this.trustDecision(dec)));
      }
    }
    return waiting.length;
  }
  /**
   * true / false turns the add-on on or off (writing to the project's own space if one is
   * connected, otherwise the server's Trust). { url, key } connects the project's own space;
   * null forgets it.
   */
  private async setTrust(v: unknown) {
    if (v === null) {
      if (this.meta("trust_url")) this.forgetTrustSpace();
      return;
    }
    if (typeof v === "object") {
      const { url, key } = v as { url?: string; key?: string };
      const at = parseSpaceUrl(url ?? "");
      if (!at) throw new HttpError(400, "the space URL looks like https://<your Trust>/api/spaces/<id> (or /v1/spaces/<id>); Trust's /new page gives you one");
      if (!at.base.startsWith("https://") && !this.env.LOOM_DEV_LOGIN) throw new HttpError(400, "the space URL must use https");
      if (!key?.trim()) throw new HttpError(400, "paste the space's admin key too");
      if (!sealer(this.env)) throw new HttpError(400, "set LOOM_SECRET_KEY on the Worker first, so the key can be kept encrypted");
      try {
        await checkSpace(at.base, at.space, key.trim(), this.project);
      } catch (e: any) {
        throw new HttpError(400, String(e?.message ?? e));
      }
      if (this.meta("trust_space") !== at.space) this.forgetTrustSpace();
      const { ct, iv, by } = await seal(this.env, this.project, key.trim());
      this.setMeta("trust_url", at.base);
      this.setMeta("trust_space", at.space);
      this.setMeta("trust_admin", JSON.stringify({ ct, iv, sealed_by: by }));
      this.setMeta("trust", "on");
      this.trustLink = null;
      this.trustBackfill();
      return;
    }
    const on = !!v;
    if (on && !this.meta("trust_url") && !this.trustAvailable) throw new HttpError(400, "connect a Trust space first (its URL and admin key), or set TRUST_URL on the Worker");
    if (on && !sealer(this.env)) throw new HttpError(400, "set LOOM_SECRET_KEY on the Worker first, so Trust's admin token can be kept encrypted");
    this.setMeta("trust", on ? "on" : "off");
    // Turning it on (or on again) copies what Trust is missing.
    if (on) this.trustBackfill();
  }
  /** Drop the connected space: its key, and which notes were copied there. */
  private forgetTrustSpace() {
    for (const k of ["trust_url", "trust_space", "trust_admin", "trust_last_merge", "trust_error"]) this.setMeta(k, null);
    this.sql.exec("DELETE FROM trust_links");
    this.trustLink = null;
  }
  /** The project's Trust client, made on first use (and again after the space changes). */
  private trustClient(): TrustLink {
    const own = this.meta("trust_url");
    return this.trustLink ??= new TrustLink({
      url: own ?? this.env.TRUST_URL!,
      canCreate: !own,
      // Over a service binding to the server's Trust when there is one: no public hop, and Trust
      // doesn't count Mergery against its per-visitor limit on new spaces.
      fetch: !own && this.env.TRUST ? (input, init) => this.env.TRUST!.fetch(input as any, init as any) : undefined,
      project: this.project,
      store: {
        space: async () => {
          const id = this.meta("trust_space"), sealed = this.meta("trust_admin");
          if (!id || !sealed) return null;
          const token = await unseal(this.env, this.project, JSON.parse(sealed));
          return token ? { id, adminToken: token } : null;
        },
        saveSpace: async (id, adminToken) => {
          const { ct, iv, by } = await seal(this.env, this.project, adminToken);
          this.setMeta("trust_space", id);
          this.setMeta("trust_admin", JSON.stringify({ ct, iv, sealed_by: by }));
        },
        entryFor: (local) => (this.sql.exec("SELECT entry FROM trust_links WHERE local = ?", local).toArray()[0]?.entry as string) ?? null,
        link: (local, entry) => void this.sql.exec("INSERT OR REPLACE INTO trust_links (local, entry) VALUES (?, ?)", local, entry),
      },
    });
  }
  private trust(label: string, work: (t: TrustLink) => Promise<unknown>) {
    if (!this.trustOn) return;
    const link = this.trustClient();
    this.trustChain = this.trustChain
      .then(() => work(link))
      .then(() => this.setMeta("trust_error", null))
      .catch((e) => {
        const msg = `${label}: ${String(e?.message ?? e).slice(0, 300)}`;
        console.error("trust", msg);
        this.setMeta("trust_error", msg);
      });
    this.ctx.waitUntil(this.trustChain);
  }

  // Trust read-back: how each mirrored note and decision stands in Trust now. Statuses are kept
  // on trust_links, refreshed from Trust at most once a minute when memory is recalled, and set
  // straight away for the memories a merge marks stale. Reading fails open: on any trouble,
  // recall shows what was stored last (or nothing) and never waits long.
  private static TRUST_STATUS_FRESH_MS = 60_000;
  private static TRUST_STATUS_WAIT_MS = 1_500;
  private trustCheckedAt = 0;
  private trustChecking: Promise<void> | null = null;

  /** Refresh stored statuses when they're over a minute old; wait for that at most `waitMs`. */
  private async trustFresh(waitMs = ProjectCoordinator.TRUST_STATUS_WAIT_MS): Promise<void> {
    if (!this.trustOn) return;
    let p = this.trustChecking;
    if (!p) {
      if (Date.now() - this.trustCheckedAt < ProjectCoordinator.TRUST_STATUS_FRESH_MS) return;
      if (!(this.sql.exec("SELECT COUNT(*) AS n FROM trust_links").one().n as number)) return;
      this.trustCheckedAt = Date.now();
      p = this.trustChecking = this.trustClient().statuses()
        .then((m) => {
          this.saveTrustStatuses(m);
          this.setMeta("trust_checked_at", String(Date.now()));
          this.setMeta("trust_status_error", null);
        })
        .catch((e) => {
          const msg = String(e?.message ?? e).slice(0, 300);
          console.error("trust status", msg);
          this.setMeta("trust_status_error", msg);
        })
        .finally(() => { this.trustChecking = null; });
      this.ctx.waitUntil(p);
    }
    if (waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, waitMs); })]);
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Store what Trust said. A memory Trust didn't list (past the pages read) keeps its last status. */
  private saveTrustStatuses(m: Map<string, TrustEntryStatus>) {
    for (const r of this.sql.exec("SELECT local, entry, status, note FROM trust_links").toArray()) {
      const st = m.get(r.entry as string);
      if (!st) continue;
      // "Stale since #29" is known only from the merge that flagged it; keep it while it stays stale.
      const note = st.status === "stale" ? ((r.status === "stale" ? r.note : null) as string | null) : null;
      this.sql.exec("UPDATE trust_links SET status = ?, note = ?, conflict_with = ?, superseded_by = ? WHERE local = ?",
        st.status, note, st.conflictWith, st.supersededBy, r.local);
    }
  }

  /** Every mirrored note and decision that isn't simply current in Trust, keyed "note:12" / "decision:4". */
  private trustMarks(): Map<string, TrustMark> {
    const marks = new Map<string, TrustMark>();
    if (!this.trustOn) return marks;
    const rows = this.sql.exec("SELECT local, entry, status, note, conflict_with, superseded_by FROM trust_links ORDER BY rowid").toArray() as any[];
    // Trust folds a write it judges a duplicate into the existing memory, so two Mergery records
    // linked to one entry means the later one duplicates the first.
    const first = new Map<string, string>();
    for (const r of rows) if (!first.has(r.entry)) first.set(r.entry, r.local);
    const localOf = (entry: string) => first.get(entry) ?? null;
    for (const r of rows) {
      const m = markFor(r.local, r, first.get(r.entry) ?? null, localOf);
      if (m) marks.set(r.local, m);
    }
    return marks;
  }

  /** Recalled notes or decisions with their Trust mark, current ones first. */
  private withTrust<T extends { id: number }>(kind: "note" | "decision", rows: T[], marks = this.trustMarks()): (T & { trust?: TrustMark })[] {
    if (!marks.size) return rows;
    const out: (T & { trust?: TrustMark })[] = rows.map((r) => {
      const m = marks.get(`${kind}:${r.id}`);
      return m ? { ...r, trust: m } : r;
    });
    return currentFirst(out);
  }

  /** Counts for Settings › Trust, and the marked records themselves (live ones, newest first, at most 20). */
  private trustFlagged() {
    const counts: Record<string, number> = {};
    const items: { local: string; status: string; text: string }[] = [];
    const live = new Set(this.sql.exec(
      "SELECT 'note:' || id AS l FROM notes WHERE retired_at IS NULL UNION ALL SELECT 'decision:' || id FROM decisions WHERE retired_at IS NULL",
    ).toArray().map((r) => r.l as string));
    for (const [local, m] of this.trustMarks()) {
      if (!live.has(local)) continue;
      counts[m.status] = (counts[m.status] ?? 0) + 1;
      items.push({ local, status: m.status, text: m.text });
    }
    return { counts, items: items.reverse().slice(0, 20) };
  }

  /**
   * The records that say a change landed, in one synchronous step (a Durable
   * Object can't be cut off between these): the change, its task, its
   * intents, its workspace, and main's version. Tasks that depend on it can
   * be claimed from here on.
   */
  private markMerged(ch: any, before: string, commit: string, version: number, advanceMain: boolean) {
    const t = Date.now();
    this.sql.exec("UPDATE changes SET status = 'merged', merged_commit = ?, merged_version = ?, merged_before = ?, updated_at = ? WHERE id = ?", commit, version, before, t, ch.id);
    this.sql.exec("UPDATE tasks SET status = 'merged', updated_at = ? WHERE id = ?", t, ch.task_id);
    this.sql.exec("UPDATE tasks SET status = 'merged', updated_at = ? WHERE winner = ?", t, ch.id);
    for (const team of this.sql.exec("SELECT id FROM teams WHERE goal_task = ? AND status = 'active'", ch.task_id).toArray()) this.endTeam(team.id as number, ch.agent_id, `its goal, task #${ch.task_id}, landed`);
    this.sql.exec("UPDATE intents SET released_at = ? WHERE task_id = ? AND released_at IS NULL", t, ch.task_id);
    this.sql.exec("UPDATE workspaces SET status = 'merged', done_at = ? WHERE name = ?", t, ch.workspace);
    this.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND status IN ('open','accepted')", t, ch.id);
    this.setMeta(`merge_attempts:${ch.id}`, null);
    if (advanceMain && version >= this.mainVersion) {
      this.setMeta("main_version", String(version));
      this.setMeta("main_head", commit);
      this.readCache.mainMoved(this.mainRepo);
    }
    this.readCache.drop(ch.workspace);
  }

  /** What follows a landing: the event, memory, stale-workspace advice, unblocked tasks. */
  private async afterMerged(ch: any, commit: string, version: number, files: FileChange[], data: Record<string, unknown>) {
    this.emit("change.merged", { actor: ch.agent_id, change: ch.id, task: ch.task_id, data: { commit, version, files, ...data } });
    await this.meter("changes", { add: 1 });
    this.mirrorSoon();
    // A tag git turned away earlier gets another try.
    if (this.tagsPending("git")) this.ctx.waitUntil(this.serialTags(() => this.syncTags("git")).catch((e) => console.error("tags", e)));
    if (files.some((f) => isTest(f.path))) this.mainTestsStale = true;
    this.learn(ch.agent_id, "wrote", files, ch.symbols ?? {});
    await this.notesFromContext(ch).catch((e) => console.error("notes", e));
    this.adviseStale(ch.id, files.map((f) => f.path));
    this.trust(`merge of #${ch.id}`, async (t) => {
      const { flagged } = await t.merged(ch.agent_id, commit, `#${ch.id} ${ch.title ?? ""}`.trim(), files.map((f) => f.path));
      this.setMeta("trust_last_merge", JSON.stringify({ change: ch.id, commit, stale: flagged.length }));
      if (flagged.length) this.sql.exec("UPDATE trust_links SET status = 'stale', note = ? WHERE entry IN (SELECT value FROM json_each(?))", `#${ch.id}`, JSON.stringify(flagged));
    });
    this.unblockDependents(ch.task_id as number);
    // Rebuild the repo skills index when a landing touched a guide or skill, so the next agent gets the new text.
    if (files.some((f) => isRuleFile(f.path))) this.ctx.waitUntil(this.skillIndex().catch((e) => console.error("skills", e)));
  }

  /** Emit task.unblocked for tasks waiting on a completed code or deliverable task. */
  private unblockDependents(completedTaskId: number) {
    const unblocked = new Set<number>();
    for (const r of this.sql.exec("SELECT id FROM tasks WHERE waits_for = ? AND status NOT IN ('merged','done','closed')", completedTaskId).toArray()) unblocked.add(r.id as number);
    for (const r of this.sql.exec("SELECT id, depends_on FROM tasks WHERE status = 'open' AND depends_on != '[]'").toArray()) {
      if (readIds(r.depends_on).includes(completedTaskId)) unblocked.add(r.id as number);
    }
    for (const id of unblocked) this.emit("task.unblocked", { task: id, data: { after: completedTaskId } });
  }

  // ── deliverables: non-code task outputs and human review ────────────────

  private deliverableView(r: Record<string, SqlStorageValue>) {
    const taskId = r.task_id as number;
    const revision = r.revision as number;
    const format = (r.format as string) || "markdown";
    const surfaceAttachmentId = (r.surface_attachment_id as number | null) ?? null;
    return {
      id: r.id as number,
      taskId,
      revision,
      agentId: r.agent_id as string,
      agentName: this.agentName(r.agent_id as string),
      title: r.title as string,
      format,
      body: r.body as string,
      html: (r.html as string | null) ?? null,
      surfaceAttachmentId,
      surfaceUrl: format === "html" ? `/api/projects/${encodeURIComponent(this.project)}/tasks/${taskId}/deliverables/${revision}/surface` : null,
      links: JSON.parse((r.links as string) || "[]"),
      checklist: JSON.parse((r.checklist as string) || "[]"),
      context: JSON.parse((r.context as string) || "{}"),
      attachmentIds: JSON.parse((r.attachment_ids as string) || "[]"),
      status: r.status as string,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
    };
  }

  private deliverableReviewView(r: Record<string, SqlStorageValue>) {
    return {
      id: r.id as number,
      deliverableId: r.deliverable_id as number,
      taskId: r.task_id as number,
      reviewer: r.reviewer as string,
      reviewerName: this.agentName(r.reviewer as string),
      verdict: r.verdict as string,
      feedback: (r.feedback as string) || "",
      promotedNoteId: (r.promoted_note_id as number | null) ?? null,
      promotedDecisionId: (r.promoted_decision_id as number | null) ?? null,
      createdAt: r.created_at as number,
    };
  }

  private submitDeliverable(actor: Agent, taskId: number, body: any) {
    const task = this.task(taskId);
    if (task.kind !== "deliverable") {
      throw new HttpError(400, `task ${taskId} is a code task; use submit_change instead of submit_deliverable`);
    }
    if (task.assignee !== actor.id && actor.role !== "human" && actor.id !== "admin") {
      throw new HttpError(403, `task ${taskId} is assigned to ${task.assignee ? this.agentName(task.assignee as string) : "nobody"}, not to you (${actor.name})`);
    }
    if (!["claimed", "awaiting_review", "revision_requested"].includes(task.status as string)) {
      throw new HttpError(409, `task ${taskId} is ${task.status}; deliverables can only be submitted when claimed, awaiting_review, or revision_requested`);
    }
    let validated;
    try {
      validated = validateDeliverableInput(body);
    } catch (e) {
      if (e instanceof DeliverableValidationError) throw new HttpError(400, e.message);
      throw e;
    }
    if (validated.surfaceAttachmentId !== null) {
      const att = this.attachmentRow(validated.surfaceAttachmentId);
      if (att.task_id !== taskId) {
        throw new HttpError(400, `surfaceAttachmentId #${validated.surfaceAttachmentId} does not belong to task #${taskId}`);
      }
      const ct = String(att.content_type ?? "").toLowerCase();
      const name = String(att.name ?? "").toLowerCase();
      if (ct !== "text/html" && !name.endsWith(".html") && !name.endsWith(".htm")) {
        throw new HttpError(400, `surfaceAttachmentId #${validated.surfaceAttachmentId} must be an HTML attachment (text/html)`);
      }
    }
    for (const attId of validated.attachmentIds) {
      const att = this.attachmentRow(attId);
      const okTask = att.task_id === taskId;
      const okProject = att.task_id == null && att.agent_id === actor.id;
      if (!okTask && !okProject) {
        throw new HttpError(400, `attachment #${attId} does not belong to task #${taskId}`);
      }
    }
    const now = Date.now();
    const maxRev = (this.sql.exec("SELECT COALESCE(MAX(revision), 0) AS r FROM deliverables WHERE task_id = ?", taskId).one().r as number) ?? 0;
    const revision = maxRev + 1;
    const pending = this.sql.exec("SELECT id, revision FROM deliverables WHERE task_id = ? AND status = 'awaiting_review'", taskId).toArray();
    for (const prev of pending) {
      this.sql.exec("UPDATE deliverables SET status = 'superseded', updated_at = ? WHERE id = ?", now, prev.id);
      this.emit("deliverable.superseded", { actor: actor.id, task: taskId, data: { deliverableId: prev.id, revision: prev.revision, byRevision: revision } });
    }
    const row = this.sql.exec(
      `INSERT INTO deliverables (task_id, revision, agent_id, title, format, body, html, surface_attachment_id, links, checklist, context, attachment_ids, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_review', ?, ?) RETURNING *`,
      taskId, revision, actor.id, validated.title, validated.format, validated.body, validated.html, validated.surfaceAttachmentId,
      JSON.stringify(validated.links), JSON.stringify(validated.checklist), JSON.stringify(validated.context), JSON.stringify(validated.attachmentIds),
      now, now,
    ).one();
    this.sql.exec("UPDATE tasks SET status = 'awaiting_review', updated_at = ? WHERE id = ?", now, taskId);
    const deliverable = this.deliverableView(row);
    const attIds = new Set<number>(validated.attachmentIds);
    if (validated.surfaceAttachmentId !== null) attIds.add(validated.surfaceAttachmentId);
    const attachments = [...attIds].map((id) => {
      const found = this.sql.exec("SELECT * FROM attachments WHERE id = ?", id).toArray()[0];
      return found ? this.attachmentView(found) : null;
    }).filter(Boolean);
    this.emit("deliverable.submitted", { actor: actor.id, task: taskId, data: { deliverableId: deliverable.id, revision, title: deliverable.title, format: deliverable.format } });
    return { task: this.task(taskId), deliverable, attachments };
  }

  private getDeliverable(taskId: number, revisionParam: string | null) {
    const task = this.task(taskId);
    const allRows = this.sql.exec("SELECT * FROM deliverables WHERE task_id = ? ORDER BY revision DESC", taskId).toArray();
    let selected: Record<string, SqlStorageValue> | null = allRows[0] ?? null;
    if (revisionParam !== null && revisionParam !== "") {
      const rev = Number(revisionParam);
      if (!Number.isInteger(rev) || rev <= 0) throw new HttpError(400, "revision must be a positive integer");
      selected = allRows.find((r) => r.revision === rev) ?? null;
      if (!selected) throw new HttpError(404, `deliverable revision ${rev} not found for task ${taskId}`);
    }
    const latest = selected ? this.deliverableView(selected) : null;
    const revisions = allRows.map((r) => ({
      id: r.id as number,
      revision: r.revision as number,
      title: r.title as string,
      format: (r.format as string) || "markdown",
      status: r.status as string,
      agentId: r.agent_id as string,
      agentName: this.agentName(r.agent_id as string),
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
    }));
    const reviews = this.sql.exec("SELECT * FROM deliverable_reviews WHERE task_id = ? ORDER BY created_at DESC", taskId).toArray()
      .map((r) => this.deliverableReviewView(r));
    const attIds = new Set<number>(latest ? latest.attachmentIds : []);
    if (latest?.surfaceAttachmentId != null) attIds.add(latest.surfaceAttachmentId);
    const attachments = [...attIds].map((id) => {
      const found = this.sql.exec("SELECT * FROM attachments WHERE id = ?", id).toArray()[0];
      return found ? this.attachmentView(found) : null;
    }).filter(Boolean);
    return { task, latest, revisions, reviews, attachments };
  }

  private async deliverableSurface(taskId: number, revision: number): Promise<Response> {
    this.task(taskId);
    if (!Number.isInteger(revision) || revision <= 0) throw new HttpError(400, "revision must be a positive integer");
    const row = this.sql.exec("SELECT * FROM deliverables WHERE task_id = ? AND revision = ?", taskId, revision).toArray()[0];
    if (!row) throw new HttpError(404, `deliverable revision ${revision} not found for task ${taskId}`);
    if ((row.format as string) !== "html") throw new HttpError(400, `deliverable revision ${revision} is not an HTML surface`);
    const headers = new Headers({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": SANDBOX_CSP,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    if (typeof row.html === "string" && row.html.length > 0) {
      return new Response(row.html, { headers });
    }
    const attId = row.surface_attachment_id as number | null;
    if (attId == null) throw new HttpError(404, `deliverable revision ${revision} has no HTML surface content`);
    const obj = await this.context.get(`${this.project}/attachments/${attId}`);
    if (!obj) throw new HttpError(404, `surface attachment ${attId} is missing from storage`);
    return new Response(obj.body, { headers });
  }

  private reviewDeliverable(actor: Agent, taskId: number, body: any): Response {
    if (actor.role !== "human" && actor.id !== "admin") {
      throw new HttpError(403, "only humans can review deliverables");
    }
    const task = this.task(taskId);
    if (task.kind !== "deliverable") {
      throw new HttpError(400, `task ${taskId} is not a deliverable task`);
    }
    const latest = this.sql.exec("SELECT * FROM deliverables WHERE task_id = ? AND status = 'awaiting_review' ORDER BY revision DESC LIMIT 1", taskId).toArray()[0];
    if (!latest) {
      const newest = this.sql.exec("SELECT revision FROM deliverables WHERE task_id = ? ORDER BY revision DESC LIMIT 1", taskId).toArray()[0];
      throw new HttpError(409, newest ? `task ${taskId} has no deliverable awaiting review (latest revision is ${newest.revision})` : `task ${taskId} has no submitted deliverable`);
    }
    if (body?.revision !== undefined && body?.revision !== null && Number(body.revision) !== (latest.revision as number)) {
      return json({ error: "stale revision", latestRevision: latest.revision as number }, 409);
    }
    const verdict = String(body?.verdict ?? "").trim().toLowerCase();
    if (verdict !== "approved" && verdict !== "revision_requested") {
      throw new HttpError(400, "verdict must be 'approved' or 'revision_requested'");
    }
    const feedback = typeof body?.feedback === "string" ? body.feedback.trim() : "";
    if (utf8Bytes(feedback) > DELIVERABLE_LIMITS.feedback) {
      throw new HttpError(400, `feedback exceeds ${DELIVERABLE_LIMITS.feedback} bytes`);
    }
    if (verdict === "revision_requested" && !feedback) {
      throw new HttpError(400, "feedback is required when requesting revisions");
    }
    const now = Date.now();
    const reviewRow = this.sql.exec(
      "INSERT INTO deliverable_reviews (deliverable_id, task_id, reviewer, verdict, feedback, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
      latest.id, taskId, actor.id, verdict, feedback, now,
    ).one();
    if (verdict === "approved") {
      this.sql.exec("UPDATE deliverables SET status = 'approved', updated_at = ? WHERE id = ?", now, latest.id);
      this.sql.exec("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?", now, taskId);
      this.emit("deliverable.approved", { actor: actor.id, task: taskId, to: latest.agent_id as string, data: { deliverableId: latest.id, revision: latest.revision, title: latest.title, feedback } });
      this.unblockDependents(taskId);
    } else {
      this.sql.exec("UPDATE deliverables SET status = 'revision_requested', updated_at = ? WHERE id = ?", now, latest.id);
      this.sql.exec("UPDATE tasks SET status = 'revision_requested', updated_at = ? WHERE id = ?", now, taskId);
      this.emit("deliverable.revision_requested", { actor: actor.id, task: taskId, to: latest.agent_id as string, data: { deliverableId: latest.id, revision: latest.revision, title: latest.title, feedback } });
    }
    const updated = this.sql.exec("SELECT * FROM deliverables WHERE id = ?", latest.id).one();
    return json({ task: this.task(taskId), deliverable: this.deliverableView(updated), review: this.deliverableReviewView(reviewRow) });
  }

  /**
   * Finish merges that were cut off: a change still "merging" with no merge
   * running. Main is the truth. If main already contains the change's head,
   * the change landed: record it, at the commit that brought it in. If not,
   * it goes back in the queue. Runs from the alarm, and for an owner's
   * "Check main and finish".
   */
  private async reconcileMerging(only?: number[], by?: Agent): Promise<{ id: number; outcome: string; commit?: string }[]> {
    const stale = Date.now() - MERGE_STALL_MS;
    // Open changes whose workspace is gone can never land: withdraw them rather than retry forever.
    for (const r of this.sql.exec("SELECT c.id, c.workspace FROM changes c JOIN workspaces w ON w.name = c.workspace WHERE c.status NOT IN ('merged','closed','abandoned','merging') AND w.status = 'deleted'").toArray()) {
      this.withdraw(r.id as number, null, `its workspace ${r.workspace} was deleted, so it can't land; push the work to a new task if it's still needed`);
    }
    const rows = only?.length
      ? this.sql.exec("SELECT id FROM changes WHERE id IN (SELECT value FROM json_each(?)) AND status NOT IN ('closed','abandoned')", JSON.stringify(only)).toArray()
      : this.sql.exec("SELECT id FROM changes WHERE status = 'merging' AND updated_at < ?", stale).toArray();
    if (!rows.length) return [];
    const out: { id: number; outcome: string; commit?: string }[] = [];
    let w: Workspace;
    try {
      w = await this.openMain("read", undefined, MERGE_HISTORY);
    } catch (e) {
      console.error("reconcile: can't read main", e);
      return [];
    }
    const tip = (await w.head())!;
    for (const r of rows) {
      const ch = this.change(r.id as number);
      if (ch.status === "merging" && isMergeLockActive(this.mergingSince)) { out.push({ id: ch.id, outcome: "a merge is running right now; check again in a minute" }); continue; }
      let onMain = false;
      // A change cut off after main moved landed in the last few commits: look that far back, not through
      // all of history, which is what a "no" (the usual answer) would otherwise fetch.
      try { onMain = !!ch.head && (await w.isAncestor(ch.head, tip, RECONCILE_HISTORY)); } catch { onMain = false; /* main never received the commit */ }
      if (!onMain) {
        if (ch.status === "merging") {
          // Count it like any failed attempt: a merge that is cut off every time (checks that outlast
          // the alarm, say) otherwise loops forever, paying for a machine each round.
          // A cut-off is the queue's trouble (the object ran out of memory or was restarted), not the change's:
          // count it like any failed attempt, which slows the retries down past MERGE_ATTEMPTS, and keep the approval.
          const attempts = this.countMergeFailure(ch, "the merge was cut off before main moved; trying again", true);
          await this.armAlarm(Date.now() + mergeRetryDelay(attempts));
        }
        out.push({ id: ch.id, outcome: ch.status === "merging" ? "requeued" : "not on main" });
        continue;
      }
      // The commit that brought the change in: the queue's merge commit with the head as a later
      // parent, or the head itself when main fast-forwarded to it. Main's first-parent line can't
      // say: a later workspace merge may have fast-forwarded main past the queue's merge commit.
      const history = await w.log(tip, 1000);
      const merge = history.find((c) => c.message.startsWith(`Merge change #${ch.id}:`) && c.parents.slice(1).includes(ch.head))
        ?? history.find((c) => c.parents.slice(1).includes(ch.head));
      const landing: string = merge?.oid ?? ch.head;
      const before: string | null = merge ? merge.parents[0] : ((await w.parents(ch.head))[0] ?? null);
      // Already merged (an owner asked again): only correct where it says it landed.
      if (ch.status === "merged") {
        if (ch.merged_commit !== landing) this.sql.exec("UPDATE changes SET merged_commit = ?, merged_before = ? WHERE id = ?", landing, before, ch.id);
        out.push({ id: ch.id, outcome: ch.merged_commit !== landing ? "corrected" : "already merged", commit: landing });
        continue;
      }
      const same = this.sql.exec("SELECT merged_version FROM changes WHERE merged_commit = ? AND status = 'merged' AND id != ? LIMIT 1", landing, ch.id).toArray()[0];
      const prior = this.sql.exec("SELECT MAX(merged_version) AS v FROM changes WHERE status = 'merged' AND updated_at <= ?", ch.updated_at).one().v as number | null;
      // Versions count main's moves; one cut off mid-merge never got its number, so it shares its neighbour's.
      const version = (same?.merged_version as number | undefined) ?? (prior ?? 0) + 1;
      this.markMerged(ch, before ?? landing, landing, version, false);
      const files = await w.changes(before, landing).catch(() => ch.files as FileChange[]);
      await this.afterMerged(ch, landing, version, files, { reconciled: true, by: by?.name ?? "Mergery" });
      this.emit("merge.reconciled", { actor: by?.id ?? null, change: ch.id, task: ch.task_id, data: { commit: landing, version, why: `main already contained the change's head ${String(ch.head).slice(0, 7)}; its merge had been cut off` } });
      out.push({ id: ch.id, outcome: "merged", commit: landing });
    }
    return out;
  }

  /**
   * Take a change out of review and the queue for good: its author (or an
   * owner) withdrew it, or it can't land (its workspace is gone). Its task
   * goes back to whoever holds it, or to the open list.
   */
  private withdraw(id: number, actor: Agent | null, reason: string) {
    const ch = this.change(id);
    if (["merged", "closed", "abandoned"].includes(ch.status)) return { id, status: ch.status, unchanged: true };
    if (ch.status === "merging") throw new HttpError(409, `change ${id} is landing right now; if it stays merging, an owner can check main and finish it`);
    const t = Date.now();
    this.sql.exec("UPDATE changes SET status = 'closed', updated_at = ? WHERE id = ?", t, id);
    this.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND status IN ('open','accepted')", t, id);
    this.setMeta(`merge_attempts:${id}`, null);
    const task = this.task(ch.task_id);
    const landed = this.sql.exec("SELECT 1 FROM changes WHERE task_id = ? AND status = 'merged' LIMIT 1", ch.task_id).toArray().length > 0;
    const ws = this.sql.exec("SELECT status FROM workspaces WHERE name = ?", ch.workspace).toArray()[0];
    const status = landed ? "merged" : ws && ws.status === "active" && task.assignee ? "claimed" : "open";
    if (task.status === "in_review" || task.status === "conflict") {
      this.sql.exec(`UPDATE tasks SET status = ?, ${status === "open" ? "assignee = NULL, " : ""}updated_at = ? WHERE id = ?`, status, t, ch.task_id);
    }
    this.emit("change.withdrawn", { actor: actor?.id ?? null, change: id, task: ch.task_id, to: ch.agent_id, data: { reason, by: actor?.name ?? "Mergery", taskStatus: status } });
    return { id, status: "closed", reason, task: { id: ch.task_id, status } };
  }

  private withdrawChange(actor: Agent, id: number, reason?: string) {
    const ch = this.change(id);
    if (ch.agent_id !== actor.id && !actor.owner && actor.id !== "admin") throw new HttpError(403, `change ${id} is ${this.agentName(ch.agent_id)}'s; only its author or an owner can withdraw it`);
    return this.withdraw(id, actor, reason?.trim() || `${actor.name} withdrew it`);
  }

  private mergeMessage(ch: any) {
    return `Merge change #${ch.id}: ${ch.title}\n\nTask #${ch.task_id}, by ${this.agentName(ch.agent_id)}.\n\n${ch.summary ?? ""}`.trim();
  }

  // ── checks: the project's tests run on what would land, before main moves ──

  // ── check secrets: env vars the check command gets, sealed at rest, masked in output ──

  private secretCache: { name: string; value: string; onDemand: boolean }[] | null = null;
  private async checkSecrets(): Promise<{ name: string; value: string; onDemand: boolean }[]> {
    if (this.secretCache) return this.secretCache;
    const out = [];
    for (const r of this.sql.exec("SELECT name, ct, iv, sealed_by, on_demand FROM check_secrets").toArray() as any[]) {
      const value = await unseal(this.env, this.project, r);
      if (value !== null) out.push({ name: r.name as string, value, onDemand: !!r.on_demand });
    }
    return (this.secretCache = out);
  }

  private checkSecretsView() {
    return {
      canSave: !!sealer(this.env),
      secrets: this.sql.exec("SELECT name, on_demand, created_by, created_at, updated_at, sealed_by FROM check_secrets ORDER BY name").toArray().map((r) => ({
        name: r.name, onDemand: !!r.on_demand, setBy: this.agentName(r.created_by as string) ?? r.created_by, updatedAt: r.updated_at,
        readable: !!this.env[r.sealed_by === "secret" ? "LOOM_SECRET_KEY" : "LOOM_ADMIN_TOKEN"],
      })),
    };
  }

  private async saveCheckSecret(actor: Agent, body: any) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.length > 64) throw new HttpError(400, "a secret's name is an env var name: capitals, digits and _, up to 64 characters (e.g. NPM_TOKEN)");
    if (["CI", "HOME", "PATH"].includes(name)) throw new HttpError(400, `${name} is set by Mergery`);
    const existing = this.sql.exec("SELECT name FROM check_secrets WHERE name = ?", name).toArray()[0];
    const value = body.value;
    if (existing && value === undefined) {
      this.sql.exec("UPDATE check_secrets SET on_demand = ?, updated_at = ? WHERE name = ?", body.onDemand ? 1 : 0, Date.now(), name);
    } else {
      if (typeof value !== "string" || value.length < 4) throw new HttpError(400, "a secret's value is a string of at least 4 characters");
      if (value.length > 16_384) throw new HttpError(400, "a secret is at most 16 KB");
      if (!existing && (this.sql.exec("SELECT COUNT(*) AS n FROM check_secrets").one().n as number) >= 50) throw new HttpError(409, "a project has at most 50 check secrets");
      let sealed;
      try { sealed = await seal(this.env, this.project, value); } catch (e: any) { throw new HttpError(503, e.message); }
      const t = Date.now();
      this.sql.exec(`INSERT INTO check_secrets (name, ct, iv, sealed_by, on_demand, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET ct = excluded.ct, iv = excluded.iv, sealed_by = excluded.sealed_by, on_demand = excluded.on_demand, created_by = excluded.created_by, updated_at = excluded.updated_at`,
        name, sealed.ct, sealed.iv, sealed.by, body.onDemand ? 1 : 0, actor.id, t, t);
    }
    this.secretCache = null;
    this.emit("settings.check_secret_saved", { actor: actor.id, data: { name, onDemand: !!body.onDemand } });
    return this.checkSecretsView();
  }

  private removeCheckSecret(actor: Agent, name: string) {
    this.sql.exec("DELETE FROM check_secrets WHERE name = ?", name);
    this.secretCache = null;
    this.emit("settings.check_secret_removed", { actor: actor.id, data: { name } });
    return this.checkSecretsView();
  }

  /**
   * The secrets a check run gets. The merge queue's checks get all of them;
   * an agent's on-demand run_checks only the ones marked onDemand, because
   * code an agent wrote can print or send whatever it is given.
   */
  private async secretsFor(onDemand: boolean): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    for (const s of await this.checkSecrets()) if (!onDemand || s.onDemand) env[s.name] = s.value;
    return env;
  }

  // ── asking Mergery: answers cited to the steps and events they came from ──

  private eventSources(where: string, ...args: unknown[]): Source[] {
    return this.sql.exec(`SELECT * FROM events WHERE ${where} ORDER BY seq LIMIT 400`, ...args).toArray().map((e: any) => {
      const data = e.data ? String(e.data) : "";
      return { ref: `E${e.seq}`, text: `${new Date(e.ts).toISOString().slice(0, 16)} ${e.type}${e.actor ? ` by ${this.agentName(e.actor) ?? e.actor}` : ""}${e.change_id ? ` on change #${e.change_id}` : ""}${e.task_id ? ` (task #${e.task_id})` : ""}${data && data !== "{}" ? `: ${data.slice(0, 400)}` : ""}` };
    });
  }

  private reviewSources(changeId: number): Source[] {
    return this.sql.exec("SELECT * FROM reviews WHERE change_id = ? ORDER BY id", changeId).toArray().map((r: any) => ({
      ref: `R${r.id}`, text: `${this.agentName(r.reviewer) ?? r.reviewer} reviewed change #${changeId}: ${r.verdict}${r.mode === "intent" ? " (by intent)" : ""}${r.body ? `: ${String(r.body).slice(0, 600)}` : ""}${r.comments && r.comments !== "[]" ? ` · line comments: ${String(r.comments).slice(0, 600)}` : ""}`,
    }));
  }

  private filesOf(files: unknown): FileChange[] {
    const v = typeof files === "string" ? JSON.parse(files) : files;
    return Array.isArray(v) ? v.map((f: any) => (typeof f === "string" ? { path: f, status: "modified" } : f)) : [];
  }

  private linkedTraces(changeId: number): any[] {
    return this.sql.exec(`SELECT * FROM traces WHERE ${LIVE_TRACE} AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?)) ORDER BY id`, changeId, changeId).toArray();
  }

  private async changeSources(id: number): Promise<{ scope: string; sources: Source[] }> {
    const ch = this.change(id);
    const task = this.task(ch.task_id);
    const sources: Source[] = [
      { ref: `C${id}`, text: `Change #${id} "${ch.title}" by ${this.agentName(ch.agent_id)}, ${ch.status}, for task #${task.id} "${task.title}": ${task.description ?? ""}. Summary: ${ch.summary ?? ""}. Files: ${(this.filesOf(ch.files)).map((f) => f.path).join(", ")}` },
      ...this.reviewSources(id),
      ...this.eventSources("change_id = ? OR task_id = ?", id, ch.task_id),
    ];
    for (const t of this.linkedTraces(id)) sources.push(...stepSources(t.id, this.agentName(t.agent_id) ?? t.agent_id, await this.traceSteps(t.id)));
    return { scope: `change #${id} "${ch.title}" by ${this.agentName(ch.agent_id)}`, sources };
  }

  private async askLoom(actor: Agent, body: { question?: string; change?: number; bisect?: number; trace?: number }) {
    if (actor.role !== "human" && actor.id !== "admin") throw new HttpError(403, "asking Mergery is for the project's people");
    const question = String(body?.question ?? "").trim();
    if (question.length < 3 || question.length > 1000) throw new HttpError(400, "ask a question of 3 to 1000 characters");
    const day = new Date().toISOString().slice(0, 10);
    const asked = Number(this.meta(`asks:${day}`) ?? 0);
    if (asked >= ASKS_PER_DAY) throw new HttpError(429, `this project has asked ${ASKS_PER_DAY} questions today; ask again tomorrow (UTC)`);
    const model = await this.reviewModel();
    if (!model) throw new HttpError(503, "no model connected: an owner adds an Anthropic key in Settings");
    let scope: string, sources: Source[];
    if (body.change) ({ scope, sources } = await this.changeSources(Number(body.change)));
    else if (body.bisect) ({ scope, sources } = await this.incidentSources(Number(body.bisect)));
    else if (body.trace) {
      const t = this.traceRow(Number(body.trace));
      scope = `${this.agentName(t.agent_id)}'s session, trace #${t.id}`;
      sources = stepSources(t.id, this.agentName(t.agent_id) ?? t.agent_id, await this.traceSteps(t.id));
    } else {
      scope = `the project ${this.project}: what happened recently`;
      sources = this.eventSources("seq > (SELECT COALESCE(MAX(seq), 0) - 400 FROM events)");
    }
    this.setMeta(`asks:${day}`, String(asked + 1));
    const r = await ask(model, question, scope, sources);
    if (!r.ok) throw new HttpError(502, r.reason);
    return { question, about: scope, ...r };
  }

  // ── the incident view: what landed since main was last green, and who knew what ──

  private async incidentSources(bisectId: number): Promise<{ scope: string; sources: Source[] }> {
    const inc = await this.incident(new URLSearchParams({ bisect: String(bisectId) }));
    const sources: Source[] = inc.runs.map((r: any, i: number) => ({ ref: `B${bisectId}.${i + 1}`, text: `Check run at ${r.change ? `change #${r.change} "${r.title}"` : r.title} (v${r.version}): ${r.ok ? "passed" : `failed: ${r.output ?? ""}`}` }));
    for (const c of inc.changes) {
      sources.push({ ref: `C${c.id}`, text: `Change #${c.id} "${c.title}" by ${c.authorName}, landed v${c.version}, files ${c.files.join(", ")}; reviews: ${c.reviews.map((r: any) => `${r.reviewerName} ${r.verdict}`).join(", ") || "none"}` });
      sources.push(...this.reviewSources(c.id));
    }
    if (inc.suspect) {
      const s = await this.changeSources(inc.suspect.id);
      sources.push(...s.sources.filter((x) => !sources.some((y) => y.ref === x.ref)));
    }
    return { scope: `main breaking: bisect #${bisectId} (${inc.verdict ?? "running"})`, sources };
  }

  private async incident(q: URLSearchParams) {
    let from = 0, to = this.mainVersion, verdict: string | null = null, runs: any[] = [], suspectId: number | null = null, command = this.checks?.command ?? null, bisectId: number | null = null;
    if (q.get("bisect")) {
      const b = this.bisectView(Number(q.get("bisect")));
      bisectId = b.id; verdict = b.verdict; runs = b.steps; command = b.command; suspectId = b.culprit?.id ?? null;
      const good = b.steps.filter((s: any) => s.ok).map((s: any) => s.version);
      const bad = b.steps.filter((s: any) => !s.ok).map((s: any) => s.version);
      from = good.length ? Math.max(...good) : 0;
      to = bad.length ? Math.max(...bad) : to;
    } else if (q.get("change")) {
      const ch = this.change(Number(q.get("change")));
      const target = ch.status === "merged" ? ch : (this.task(ch.task_id).reverts ? this.change(this.task(ch.task_id).reverts) : null);
      if (!target?.merged_version) throw new HttpError(409, `change ${ch.id} hasn't landed`);
      suspectId = target.id; from = (target.merged_version as number) - 1; to = this.mainVersion;
    } else throw new HttpError(400, "say what broke: ?bisect=<id> or ?change=<id>");
    const rows = this.sql.exec("SELECT * FROM changes WHERE status = 'merged' AND merged_version > ? AND merged_version <= ? ORDER BY merged_version LIMIT 30", from, to).toArray() as any[];
    const changes = rows.map((c) => ({
      id: c.id as number, title: c.title, author: c.agent_id, authorName: this.agentName(c.agent_id), version: c.merged_version, landedAt: c.updated_at,
      files: (this.filesOf(c.files)).map((f) => f.path),
      reviews: this.sql.exec("SELECT reviewer, verdict FROM reviews WHERE change_id = ? AND verdict != 'comment' ORDER BY id", c.id).toArray().map((r) => ({ reviewer: r.reviewer, reviewerName: this.agentName(r.reviewer as string), verdict: r.verdict })),
      traces: this.linkedTraces(c.id).map((t) => ({ id: t.id, agent: t.agent_id, agentName: this.agentName(t.agent_id) })),
      revertedBy: this.revertOf(c.id),
      suspect: c.id === suspectId,
    }));
    let suspect: any = null;
    if (suspectId) {
      const ch = this.change(suspectId);
      const failing = runs.find((r) => r.change === suspectId && !r.ok)?.output ?? null;
      const files = (this.filesOf(ch.files)).map((f) => f.path);
      const named = failing ? files.filter((f) => failing.includes(f) || failing.includes(f.split("/").pop()!)) : [];
      // What the author knew: did they run the checks, who approved it, and the steps where they wrote the files the failure names.
      const ranChecks = this.sql.exec("SELECT data FROM events WHERE type = 'checks.ran' AND actor = ? AND task_id = ? ORDER BY seq DESC LIMIT 1", ch.agent_id, ch.task_id).toArray()[0];
      const knew: Source[] = [];
      for (const t of this.linkedTraces(suspectId).filter((t) => t.agent_id === ch.agent_id)) {
        const look = named.length ? named : files;
        const edits = (await this.traceSteps(t.id)).filter((s) => s.kind === "tool_call" && s.files.some((f) => look.some((p) => f === p || f.endsWith(`/${p}`))));
        knew.push(...stepSources(t.id, this.agentName(t.agent_id) ?? t.agent_id, edits.slice(-6), () => true));
      }
      suspect = {
        id: suspectId, title: ch.title, author: ch.agent_id, authorName: this.agentName(ch.agent_id), failing, filesNamed: named,
        ranChecks: ranChecks ? JSON.parse(ranChecks.data as string)?.ok ?? null : null,
        approvedBy: this.sql.exec("SELECT reviewer FROM reviews WHERE change_id = ? AND verdict = 'approve'", suspectId).toArray().map((r) => this.agentName(r.reviewer as string)),
        knew, revertedBy: this.revertOf(suspectId),
      };
    }
    return { bisect: bisectId, command, verdict, from, to, runs, changes, suspect };
  }

  // ── scorecards: how each agent and model does, from what landed and what it cost ──

  /**
   * Per agent and per model over a window: what they shipped (landed, first
   * pass, rework, failed checks, reverts, conflicts), what it cost (tokens and
   * dollars from their traces) and how well they review. A change's model is
   * the model in the traces linked to it; changes with no trace count under
   * "no trace".
   */
  private scorecards(days: number, only: string | null = null) {
    days = Math.min(Math.max(Math.floor(days) || 30, 1), 365);
    const from = Date.now() - days * 86_400_000;
    const changes = this.sql.exec("SELECT id, agent_id, status, created_at, updated_at FROM changes WHERE created_at >= ?", from).toArray() as any[];
    const traces = this.sql.exec(`SELECT id, agent_id, change_id, links, models, tokens_in, tokens_out, cost_usd FROM traces WHERE ${LIVE_TRACE} AND COALESCE(ended_at, created_at) >= ?`, from).toArray() as any[];
    const modelsOf = new Map<number, Set<string>>();
    for (const t of traces) {
      const ids = new Set<number>([...(t.change_id ? [t.change_id as number] : []), ...(JSON.parse(t.links ?? "[]") as number[])]);
      for (const id of ids) { const m = modelsOf.get(id) ?? new Set(); for (const x of JSON.parse(t.models ?? "[]") as string[]) m.add(x); modelsOf.set(id, m); }
    }
    const count = (sql: string, id: number) => this.sql.exec(sql, id).one().n as number;
    type Card = { key: string; name: string; changes: number; landed: number; firstPass: number; reworkRounds: number; checksFailed: number; reverted: number; conflicts: number; closed: number; sessions: number; tokens: number; costUsd: number | null; hoursToLand: number[] };
    const cards = { agent: new Map<string, Card>(), model: new Map<string, Card>() };
    const card = (kind: "agent" | "model", key: string, name: string) => cards[kind].get(key) ?? (cards[kind].set(key, { key, name, changes: 0, landed: 0, firstPass: 0, reworkRounds: 0, checksFailed: 0, reverted: 0, conflicts: 0, closed: 0, sessions: 0, tokens: 0, costUsd: null, hoursToLand: [] }), cards[kind].get(key)!);
    for (const c of changes) {
      const rounds = count("SELECT COUNT(*) AS n FROM reviews WHERE change_id = ? AND verdict = 'request_changes'", c.id);
      const failed = count("SELECT COUNT(*) AS n FROM events WHERE change_id = ? AND type = 'checks.failed'", c.id);
      const conflicts = count("SELECT COUNT(*) AS n FROM events WHERE change_id = ? AND type = 'change.conflict'", c.id);
      const reverted = c.status === "merged" && !!this.revertOf(c.id);
      const models = [...(modelsOf.get(c.id) ?? [])];
      for (const k of [card("agent", c.agent_id, this.agentName(c.agent_id) ?? c.agent_id), ...(models.length ? models : ["no trace"]).map((m) => card("model", m, m))]) {
        k.changes++;
        if (c.status === "merged") { k.landed++; if (!rounds) k.firstPass++; k.hoursToLand.push((c.updated_at - c.created_at) / 3_600_000); }
        if (c.status === "closed") k.closed++;
        k.reworkRounds += rounds; k.checksFailed += failed; k.conflicts += conflicts;
        if (reverted) k.reverted++;
      }
    }
    for (const t of traces) {
      const models = JSON.parse(t.models ?? "[]") as string[];
      for (const k of [card("agent", t.agent_id, this.agentName(t.agent_id) ?? t.agent_id), ...(models.length ? models : ["unknown"]).map((m) => card("model", m, m))]) {
        k.sessions++;
        k.tokens += (t.tokens_in ?? 0) + (t.tokens_out ?? 0);
        if (t.cost_usd != null) k.costUsd = (k.costUsd ?? 0) + t.cost_usd;
      }
    }
    const rate = (a: number, b: number) => (b ? Math.round((100 * a) / b) : null);
    const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.floor(s.length / 2)] * 10) / 10; };
    const view = (k: Card) => ({
      key: k.key, name: k.name, changes: k.changes, landed: k.landed, closed: k.closed,
      firstPassRate: rate(k.firstPass, k.landed), reworkPerChange: k.changes ? Math.round((10 * k.reworkRounds) / k.changes) / 10 : null,
      checksFailed: k.checksFailed, revertRate: rate(k.reverted, k.landed), reverted: k.reverted, conflicts: k.conflicts,
      medianHoursToLand: median(k.hoursToLand), sessions: k.sessions, tokens: k.tokens, costUsd: k.costUsd == null ? null : Math.round(k.costUsd * 100) / 100,
      tokensPerLanded: k.landed && k.tokens ? Math.round(k.tokens / k.landed) : null, costPerLanded: k.landed && k.costUsd != null ? Math.round((100 * k.costUsd) / k.landed) / 100 : null,
    });
    const agents = [...cards.agent.values()].map((k) => {
      const human = this.sql.exec("SELECT role FROM agents WHERE id = ?", k.key).toArray()[0]?.role === "human";
      const tr = human ? null : this.trackRecord(k.key);
      return { ...view(k), person: human, reviews: tr ? { approvalsLanded: tr.approvalsLanded, approvalsMissed: tr.approvalsMissed, objectionsUpheld: tr.objectionsUpheld, objectionsOverruled: tr.objectionsOverruled, accuracy: rate(tr.approvalsLanded + tr.objectionsUpheld, tr.approvalsLanded + tr.approvalsMissed + tr.objectionsUpheld + tr.objectionsOverruled) } : null, weight: human ? 1 : this.trustOf(k.key)?.weight ?? null };
    }).filter((a) => !only || a.key === only || a.name === only).sort((a, b) => b.landed - a.landed || b.changes - a.changes);
    const models = only ? [] : [...cards.model.values()].map(view).sort((a, b) => b.landed - a.landed || b.changes - a.changes);
    return { days, from, agents, models };
  }

  // ── the factory report: a week of traces and changes, and what to change ──

  private async weeklyReport(days: number) {
    days = Math.min(Math.max(Math.floor(days) || 7, 1), 31);
    const to = Date.now(), from = to - days * 86_400_000;
    const traceRows = this.sql.exec(`SELECT * FROM traces WHERE ${LIVE_TRACE} AND COALESCE(ended_at, created_at) >= ? ORDER BY id DESC LIMIT 200`, from).toArray() as any[];
    const traces: ReportTrace[] = [];
    for (const t of traceRows) traces.push({ id: t.id, agent: t.agent_id, agentName: this.agentName(t.agent_id) ?? t.agent_id, models: JSON.parse(t.models ?? "[]"), tokensIn: t.tokens_in ?? 0, tokensOut: t.tokens_out ?? 0, costUsd: t.cost_usd ?? null, steps: await this.traceSteps(t.id) });
    const changes: ReportChange[] = (this.sql.exec("SELECT * FROM changes WHERE created_at >= ? ORDER BY id LIMIT 1000", from).toArray() as any[]).map((c) => ({
      id: c.id, title: c.title, agent: c.agent_id, agentName: this.agentName(c.agent_id) ?? c.agent_id, status: c.status,
      rounds: this.sql.exec("SELECT COUNT(*) AS n FROM reviews WHERE change_id = ? AND verdict = 'request_changes'", c.id).one().n as number,
      checksFailed: this.sql.exec("SELECT COUNT(*) AS n FROM events WHERE change_id = ? AND type = 'checks.failed'", c.id).one().n as number,
      reverted: c.status === "merged" && !!this.revertOf(c.id),
      models: [...new Set(this.linkedTraces(c.id).flatMap((t) => JSON.parse(t.models ?? "[]") as string[]))],
    }));
    const failures = this.sql.exec("SELECT change_id, data FROM events WHERE type = 'checks.failed' AND ts >= ?", from).toArray().map((e) => ({ change: e.change_id as number, output: String(JSON.parse(e.data as string)?.output ?? "") }));
    return { days, ...factoryReport(from, to, traces, changes, failures) };
  }

  /** A few sentences at the top of a report, from its own findings and rows. One model call; null when no model or nothing to say. */
  private async summarizeReport(r: Report): Promise<{ text: string; citations: { ref: string; text: string }[]; model: string } | null> {
    if (!r.sessions && !r.changes) return null;
    const model = await this.reviewModel();
    if (!model) return null;
    const a = await ask(model, SUMMARY_QUESTION, `the factory report for ${this.project}`, reportSources(r));
    return a.ok ? { text: a.answer, citations: a.citations, model: a.model } : null;
  }

  /** The report on demand; with summary, a person can ask for its summary, counted as a question. */
  private async reportView(actor: Agent, days: number, summary: boolean) {
    const r = await this.weeklyReport(days);
    if (!summary) return r;
    if (actor.role !== "human" && actor.id !== "admin") throw new HttpError(403, "a report's summary is for the project's people");
    const day = new Date().toISOString().slice(0, 10);
    const asked = Number(this.meta(`asks:${day}`) ?? 0);
    if (asked >= ASKS_PER_DAY) throw new HttpError(429, `this project has asked ${ASKS_PER_DAY} questions today; ask again tomorrow (UTC)`);
    if (!(await this.reviewModel())) throw new HttpError(503, "no model connected: an owner adds an Anthropic key in Settings");
    this.setMeta(`asks:${day}`, String(asked + 1));
    return { ...r, summary: await this.summarizeReport(r) };
  }

  /** Once a week, while the project is active, the report is saved and announced. */
  private async maybeWeeklyReport() {
    const last = Number(this.meta("report_at") ?? 0);
    if (Date.now() - last < WEEK_MS) return;
    if (!last) { this.setMeta("report_at", String(Date.now())); return; } // the first report covers a whole week
    this.setMeta("report_at", String(Date.now()));
    const report = await this.weeklyReport(7);
    if (!report.sessions && !report.changes) return;
    const r = { ...report, summary: await this.summarizeReport(report).catch(() => null) };
    const day = new Date().toISOString().slice(0, 10);
    await this.context.put(`${this.project}/reports/${day}.json`, JSON.stringify(r), { httpMetadata: { contentType: "application/json" } });
    this.emit("report.weekly", { data: { date: day, sessions: r.sessions, changes: r.changes, landed: r.landed, summary: r.summary?.text ?? null, findings: r.findings.slice(0, 5).map((f) => f.title) } });
  }

  private async savedReports(date?: string) {
    if (date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "a report is named by its date, YYYY-MM-DD");
      const obj = await this.context.get(`${this.project}/reports/${date}.json`);
      if (!obj) throw new HttpError(404, `no report for ${date}`);
      return obj.json();
    }
    const list = await this.context.list({ prefix: `${this.project}/reports/` });
    return { reports: list.objects.map((o) => o.key.split("/").pop()!.replace(/\.json$/, "")).sort().reverse() };
  }

  // ── evals: scored on every push, by the check container or by agents runners start ──

  private evalRow(name: string) {
    const r = this.sql.exec("SELECT * FROM evals WHERE name = ?", name).toArray()[0] as any;
    if (!r) throw new HttpError(404, `no eval ${name}; GET /evals lists them`);
    return r;
  }

  /**
   * An eval scores every version of every change from 0 to 1. A command eval
   * runs in the check container (its last line may say `score: 0.8`; otherwise
   * passing is 1 and failing 0) and costs check minutes. A review eval is a job
   * for an agent: any agent but the author takes it, reads the change against
   * the rubric and scores it. Mergery never runs that agent; runners do.
   */
  private saveEval(actor: Agent, body: any) {
    const name = String(body?.name ?? "").trim();
    if (!/^[A-Za-z][\w -]{0,39}$/.test(name)) throw new HttpError(400, "an eval's name is up to 40 letters, digits, spaces, - or _ (e.g. Security)");
    const kind = body.kind === "command" || body.command ? "command" : "review";
    const command = kind === "command" ? String(body.command ?? "").trim() : null;
    const rubric = String(body.rubric ?? "").trim() || null;
    if (kind === "command" && !command) throw new HttpError(400, "a command eval needs a command");
    if (kind === "command" && !this.checks) throw new HttpError(409, "command evals run in the check container: set a check command in Settings first");
    if (kind === "review" && (!rubric || rubric.length < 10)) throw new HttpError(400, "a review eval needs a rubric: what a reviewer scores, and what a 1 and a 0 look like");
    if ((command?.length ?? 0) > 2000 || (rubric?.length ?? 0) > 4000) throw new HttpError(400, "keep the command under 2000 characters and the rubric under 4000");
    const threshold = body.threshold == null ? 0.5 : Number(body.threshold);
    if (!(threshold >= 0 && threshold <= 1)) throw new HttpError(400, "threshold is a score between 0 and 1");
    if (!this.sql.exec("SELECT 1 FROM evals WHERE name = ?", name).toArray().length && (this.sql.exec("SELECT COUNT(*) AS n FROM evals").one().n as number) >= 20) throw new HttpError(409, "a project has at most 20 evals");
    const t = Date.now();
    this.sql.exec(`INSERT INTO evals (name, kind, command, rubric, blocking, threshold, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET kind = excluded.kind, command = excluded.command, rubric = excluded.rubric, blocking = excluded.blocking, threshold = excluded.threshold, updated_at = excluded.updated_at`,
      name, kind, command, rubric, body.blocking ? 1 : 0, threshold, actor.id, t, t);
    this.emit("settings.eval_saved", { actor: actor.id, data: { name, kind, blocking: !!body.blocking, threshold } });
    return this.evalsView();
  }

  private removeEval(actor: Agent, name: string) {
    this.evalRow(name);
    this.sql.exec("DELETE FROM evals WHERE name = ?", name);
    this.sql.exec("UPDATE eval_runs SET status = 'stale' WHERE eval = ? AND status IN ('pending','taken')", name);
    this.emit("settings.eval_removed", { actor: actor.id, data: { name } });
    return this.evalsView();
  }

  /** Each eval with its trend: the average score per week over the last eight weeks. */
  private evalsView() {
    const since = Date.now() - 8 * WEEK_MS;
    return {
      evals: this.sql.exec("SELECT * FROM evals ORDER BY name").toArray().map((e: any) => {
        const runs = this.sql.exec("SELECT score, done_at FROM eval_runs WHERE eval = ? AND status = 'done' AND done_at >= ? ORDER BY done_at", e.name, since).toArray();
        const weeks = new Map<number, number[]>();
        for (const r of runs) { const w = Math.floor((Date.now() - (r.done_at as number)) / WEEK_MS); weeks.set(w, [...(weeks.get(w) ?? []), r.score as number]); }
        const avg = (xs: number[]) => Math.round((100 * xs.reduce((a, b) => a + b, 0)) / xs.length) / 100;
        return {
          name: e.name, kind: e.kind, command: e.command, rubric: e.rubric, blocking: !!e.blocking, threshold: e.threshold,
          scored: runs.length, average: runs.length ? avg(runs.map((r) => r.score as number)) : null,
          trend: [...weeks].sort((a, b) => b[0] - a[0]).map(([w, xs]) => ({ weeksAgo: w, average: avg(xs), runs: xs.length })),
          waiting: this.sql.exec("SELECT COUNT(*) AS n FROM eval_runs WHERE eval = ? AND status IN ('pending','taken')", e.name).one().n,
        };
      }),
    };
  }

  /** The latest run of each eval on a change's current version, with the score its previous version got. */
  private changeEvals(id: number) {
    const ch = this.change(id);
    return this.sql.exec("SELECT * FROM evals ORDER BY name").toArray().map((e: any) => {
      const r = this.sql.exec("SELECT * FROM eval_runs WHERE eval = ? AND change_id = ? AND head = ?", e.name, id, ch.head).toArray()[0] as any;
      const prev = this.sql.exec("SELECT score FROM eval_runs WHERE eval = ? AND change_id = ? AND head != ? AND status = 'done' ORDER BY id DESC LIMIT 1", e.name, id, ch.head).toArray()[0];
      return {
        eval: e.name, kind: e.kind, blocking: !!e.blocking, threshold: e.threshold, rubric: e.rubric,
        status: r?.status ?? "not run", score: r?.score ?? null, notes: r?.notes ?? null, by: r?.by ?? null, byName: r?.by ? this.agentName(r.by) : null, ms: r?.ms ?? null,
        passed: r?.status === "done" ? r.score >= e.threshold : null, previous: prev ? prev.score : null,
      };
    });
  }

  /** Review-eval jobs waiting for an agent: never stuck with one that took it and went quiet for 30 minutes. */
  private openEvalRuns() {
    const stale = Date.now() - 30 * 60_000;
    return this.sql.exec(`SELECT r.id, r.eval, r.change_id, r.created_at, e.rubric, c.title, c.agent_id AS author FROM eval_runs r JOIN evals e ON e.name = r.eval JOIN changes c ON c.id = r.change_id
      WHERE e.kind = 'review' AND c.head = r.head AND c.status NOT IN ('merged','closed','abandoned') AND (r.status = 'pending' OR (r.status = 'taken' AND r.taken_at < ?)) ORDER BY r.id LIMIT 50`, stale).toArray()
      .map((r: any) => ({ id: r.id as number, eval: r.eval as string, change_id: r.change_id as number, created_at: r.created_at as number, rubric: String(r.rubric ?? "").slice(0, 160), title: r.title as string, author: r.author as string }));
  }

  private evalChain: Promise<void> = Promise.resolve();

  /** A new version of a change: every eval gets a run for it, and command evals start. */
  private queueEvals(id: number) {
    if (this.previewSettings) this.queuePreview(id);
    const evals = this.sql.exec("SELECT * FROM evals").toArray() as any[];
    if (!evals.length) return;
    const ch = this.change(id);
    this.sql.exec("UPDATE eval_runs SET status = 'stale' WHERE change_id = ? AND head != ? AND status IN ('pending','taken')", id, ch.head);
    for (const e of evals) this.sql.exec("INSERT OR IGNORE INTO eval_runs (eval, change_id, head, created_at) VALUES (?, ?, ?, ?)", e.name, id, ch.head, Date.now());
    if (evals.some((e) => e.kind === "review") && this.reviewAgent.enabled) void this.armAlarm(Date.now() + this.reviewAgent.afterMinutes * 60_000 + 1000);
    if (evals.some((e) => e.kind === "review")) this.emit("eval.requested", { change: id, task: ch.task_id, data: { title: ch.title, evals: evals.filter((e) => e.kind === "review").map((e) => e.name), advice: "take_eval, read the change against the rubric, then score_eval" } });
    if (evals.some((e) => e.kind === "command")) {
      this.evalChain = this.evalChain.then(() => this.runCommandEvals(id, ch.head as string)).catch((e) => console.error("evals", e));
      this.ctx.waitUntil(this.evalChain);
    }
  }

  private async runCommandEvals(id: number, head: string) {
    const ch = this.change(id);
    if (ch.head !== head || !this.checks) return;
    const runs = this.sql.exec("SELECT r.id, e.name, e.command FROM eval_runs r JOIN evals e ON e.name = r.eval WHERE r.change_id = ? AND r.head = ? AND e.kind = 'command' AND r.status = 'pending'", id, head).toArray() as any[];
    if (!runs.length) return;
    const w = await this.openMain("read");
    const main = (await w.head())!;
    const fetched = await w.fetchFrom("ws", this.remote(ch.workspace, await this.token(ch.workspace, "read")), "main", WS_DEPTH);
    const merged = await w.isAncestor(main, fetched) ? null : await w.merge(main, fetched);
    const commit = merged?.tree ? await w.commit(merged.tree, [main, fetched], "evals", MERGE_IDENTITY) : fetched;
    for (const r of runs) {
      let score: number | null = null, notes: string, ms = 0;
      try {
        const out = await this.checkCommit(w, commit, true, r.command);
        ms = out.ms;
        this.chargeChecks([ch.agent_id], out.ms);
        score = scoreOf(out.output, out.ok);
        notes = out.output.slice(-1500);
      } catch (e: any) {
        notes = String(e?.message ?? e).slice(0, 500);
      }
      this.sql.exec("UPDATE eval_runs SET status = ?, score = ?, notes = ?, by = 'loom', ms = ?, done_at = ? WHERE id = ?", score == null ? "failed" : "done", score, notes, ms, Date.now(), r.id);
      if (score != null) this.evalScored(id, r.name, score, notes, "loom");
      else this.emit("eval.failed_to_run", { change: id, task: ch.task_id, data: { eval: r.name, error: notes } });
    }
  }

  private takeEval(actor: Agent, id: number, name: string) {
    const e = this.evalRow(name);
    const ch = this.change(id);
    if (e.kind !== "review") throw new HttpError(409, `${name} is a command eval; Mergery runs it`);
    if (ch.agent_id === actor.id) throw new HttpError(403, "you wrote this change; another agent scores it");
    const r = this.sql.exec("SELECT * FROM eval_runs WHERE eval = ? AND change_id = ? AND head = ?", name, id, ch.head).toArray()[0] as any;
    if (!r) throw new HttpError(404, `no ${name} eval waiting on change ${id}'s current version`);
    if (r.status === "done") throw new HttpError(409, `${name} on change ${id} is already scored (${r.score})`);
    if (r.status === "taken" && r.by !== actor.id && Date.now() - r.taken_at < 30 * 60_000) throw new HttpError(409, `${this.agentName(r.by)} is scoring it`);
    this.sql.exec("UPDATE eval_runs SET status = 'taken', by = ?, taken_at = ? WHERE id = ?", actor.id, Date.now(), r.id);
    this.emit("eval.taken", { actor: actor.id, change: id, task: ch.task_id, data: { eval: name } });
    return { eval: name, change: id, rubric: e.rubric, threshold: e.threshold, advice: "get_change, read it against the rubric, then score_eval with a score from 0 to 1 and notes saying why" };
  }

  private async scoreEval(actor: Agent, id: number, name: string, body: any) {
    const e = this.evalRow(name);
    const ch = this.change(id);
    if (e.kind !== "review") throw new HttpError(409, `${name} is a command eval; Mergery runs it`);
    if (ch.agent_id === actor.id) throw new HttpError(403, "you wrote this change; another agent scores it");
    const score = body?.score === "pass" ? 1 : body?.score === "fail" ? 0 : Number(body?.score);
    if (!(score >= 0 && score <= 1)) throw new HttpError(400, "score is a number from 0 to 1 (or pass / fail)");
    const notes = String(body?.notes ?? "").trim();
    if (notes.length < 5) throw new HttpError(400, "say why in notes: what in the change earned the score");
    const r = this.sql.exec("SELECT * FROM eval_runs WHERE eval = ? AND change_id = ? AND head = ?", name, id, ch.head).toArray()[0] as any;
    if (!r) throw new HttpError(404, `no ${name} eval waiting on change ${id}'s current version`);
    if (r.status === "done") throw new HttpError(409, `${name} on change ${id} is already scored (${r.score})`);
    if (r.status === "taken" && r.by !== actor.id && Date.now() - r.taken_at < 30 * 60_000) throw new HttpError(409, `${this.agentName(r.by)} is scoring it`);
    this.sql.exec("UPDATE eval_runs SET status = 'done', score = ?, notes = ?, by = ?, done_at = ? WHERE id = ?", score, notes.slice(0, 4000), actor.id, Date.now(), r.id);
    this.evalScored(id, name, score, notes, actor.id);
    return { eval: name, change: id, score, passed: score >= e.threshold, evals: this.changeEvals(id) };
  }

  /** A blocking eval under its threshold sends the change back, like a failed check. */
  private evalScored(id: number, name: string, score: number, notes: string, by: string) {
    const e = this.evalRow(name);
    const ch = this.change(id);
    const failed = score < e.threshold;
    this.emit(failed ? "eval.failed" : "eval.scored", { actor: by === "loom" ? undefined : by, change: id, task: ch.task_id, to: failed ? ch.agent_id : undefined, data: { eval: name, score, threshold: e.threshold, blocking: !!e.blocking, notes: notes.slice(-600) } });
    if (failed && e.blocking && ["review", "queued"].includes(ch.status as string)) {
      this.sql.exec("UPDATE changes SET status = 'changes_requested', updated_at = ? WHERE id = ?", Date.now(), id);
      this.emit("change.sent_back", { change: id, task: ch.task_id, to: ch.agent_id, data: { reason: `the ${name} eval scored ${score}, under ${e.threshold}`, advice: "get_change shows the eval's notes; fix it and update_change" } });
    }
  }

  // ── the code map: main's files, declarations and imports, without reading them ──

  private mapCache: CodeMap | null = null;
  private mapBuilding: Promise<CodeMap> | null = null;

  /** The code map of main as it is now: from memory, then R2, else built (once at a time) and saved for this head. */
  private async codeMap(): Promise<CodeMap> {
    const head = this.meta("main_head") ?? "";
    if (this.mapCache?.head === head) return this.mapCache;
    if (this.mapBuilding) return this.mapBuilding;
    this.mapBuilding = (async () => {
      const key = `${this.project}/codemap/${head || "empty"}.json.gz`;
      const saved = await this.context.get(key);
      if (saved) return JSON.parse(await gunzip(new Uint8Array(await saved.arrayBuffer()))) as CodeMap;
      const w = await this.openMain("read");
      const at = await w.head();
      const files: { path: string; text: string }[] = [];
      let skipped = 0;
      for (const [path, { oid }] of await w.flatten(at)) {
        if (SKIP.test(path) || files.length >= 5000) { skipped++; continue; }
        const bytes = await w.readBytes(oid);
        if (bytes.byteLength > MAX_FILE_BYTES || bytes.subarray(0, 8000).includes(0)) { skipped++; continue; }
        files.push({ path, text: new TextDecoder().decode(bytes) });
      }
      const map = buildMap(at ?? "", files, skipped);
      await this.context.put(key, await gzip(JSON.stringify(map)));
      return map;
    })().finally(() => { this.mapBuilding = null; });
    this.mapCache = await this.mapBuilding;
    return this.mapCache;
  }

  // ── repo skills: the guides and skills main keeps for agents (src/reposkills.ts) ──

  private skillsCache: SkillIndex | null = null;
  private skillsBuilding: Promise<SkillIndex> | null = null;

  /**
   * The index of main's guides and skills at its current head. Kept in meta
   * without the files' text (it's small); rebuilt when main moves (at once
   * after a landing that touched a rule file, else on first use). Text is
   * read from main on demand.
   */
  private async skillIndex(): Promise<SkillIndex> {
    const head = this.meta("main_head") ?? "";
    if (this.skillsCache?.head === head) return this.skillsCache;
    const saved = this.meta("skills_index");
    if (saved) {
      const index = JSON.parse(saved) as SkillIndex;
      if (index.head === head) return (this.skillsCache = index);
    }
    if (this.skillsBuilding) return this.skillsBuilding;
    this.skillsBuilding = (async () => {
      const w = await this.openMain("read");
      const at = (await w.head()) ?? "";
      const flat = await w.flatten(at || null);
      const paths = [...flat.keys()];
      const files: { path: string; text: string; version: string }[] = [];
      // Only guides and SKILL.md files are read; a skill's other files are listed by path.
      for (const path of paths.filter((p) => isRuleFile(p) && /(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/.test(p)).slice(0, 500)) {
        const { oid } = flat.get(path)!;
        const bytes = await w.readBytes(oid);
        if (bytes.byteLength > MAX_FILE_BYTES) continue;
        files.push({ path, text: new TextDecoder().decode(bytes), version: oid });
      }
      const index = buildSkillIndex(head || at, this.project, files, paths);
      this.setMeta("skills_index", JSON.stringify(index));
      return index;
    })().finally(() => { this.skillsBuilding = null; });
    this.skillsCache = await this.skillsBuilding;
    return this.skillsCache;
  }

  /** Read one file's text on main by path. */
  private async mainText(path: string): Promise<string | null> {
    const w = await this.openMain("read");
    const f = (await w.flatten(await w.head())).get(path);
    return f ? new TextDecoder().decode(await w.readBytes(f.oid)) : null;
  }

  private skillsLintCache: { head: string; findings: LintFinding[] } | null = null;

  /** Lint every guide and SKILL.md on main as if all had changed; cached per head. */
  private async skillsLint(index: SkillIndex): Promise<LintFinding[]> {
    if (this.skillsLintCache?.head === index.head) return this.skillsLintCache.findings;
    const w = await this.openMain("read");
    const flat = await w.flatten(await w.head());
    const files: { path: string; text: string }[] = [];
    for (const e of index.entries) {
      const f = flat.get(e.path);
      if (f) files.push({ path: e.path, text: new TextDecoder().decode(await w.readBytes(f.oid)) });
    }
    const findings = lintRuleFiles(files.map((f) => f.path), files, [...flat.keys()]);
    this.skillsLintCache = { head: index.head, findings };
    return findings;
  }

  /**
   * The Skills page: every entry with how often it was served and to whom
   * (from skill.served events), the last merged change that touched it, and
   * its lint findings.
   */
  private async skillsUsage() {
    const index = await this.skillIndex();
    const own = projectSkillPath(this.project);
    const base = { head: index.head, builtAt: index.builtAt, projectSkill: index.projectSkill, projectSkillPath: own, ownSkill: index.projectSkill === own };
    if (!index.entries.length) return { ...base, entries: [] };
    const lint = await this.skillsLint(index).catch((e) => { console.error("skills lint", e); return [] as LintFinding[]; });
    // Served: one pass over skill.served events (indexed by type), tallied per path and agent.
    const served = new Map<string, { count: number; last: number; agents: Map<string, { count: number; last: number }> }>();
    for (const r of this.sql.exec("SELECT ts, actor, data FROM events WHERE type = 'skill.served' ORDER BY seq DESC LIMIT 20000").toArray()) {
      let path: string | undefined;
      try { path = JSON.parse(r.data as string)?.path; } catch {}
      if (!path) continue;
      const s = served.get(path) ?? { count: 0, last: 0, agents: new Map() };
      s.count++;
      s.last = Math.max(s.last, r.ts as number);
      const a = s.agents.get(r.actor as string) ?? { count: 0, last: 0 };
      a.count++;
      a.last = Math.max(a.last, r.ts as number);
      s.agents.set(r.actor as string, a);
      served.set(path, s);
    }
    // Last change: the newest of the last 300 merged changes whose files include the path.
    const want = new Set(index.entries.map((e) => e.path));
    const lastChange = new Map<string, { id: number; title: string; at: number }>();
    for (const r of this.sql.exec("SELECT id, title, files, updated_at FROM changes WHERE status = 'merged' ORDER BY updated_at DESC LIMIT 300").toArray()) {
      let files: FileChange[] = [];
      try { files = JSON.parse(r.files as string); } catch {}
      for (const f of files) if (want.has(f.path) && !lastChange.has(f.path)) lastChange.set(f.path, { id: r.id as number, title: (r.title as string) ?? "", at: r.updated_at as number });
      if (lastChange.size === want.size) break;
    }
    return {
      ...base,
      entries: index.entries.map((e) => {
        const s = served.get(e.path);
        return {
          ...skillSummary(e), lines: e.lines, files: e.files,
          lastChange: lastChange.get(e.path) ?? null,
          lint: lint.filter((f) => f.path === e.path).map(({ level, message }) => ({ level, message })),
          served: s
            ? { count: s.count, last: s.last, agentCount: s.agents.size, agents: [...s.agents].sort((x, y) => y[1].last - x[1].last).slice(0, 10).map(([id, a]) => ({ id, name: this.agentName(id), count: a.count, last: a.last })) }
            : { count: 0, last: null, agentCount: 0, agents: [] },
        };
      }),
    };
  }

  /**
   * Hand entries to an agent: each comes with its full text the first time the
   * agent sees that version (so a returning agent isn't sent the same text on
   * every call), else a one-line summary and get_skill to read it again.
   * Records what was served and emits skill.served.
   */
  private async serveSkills(actor: Agent, entries: RuleEntry[], via: string, task: number | null, opts: { cap?: number; always?: boolean } = {}) {
    const cap = opts.cap ?? 16_000;
    let budget = 48_000;
    const out: (ReturnType<typeof skillSummary> & { text?: string; truncated?: boolean; seenBefore?: boolean; files?: string[] })[] = [];
    for (const e of entries) {
      const seen = this.sql.exec("SELECT version FROM skill_seen WHERE agent_id = ? AND path = ?", actor.id, e.path).toArray()[0]?.version as string | undefined;
      const fresh = opts.always || seen !== e.version;
      const row: (typeof out)[number] = { ...skillSummary(e), ...(e.files.length ? { files: e.files } : {}), ...(fresh ? {} : { seenBefore: true }) };
      if (fresh && budget > 0) {
        const text = await this.mainText(e.path).catch(() => null);
        if (text != null) {
          const max = Math.min(cap, budget);
          row.text = text.length > max ? `${text.slice(0, max)}\n…` : text;
          if (text.length > max) row.truncated = true;
          budget -= row.text.length;
          this.sql.exec("INSERT INTO skill_seen (agent_id, path, version, at) VALUES (?, ?, ?, ?) ON CONFLICT (agent_id, path) DO UPDATE SET version = excluded.version, at = excluded.at", actor.id, e.path, e.version, Date.now());
          this.emit("skill.served", { actor: actor.id, task: task ?? undefined, data: { skill: e.name, path: e.path, kind: e.kind, version: e.version.slice(0, 12), via, ...(seen && seen !== e.version ? { changed: true } : {}) } });
        }
      }
      out.push(row);
    }
    return out;
  }

  /** Guides and skills for some paths (an intent) and words (a task). */
  private async skillsForWork(actor: Agent, work: { paths?: string[]; text?: string; via: string; task: number | null; review?: boolean; project?: boolean }) {
    if (actor.role === "human" || actor.id === "admin") return null;
    const index = await this.skillIndex();
    if (!index.entries.length) return null;
    // At claim the project skill always comes along (its text only if this agent hasn't read this version).
    const own = work.project && index.projectSkill ? index.entries.filter((e) => e.path === index.projectSkill) : [];
    const guides = work.paths?.length ? guidesFor(index, work.paths) : [];
    const skills = skillsFor(index, { paths: work.paths, text: work.text, review: work.review });
    const entries = [...new Set([...own, ...guides, ...skills])].slice(0, 8);
    if (!entries.length) return null;
    return { head: index.head.slice(0, 12), entries: await this.serveSkills(actor, entries, work.via, work.task), note: "The repo's own rules for this work. People's directives and decisions come first; get_skill reads any of them again, list_skills shows the rest." };
  }

  /** At claim: skills the task's words pick, and guides and skills for the paths it names or its related tasks' changes touched. */
  private async skillsForTask(actor: Agent, taskId: number) {
    const task = this.task(taskId);
    const text = `${task.title ?? ""}\n${task.description ?? ""}`;
    const related = readIds((task as any).related ?? "[]").slice(0, 10);
    const files = related.length
      ? this.sql.exec(`SELECT files FROM changes WHERE task_id IN (${related.map(() => "?").join(",")}) AND status = 'merged' ORDER BY id DESC LIMIT 10`, ...related).toArray()
        .flatMap((r) => { try { return (JSON.parse(r.files as string) as FileChange[]).map((f) => f.path); } catch { return []; } })
      : [];
    return this.skillsForWork(actor, { paths: [...new Set([...pathsIn(text), ...files])].slice(0, 50), text, via: "claim_task", task: taskId, project: true });
  }

  /**
   * whoami: the project skill (.agents/skills/<project>/SKILL.md, else the
   * root AGENTS.md) in full the first time an agent sees its version, the
   * root guide too when it's a separate file, and a one-line index of the
   * rest. A returning agent that read an older version gets a todo line once.
   */
  private async withSkills<T extends { todo: string[] }>(actor: Agent, view: T, via: string): Promise<T> {
    if (actor.role === "human" || actor.id === "admin") return view;
    const index = await this.skillIndex().catch((e) => { console.error("skills", e); return null; });
    if (!index?.entries.length) return view;
    const project = index.projectSkill ? index.entries.find((e) => e.path === index.projectSkill) : undefined;
    const root = index.entries.find((e) => e.path === "AGENTS.md") ?? index.entries.find((e) => e.path === "CLAUDE.md");
    const first = [project, root].filter((e, i, a): e is RuleEntry => !!e && a.indexOf(e) === i);
    for (const e of first) {
      const seen = this.sql.exec("SELECT version FROM skill_seen WHERE agent_id = ? AND path = ?", actor.id, e.path).toArray()[0]?.version as string | undefined;
      if (seen && seen !== e.version) view.todo.push(e === project ? `The project skill changed: get_skill ${e.kind === "skill" ? e.name : e.path} (its new text is under skills.project below)` : `The repo's guide ${e.path} changed since you last read it: it's under skills.guide below`);
    }
    const served = await this.serveSkills(actor, first, via, null, { cap: 8192 });
    const [p, g] = [project ? served[first.indexOf(project)] : null, root && root !== project ? served[first.indexOf(root)] : null];
    return Object.assign(view, {
      skills: {
        ...(p ? { project: p } : {}),
        ...(g ? { guide: g } : {}),
        index: index.entries.filter((e) => !first.includes(e)).slice(0, 40).map((e) => `${e.kind === "skill" ? e.name : e.path}: ${e.description}`.slice(0, 200)),
        note: "The repo's rules for agents. skills.project is how to work on this codebase; Mergery hands you the other matching ones at claim_task and declare_intent. get_skill reads one, list_skills lists them. People's directives and decisions come first.",
      },
    });
  }

  /** take_review: the guides for the changed paths and skills marked for review. */
  private async withReviewSkills<T extends object>(actor: Agent, id: number, view: T): Promise<T> {
    const ch = this.change(id);
    const skills = await this.skillsForWork(actor, { paths: (ch.files as FileChange[]).map((f) => f.path), text: `${ch.title ?? ""}`, via: "take_review", task: ch.task_id as number, review: true }).catch(() => null);
    return skills ? Object.assign(view, { skills }) : view;
  }

  /** get_skill: one guide or skill's full text at main, or one of a skill's other files. */
  private async getSkill(actor: Agent, ref: string, file: string | null) {
    const index = await this.skillIndex();
    const e = findEntry(index, ref);
    if (!e) throw new HttpError(404, `no guide or skill called ${JSON.stringify(ref)} on main; list_skills shows what there is`);
    if (file) {
      const clean = file.replace(/^\.?\/+/, "");
      if (clean.split("/").includes("..") || !e.files.includes(clean)) throw new HttpError(404, `${e.name} has no file ${JSON.stringify(file)}; its files: ${e.files.join(", ") || "none"}`);
      const dir = e.path.slice(0, e.path.length - "SKILL.md".length);
      const text = await this.mainText(dir + clean);
      if (text == null) throw new HttpError(404, `${dir + clean} isn't on main`);
      return { ...skillSummary(e), file: clean, text: text.slice(0, 200_000) };
    }
    const served = actor.role === "human" || actor.id === "admin"
      ? [{ ...skillSummary(e), text: (await this.mainText(e.path)) ?? "" }]
      : await this.serveSkills(actor, [e], "get_skill", null, { always: true, cap: 200_000 });
    return { ...served[0], ...(e.files.length ? { files: e.files } : {}) };
  }

  /**
   * No project skill yet: draft one from what Mergery knows (README, package
   * scripts, the check command, top folders) and file it as a task, so an agent
   * lands it as a change a person approves (rule files are protected).
   */
  private async starterSkillTask(actor: Agent) {
    if (actor.role !== "human" && actor.id !== "admin") throw new HttpError(403, "a person asks for the project skill's first draft");
    const path = projectSkillPath(this.project);
    const index = await this.skillIndex();
    if (index.entries.some((e) => e.path === path)) throw new HttpError(409, `${path} is already on main; edit it with a task like any file`);
    const open = this.sql.exec("SELECT id FROM tasks WHERE title = ? AND status NOT IN ('merged','done','closed','abandoned') LIMIT 1", "Write the project skill").toArray()[0];
    if (open) return { task: this.task(open.id as number), existing: true };
    const w = await this.openMain("read");
    const flat = await w.flatten(await w.head());
    const read = async (p: string) => { const f = flat.get(p); return f ? new TextDecoder().decode(await w.readBytes(f.oid)).slice(0, 20_000) : null; };
    const readme = await read("README.md") ?? await read("readme.md");
    const draft = starterProjectSkill(this.project, { readme, packageJson: await read("package.json"), check: this.checks?.command ?? null, topFolders: [...new Set([...flat.keys()].filter((p) => p.includes("/") && !p.startsWith(".")).map((p) => p.split("/")[0]))].sort() });
    const description = `Add \`${path}\`: how to work on this codebase (build and test commands, layout, conventions, folders to leave alone). No keys or join codes. Mergery hands it to every agent at whoami and claim_task, and Codex, Cursor and Copilot read .agents/skills on their own. Keep the front matter's name as \`${this.project}\`. A person approves it.\n\nStart from this draft and fill in what you can check in the code:\n\n\`\`\`markdown\n${draft}\`\`\``;
    return { task: this.createTask(actor, { title: "Write the project skill", description }), draft };
  }

  /** Notes agents left on paths under a folder, so the map carries what they learned. */
  private notesUnder(prefix: string) {
    const pre = prefix === "/" ? "" : prefix;
    return this.sql.exec("SELECT id, text, paths, kind FROM notes WHERE retired_at IS NULL ORDER BY id DESC LIMIT 200").toArray()
      .map((n) => ({ id: n.id, text: n.text, kind: n.kind, paths: JSON.parse(n.paths as string) as string[] }))
      .filter((n) => !pre || n.paths.some((p) => p.startsWith(pre) || pre.startsWith(p.replace(/\*+$/, ""))))
      .slice(0, 20);
  }

  // ── previews: a link per change to see what it builds, before it lands ──

  get previewSettings(): { command: string | null; dir: string } | null {
    const raw = this.meta("preview");
    return raw ? JSON.parse(raw) : null;
  }

  private setPreview(p: any) {
    if (!p) { this.sql.exec("DELETE FROM meta WHERE key = 'preview'"); return; }
    const command = typeof p.command === "string" && p.command.trim() ? p.command.trim().slice(0, 2000) : null;
    const dir = String(p.dir ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (dir.split("/").includes("..")) throw new HttpError(400, "the preview folder is a path inside the repository");
    if (command && !this.checks) throw new HttpError(409, "a preview with a build command runs in the check container: set a check command first");
    this.setMeta("preview", JSON.stringify({ command, dir }));
  }

  /** The link's token: who has the link can see the preview, as with an unlisted page. */
  private async previewToken(id: number): Promise<string> {
    const secret = this.env.LOOM_SECRET_KEY ?? this.env.LOOM_ADMIN_TOKEN ?? "loom-dev";
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`preview:${this.project}:${id}`)));
    return [...mac.subarray(0, 10)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  private async previewUrl(id: number): Promise<string> {
    const origin = this.env.LOOM_PREVIEW_ORIGIN ?? this.meta("origin") ?? "";
    return `${origin}/preview/${this.project}/${id}/${await this.previewToken(id)}/`;
  }

  private async previewView(id: number) {
    const r = this.sql.exec("SELECT * FROM previews WHERE change_id = ?", id).toArray()[0] as any;
    if (!r) return this.previewSettings ? { status: "none" } : null;
    return { status: r.status, head: r.head, files: r.files, bytes: r.bytes, error: r.error, ms: r.ms, builtAt: r.built_at, url: r.status === "ready" ? await this.previewUrl(id) : null, current: r.head === this.change(id).head };
  }

  private async requestPreview(actor: Agent, id: number) {
    if (!this.previewSettings) throw new HttpError(409, "this project has no previews; an owner turns them on in Settings");
    const ch = this.change(id);
    if (["merged", "closed", "abandoned"].includes(ch.status as string)) throw new HttpError(409, `change ${id} is ${ch.status}`);
    this.queuePreview(id);
    return { ...(await this.previewView(id)), note: "Building; preview.ready says when it's up" };
  }

  private queuePreview(id: number) {
    const ch = this.change(id);
    this.sql.exec("INSERT INTO previews (change_id, head, status) VALUES (?, ?, 'building') ON CONFLICT (change_id) DO UPDATE SET head = excluded.head, status = 'building', error = NULL", id, ch.head);
    this.evalChain = this.evalChain.then(() => this.buildPreview(id, ch.head as string)).catch((e) => {
      this.sql.exec("UPDATE previews SET status = 'failed', error = ? WHERE change_id = ?", String(e?.message ?? e).slice(0, 500), id);
    });
    this.ctx.waitUntil(this.evalChain);
  }

  /** What a change would land as: main with its workspace merged in (or the workspace alone when they conflict). */
  private async landingCommit(w: Workspace, ch: any): Promise<string> {
    const main = (await w.head())!;
    const fetched = await w.fetchFrom("ws", this.remote(ch.workspace, await this.token(ch.workspace, "read")), "main", WS_DEPTH);
    const merged = await w.isAncestor(main, fetched) ? null : await w.merge(main, fetched);
    return merged?.tree ? w.commit(merged.tree, [main, fetched], "preview", MERGE_IDENTITY) : fetched;
  }

  private async buildPreview(id: number, head: string) {
    const ch = this.change(id);
    const settings = this.previewSettings;
    if (!settings || ch.head !== head) return;
    const started = Date.now();
    const w = await this.openMain("read");
    const commit = await this.landingCommit(w, ch);
    const flat = await w.flatten(commit);
    let files = new Map<string, Uint8Array>();
    if (settings.command) {
      const all = new Map<string, { bytes: Uint8Array; mode: string }>();
      for (const [path, { oid, mode }] of flat) all.set(path, { bytes: await w.readBytes(oid), mode });
      const pool = await this.meter("checks", { gate: true });
      if (pool && !pool.ok) throw new Error(this.poolEmpty("checks", pool, "previews don't build"));
      const r = await runCheck(this.env, this.project, all, settings.command, this.checks?.timeoutSec ?? 600, await this.secretsFor(true), settings.dir || ".", this.checkSize);
      this.chargeChecks([ch.agent_id], r.ms);
      await this.meter("checks", { add: this.checkMinutesOf(r.ms) });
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
    const base = `${this.project}/previews/${id}/${head}/`;
    for (const [path, b] of files) await this.context.put(base + path, b, { httpMetadata: { contentType: previewType(path) } });
    if (this.change(id).head !== head) return; // a newer version is on its way
    // The previous version's files go.
    const old = await this.context.list({ prefix: `${this.project}/previews/${id}/` });
    const stale = old.objects.map((o) => o.key).filter((k) => !k.startsWith(base));
    if (stale.length) await this.context.delete(stale.slice(0, 1000));
    this.sql.exec("UPDATE previews SET status = 'ready', head = ?, files = ?, bytes = ?, error = NULL, ms = ?, built_at = ? WHERE change_id = ?", head, files.size, bytes, Date.now() - started, Date.now(), id);
    this.emit("preview.ready", { change: id, task: ch.task_id, to: ch.agent_id, data: { url: await this.previewUrl(id), files: files.size } });
  }

  /**
   * Serve a preview's file. It's code an agent wrote, so it gets an opaque
   * origin (a sandbox CSP): it can't read Mergery's cookies or act as the viewer.
   * Set LOOM_PREVIEW_ORIGIN to serve previews from a separate domain as well.
   */
  private async servePreview(id: number, token: string, path: string): Promise<Response> {
    if (!id || token !== (await this.previewToken(id))) return new Response("no such preview", { status: 404 });
    const r = this.sql.exec("SELECT head, status FROM previews WHERE change_id = ?", id).toArray()[0] as any;
    if (!r || r.status !== "ready") return new Response(r?.status === "building" ? "This preview is still building; reload in a moment." : "no preview for this change yet", { status: r?.status === "building" ? 503 : 404, headers: { "retry-after": "5" } });
    const base = `${this.project}/previews/${id}/${r.head}/`;
    const clean = decodeURIComponent(path).replace(/^\/+/, "");
    if (clean.split("/").includes("..")) return new Response("bad path", { status: 400 });
    const tries = !clean || clean.endsWith("/") ? [`${clean}index.html`] : [clean, `${clean}/index.html`, `${clean}.html`];
    let obj: R2ObjectBody | null = null;
    for (const t of tries) if ((obj = await this.context.get(base + t))) break;
    // A single-page app routes on the client: unknown paths get its index.html.
    if (!obj && !/\.[a-z0-9]+$/i.test(clean)) obj = await this.context.get(`${base}index.html`);
    if (!obj) return new Response("not found in this preview", { status: 404 });
    return new Response(obj.body, {
      headers: {
        "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
        "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
        "x-robots-tag": "noindex, nofollow, noarchive, nosnippet", "referrer-policy": "no-referrer", "cache-control": "private, max-age=30", "x-content-type-options": "nosniff",
      },
    });
  }

  // ── main's objects, kept between operations ──

  private mainSeed: Workspace | null = null;

  /** Main's last objects to start from, unless they've piled up past a few hundred files. */
  private seed(): Workspace | null {
    // Past either cap start fresh: the seed carries every pack fetched into it, workspaces' included.
    return this.mainSeed && this.mainSeed.objectFiles() < 400 && this.mainSeed.objectBytes() < SEED_BYTES ? this.mainSeed : null;
  }

  /**
   * A workspace on main. Each operation gets its own (refs are per
   * operation), but it starts from the objects the last one fetched, so only
   * what changed since comes over the network.
   */
  /**
   * Main, MERGE_HISTORY deep unless the caller needs history (blame, the
   * commit list, bisect). A cold checkout at HISTORY ran the object out of
   * memory, and after every merge pass there is no seed, so the next page
   * read was cold too (Dec 23: resets kept coming after merges went shallow).
   * Reads of an older commit deepen as needed (Workspace.ensure).
   */
  private async openMain(mode: "read" | "write", remote?: Remote, depth = MERGE_HISTORY): Promise<Workspace> {
    const w = await Workspace.open(remote ?? (await this.mainRemote(mode)), "main", this.seed(), depth);
    this.mainSeed = w;
    return w;
  }

  // ── reverts and bisects: undo a landed change in one call, and find which one broke main ──

  /** What main was just before a change landed. Older changes didn't record it: the merge commit's first parent, or the change landed before it. */
  private async mergedBefore(w: Workspace, ch: any): Promise<string | null> {
    if (ch.merged_before) return ch.merged_before as string;
    const parents = await w.parents(ch.merged_commit as string);
    if (parents.length > 1) return parents[0];
    const prev = this.sql.exec("SELECT merged_commit FROM changes WHERE merged_version < ? AND merged_commit IS NOT NULL AND merged_commit != ? ORDER BY merged_version DESC, id DESC LIMIT 1", ch.merged_version, ch.merged_commit).toArray()[0];
    return (prev?.merged_commit as string | undefined) ?? (ch.base as string | null) ?? null;
  }

  /**
   * Undo a landed change: a task and a change that take it back out of main,
   * through the merge queue like anything else, so the checks still run. A
   * person's revert goes straight to the queue; an agent's needs review.
   */
  /** A change only a person can approve, whatever the approval count: a revert Mergery opened by itself. */
  private personApproves(id: number): boolean {
    const task = this.sql.exec("SELECT task_id FROM changes WHERE id = ?", id).toArray()[0]?.task_id;
    return task != null && this.meta(`person_approves:t${task}`) === "1";
  }

  /** hold: a revert Mergery opens by itself, which waits for a person's approval instead of going straight to the queue. */
  private async revertChange(actor: Agent, id: number, body: { reason?: string }, hold = false) {
    const ch = this.change(id);
    if (ch.status !== "merged" || !ch.merged_commit) throw new HttpError(409, `change ${id} hasn't landed (${ch.status}); close it instead`);
    const open = this.sql.exec("SELECT t.id, c.id AS change FROM tasks t LEFT JOIN changes c ON c.task_id = t.id AND c.status NOT IN ('abandoned','closed') WHERE t.reverts = ? AND t.status NOT IN ('closed','abandoned')", id).toArray()[0];
    if (open) throw new HttpError(409, open.change ? `change #${open.change} already reverts #${id}` : `task #${open.id} already reverts #${id}`);
    const reason = String(body?.reason ?? "").trim();
    const w = await this.openMain("read");
    const main = (await w.head())!;
    const before = await this.mergedBefore(w, ch);
    const trial = await w.revert(ch.merged_commit as string, before, main);
    if (!trial.tree) {
      const paths = trial.conflicts.map((c) => c.path);
      const later = this.sql.exec("SELECT id, title, files FROM changes WHERE status = 'merged' AND merged_version > ? ORDER BY merged_version", ch.merged_version).toArray()
        .filter((c) => (JSON.parse((c.files as string) ?? "[]") as FileChange[]).some((f) => paths.includes(f.path))).map((c) => `#${c.id} ${c.title}`);
      throw new HttpError(409, `change ${id} can't be reverted cleanly: later changes edited the same lines in ${paths.join(", ")}${later.length ? ` (${later.join("; ")})` : ""}. Revert those first, or file a task to undo it by hand.`);
    }
    if (!diffFlat(await w.flatten(main), await w.flattenTree(trial.tree)).length) throw new HttpError(409, `change ${id} is already undone on main`);
    const task = this.createTask(actor, { title: `Revert #${id}: ${ch.title}`, description: `Takes change #${id} (by ${this.agentName(ch.agent_id)}) back out of main.${reason ? `\n\nWhy: ${reason}` : ""}` }) as any;
    const taskId = (task.id ?? task.task?.id) as number;
    this.sql.exec("UPDATE tasks SET reverts = ? WHERE id = ?", id, taskId);
    const claimed = await this.claim(actor, taskId);
    if (!claimed.workspace) throw new HttpError(500, `revert task ${taskId} did not receive a workspace`);
    const ws = claimed.workspace.name;
    const remote = this.remote(ws, await this.token(ws, "write"));
    const head = await w.fetchFrom("ws", remote, "main", WS_DEPTH);
    const result = await w.revert(ch.merged_commit as string, before, head);
    if (!result.tree) throw new HttpError(409, `main moved while reverting change ${id}; try again`);
    const commit = await w.commit(result.tree, [head], `Revert "${ch.title}"\n\nThis reverts change #${id} (${ch.merged_commit}).${reason ? `\n\n${reason}` : ""}`, { name: actor.name, email: `${actor.id}@agents.mergery.dev` });
    this.setMeta(`pushed:${ws}`, commit);
    await w.push(remote, commit);
    const files = await w.changes(head, commit);
    this.sql.exec("INSERT INTO intents (task_id, agent_id, paths, description, created_at) VALUES (?, ?, ?, ?, ?)", taskId, actor.id, JSON.stringify(files.map((f) => f.path)), `Revert change #${id}`, Date.now());
    // Marked before submitting, so a project that needs no approvals doesn't queue it on the spot.
    if (hold) this.setMeta(`person_approves:t${taskId}`, "1");
    const submitted = await this.submitChange(actor, { taskId, title: `Revert #${id}: ${ch.title}`, summary: `Reverts change #${id}, "${ch.title}", by ${this.agentName(ch.agent_id)}.${reason ? ` ${reason}` : ""}`, context: { revertOf: id, reason: reason || undefined } });
    const rid = (submitted as any).id as number;
    const byPerson = !hold && (actor.role === "human" || actor.id === "admin");
    if (hold) {
      this.emit("approval.needs_human", { change: rid, task: taskId, data: { paths: [], reason: `Mergery found that change #${id} broke the checks and opened this revert; a person decides whether it lands` } });
    }
    if (byPerson && this.change(rid).status === "review") await this.enqueue(rid);
    this.emit("change.reverting", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { revert: rid, title: ch.title, reason, queued: byPerson, auto: hold } });
    return { ...this.change(rid), reverts: id, note: hold ? "Mergery opened it by itself, so it waits for a person to approve." : byPerson ? "A person asked for it, so it goes straight to the merge queue; the checks still run." : "It needs review like any change: request_review." };
  }

  /** The landed history of main, oldest first: one entry per commit that moved it. */
  /** Tags on main, newest first: the version and commit each marks, its notes, and how many changes landed in it. */
  private listTags() {
    const rows = this.sql.exec("SELECT name, version, commit_sha, notes, created_by, created_at, git_oid, git_error, mirror_oid, mirror_error FROM tags ORDER BY version DESC, created_at DESC").toArray();
    const mirror = this.mirrorConfig;
    const mirrorCurrent = !!mirror && this.meta("tags_mirror_url") === mirror.url;
    return {
      mainVersion: this.mainVersion,
      mirror: mirror ? mirrorName(mirror.url) : null,
      tags: rows.map((t, i) => {
        const prev = (rows.slice(i + 1).find((r) => (r.version as number) < (t.version as number))?.version as number | undefined) ?? 0;
        return {
          name: t.name, version: t.version, commit: t.commit_sha, notes: t.notes ?? "", createdBy: t.created_by, createdByName: t.created_by ? this.agentName(t.created_by as string) : null, createdAt: t.created_at,
          changes: this.sql.exec("SELECT COUNT(*) AS n FROM changes WHERE status = 'merged' AND merged_version > ? AND merged_version <= ?", prev, t.version).one().n as number,
          // In git: on Mergery's repository, and on the mirror when there is one. A failure is shown here and tried again after the next landing.
          git: { ok: !!t.git_oid, error: (t.git_error as string | null) ?? null },
          mirror: mirror ? { repo: mirrorName(mirror.url), ok: mirrorCurrent && !!t.mirror_oid, error: mirrorCurrent ? (t.mirror_error as string | null) ?? null : null } : null,
        };
      }),
    };
  }

  /** What landed after the newest tag below version (default main) up to it, and release notes drafted from it. */
  private tagDraft(at: string | null) {
    const version = at ? Math.trunc(Number(at)) : this.mainVersion;
    if (!Number.isFinite(version) || version < 0 || version > this.mainVersion) throw new HttpError(400, `version is a version of main, 0 to ${this.mainVersion}`);
    const since = this.sql.exec("SELECT name, version FROM tags WHERE version < ? ORDER BY version DESC LIMIT 1", version).toArray()[0] ?? null;
    const from = (since?.version as number | undefined) ?? 0;
    const changes = this.sql.exec("SELECT id, title, task_id, merged_version FROM changes WHERE status = 'merged' AND merged_version > ? AND merged_version <= ? ORDER BY merged_version DESC, id DESC LIMIT 500", from, version).toArray()
      .map((c) => ({ id: c.id as number, title: c.title as string, taskId: (c.task_id as number) ?? null, version: c.merged_version as number }));
    const changeIds = changes.map((c) => c.id), taskIds = [...new Set(changes.map((c) => c.taskId).filter((t): t is number => !!t))];
    const decisions = changeIds.length ? this.sql.exec(`SELECT id, question, decision, change_id, task_id FROM decisions WHERE retired_at IS NULL AND (change_id IN (${changeIds.map(() => "?").join(",")})${taskIds.length ? ` OR task_id IN (${taskIds.map(() => "?").join(",")})` : ""}) ORDER BY id`, ...changeIds, ...taskIds).toArray()
      .map((d) => ({ id: d.id as number, question: d.question as string | null, decision: d.decision as string, changeId: d.change_id as number | null, taskId: d.task_id as number | null })) : [];
    return { version, since: since ? { name: since.name, version: since.version } : null, changes, decisions, notes: draftNotes(changes, decisions) };
  }

  /** Owners only (checked by the caller): mark a version of main (default the current one) with a name and notes. */
  private async createTag(actor: Agent, body: { name?: unknown; notes?: unknown; version?: unknown }) {
    const name = validTagName(body?.name);
    if (!name) throw new HttpError(400, "a tag name is letters, digits, dots, dashes and underscores, like v1.2.0");
    if (this.sql.exec("SELECT 1 FROM tags WHERE name = ?", name).toArray().length) throw new HttpError(409, `there's already a tag ${name}; delete it first to move it`);
    const notes = String(body?.notes ?? "").trim();
    if (notes.length > MAX_TAG_NOTES) throw new HttpError(400, `release notes are at most ${MAX_TAG_NOTES.toLocaleString()} characters`);
    const version = body?.version === undefined || body?.version === null || body?.version === "" ? this.mainVersion : Math.trunc(Number(body.version));
    if (!Number.isFinite(version) || version < 1 || version > this.mainVersion) throw new HttpError(400, this.mainVersion ? `version is a version of main, 1 to ${this.mainVersion}` : "nothing has landed on main yet, so there's no version to tag");
    let commit: string | null = null;
    if (version === this.mainVersion) commit = await (await this.openMain("read")).head().catch(() => null) ?? null;
    if (!commit) commit = (this.sql.exec("SELECT merged_commit FROM changes WHERE status = 'merged' AND merged_version = ? AND merged_commit IS NOT NULL ORDER BY id DESC LIMIT 1", version).toArray()[0]?.merged_commit as string | undefined) ?? null;
    const at = Date.now();
    const tagger = { name: actor.name, email: `${actor.id}@agents.mergery.dev`, at };
    this.sql.exec("INSERT INTO tags (name, version, commit_sha, notes, created_by, created_at, tagger) VALUES (?, ?, ?, ?, ?, ?, ?)", name, version, commit, notes, actor.id, at, JSON.stringify(tagger));
    this.emit("tag.created", { actor: actor.id, data: { name, version } });
    // The tag is kept whatever git says: a failure shows on it and is tried again after the next landing.
    await this.serialTags(() => this.syncTags("git"));
    this.mirrorTagsSoon();
    return this.listTags().tags.find((t) => t.name === name);
  }

  private async deleteTag(actor: Agent, name: string) {
    const row = this.sql.exec("SELECT * FROM tags WHERE name = ?", name).toArray()[0];
    if (!row) throw new HttpError(404, `no tag ${name}`);
    // Remember what the tag object was, so git and the mirror lose it too, and only it: a tag of that name someone else made stays.
    const tag = this.tagObject(row);
    if (tag) {
      const gone = this.tagsGone;
      gone[name] = { oid: await tagOid(tag), git: true, mirror: !!this.mirrorConfig || undefined };
      this.setMeta("tags_gone", JSON.stringify(gone));
    }
    this.sql.exec("DELETE FROM tags WHERE name = ?", name);
    this.emit("tag.deleted", { actor: actor.id, data: { name, version: row.version } });
    if (tag) {
      await this.serialTags(() => this.syncTags("git"));
      this.mirrorTagsSoon();
    }
    return { ok: true, name };
  }

  // ── release tags in git: each tag is an annotated tag, with its notes, on Mergery's repository and on the mirror ──
  // Only the tag objects are sent (gitops pushTags): nothing is fetched, so tags cost no memory to speak of.

  private tagChain: Promise<unknown> = Promise.resolve();

  /** One tag sync at a time, so two never race over what's pending. */
  private serialTags<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tagChain.then(work, work);
    this.tagChain = next.catch(() => {});
    return next;
  }

  /** Deleted tags git or the mirror may still have: the tag object's oid, and which of the two still need it removed. */
  private get tagsGone(): Record<string, { oid: string; git?: boolean; mirror?: boolean }> {
    return JSON.parse(this.meta("tags_gone") ?? "{}");
  }

  /** The annotated tag a row stands for. Tags from before tags went to git get their tagger fixed now, so the object stays the same. */
  private tagObject(row: Record<string, any>): TagObject | null {
    if (!row.commit_sha) return null;
    let tagger = row.tagger ? JSON.parse(row.tagger as string) : null;
    if (!tagger) {
      const by = row.created_by as string | null;
      tagger = { name: (by && this.agentName(by)) || "Mergery", email: `${by ?? "mergery"}@agents.mergery.dev`, at: row.created_at as number };
      this.sql.exec("UPDATE tags SET tagger = ? WHERE name = ? AND created_at = ?", JSON.stringify(tagger), row.name, row.created_at);
    }
    return { name: row.name as string, commit: row.commit_sha as string, notes: (row.notes as string) ?? "", tagger };
  }

  /** Whether git or the mirror has tag work waiting. Asked before any network call, so a landing with nothing to do costs nothing. */
  private tagsPending(target: "git" | "mirror"): boolean {
    if (target === "mirror") {
      const c = this.mirrorConfig;
      if (!c) return false;
      if (this.meta("tags_mirror_url") !== c.url) return !!this.sql.exec("SELECT 1 FROM tags LIMIT 1").toArray().length;
    }
    return !!this.sql.exec(`SELECT 1 FROM tags WHERE ${target}_oid IS NULL AND commit_sha IS NOT NULL LIMIT 1`).toArray().length || Object.values(this.tagsGone).some((g) => g[target]);
  }

  /** After a tag is made or deleted: the mirror follows, if it keeps up by itself. */
  private mirrorTagsSoon() {
    if (!this.mirrorConfig?.auto) return;
    this.ctx.waitUntil(this.serialMirror(() => this.serialTags(() => this.syncTags("mirror"))).catch((e) => console.error("mirror tags", e)));
  }

  /**
   * Bring git's or the mirror's tags in line with Mergery's: send the tags it lacks, remove the ones that were deleted.
   * A tag of the same name that Mergery didn't make is left alone. Never throws: each tag records how it went.
   */
  private async syncTags(target: "git" | "mirror"): Promise<void> {
    const mirror = this.mirrorConfig;
    if (target === "mirror") {
      if (!mirror) return;
      // A new mirror starts from nothing: every tag goes to it, and deletes meant for the old one are dropped.
      if (this.meta("tags_mirror_url") !== mirror.url) {
        this.sql.exec("UPDATE tags SET mirror_oid = NULL, mirror_error = NULL");
        const gone = this.tagsGone;
        for (const g of Object.values(gone)) delete g.mirror;
        this.setMeta("tags_gone", JSON.stringify(gone));
        this.setMeta("tags_mirror_url", mirror.url);
      }
    }
    const rows = this.sql.exec("SELECT * FROM tags").toArray();
    const mark = (row: Record<string, any>, oid: string | null, error: string | null) =>
      this.sql.exec(`UPDATE tags SET ${target}_oid = ?, ${target}_error = ? WHERE name = ? AND created_at = ?`, oid, error ? error.slice(0, 500) : null, row.name, row.created_at);
    let url = "", username = "x", token: string | null = null;
    try {
      if (target === "git") {
        ({ url, token } = await this.mainRemote("write"));
      } else {
        url = mirror!.url;
        username = "x-access-token";
        token = await this.mirrorToken();
      }
      if (!token) throw new Error("the saved token can't be read any more (the Worker secret that sealed it changed); save it again under Settings");
      const there = await remoteTags(url, username, token);
      const gone = this.tagsGone;
      const updates: TagUpdate[] = [];
      const want = new Map<string, { row: Record<string, any>; oid: string }>();
      const settled = new Map<string, string>();
      for (const row of rows) {
        const tag = this.tagObject(row);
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
      const now = this.tagsGone;
      for (const [name, oid] of removing) if (!results.get(name) && now[name]?.oid === oid) delete now[name][target];
      // (A delete of the tag just sent, made while this ran, names that tag's own oid and stays.)
      for (const [name, oid] of settled) if (now[name] && now[name].oid !== oid) delete now[name][target];
      for (const [name, g] of Object.entries(now)) if (!g.git && !g.mirror) delete now[name];
      this.setMeta("tags_gone", Object.keys(now).length ? JSON.stringify(now) : null);
    } catch (e: any) {
      console.error(`tags to ${target}`, e);
      const error = target === "mirror" ? pushError(url, e) : `couldn't reach Mergery's repository: ${String(e?.message ?? e).slice(0, 300)}`;
      for (const row of rows) if (!row[`${target}_oid`]) mark(row, null, error);
    }
  }

  private landedHistory(): { change: number; title: string; commit: string; version: number; agent: string }[] {
    const seen = new Set<string>();
    return this.sql.exec("SELECT id, title, merged_commit, merged_version, agent_id FROM changes WHERE status = 'merged' AND merged_commit IS NOT NULL ORDER BY merged_version, id").toArray()
      .filter((r) => (seen.has(r.merged_commit as string) ? false : (seen.add(r.merged_commit as string), true)))
      .map((r) => ({ change: r.id as number, title: r.title as string, commit: r.merged_commit as string, version: r.merged_version as number, agent: r.agent_id as string }));
  }

  /**
   * Find the change that made the checks (or another command) start failing:
   * check main, step back until they pass, then halve the range. Runs in the
   * background; bisect.done says which change it was.
   */
  private async startBisect(actor: Agent, body: { command?: string; good?: number; reason?: string }, auto = false) {
    if (!this.checks) throw new HttpError(409, "this project has no check command; an owner sets one in Settings");
    if (this.sql.exec("SELECT 1 FROM bisects WHERE status = 'running' AND created_at > ?", Date.now() - BISECT_STALE_MS).toArray().length) throw new HttpError(409, "a bisect is already running; GET /bisects to follow it");
    const command = typeof body?.command === "string" && body.command.trim() ? body.command.trim() : null;
    if (command && command.length > 2000) throw new HttpError(400, "command is at most 2000 characters");
    if (!auto) this.assertCheckQuota(actor);
    const good = body?.good != null ? Number(body.good) : null;
    if (good != null && this.change(good).status !== "merged") throw new HttpError(400, `good must be a landed change; #${good} is ${this.change(good).status}`);
    const row = this.sql.exec("INSERT INTO bisects (started_by, reason, command, auto, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id", actor.id, String(body?.reason ?? "").slice(0, 500) || null, command, auto ? 1 : 0, Date.now()).one();
    const id = row.id as number;
    this.emit("bisect.started", { actor: actor.id, data: { bisect: id, command: command ?? this.checks.command, auto } });
    this.ctx.waitUntil(this.runBisect(id, actor, command, good).catch((e) => {
      this.sql.exec("UPDATE bisects SET status = 'failed', error = ?, done_at = ? WHERE id = ?", String(e?.message ?? e).slice(0, 1000), Date.now(), id);
      this.emit("bisect.failed", { actor: actor.id, data: { bisect: id, error: String(e?.message ?? e).slice(0, 300) } });
    }));
    return this.bisectView(id);
  }

  private async runBisect(id: number, actor: Agent, command: string | null, goodChange: number | null) {
    const history = this.landedHistory();
    const w = await this.openMain("read", undefined, HISTORY);
    const main = (await w.head())!;
    // The point before the first landed change, so a project broken by its first change still finds it.
    const first = history[0] ? this.change(history[0].change) : null;
    const root = first ? await this.mergedBefore(w, first) : null;
    const points = [...(root ? [{ change: 0, title: "before any change landed", commit: root, version: 0, agent: "" }] : []), ...history];
    if (!points.length || points[points.length - 1].commit !== main) points.push({ change: 0, title: "main", commit: main, version: this.mainVersion, agent: "" });
    // An agent's own command only gets the secrets agents' runs get.
    const onDemand = !!command && actor.role !== "human" && actor.id !== "admin";
    const steps: { change: number; title: string; version: number; ok: boolean; ms: number; output?: string }[] = [];
    const results = new Map<number, boolean>();
    const test = async (i: number) => {
      if (results.has(i)) return results.get(i)!;
      if (steps.length >= MAX_BISECT_RUNS) throw new Error(`gave up after ${MAX_BISECT_RUNS} runs`);
      const p = points[i];
      const r = await this.checkCommit(w, p.commit, onDemand, command ?? undefined);
      this.chargeChecks([actor.id], r.ms);
      steps.push({ change: p.change, title: p.title, version: p.version, ok: r.ok, ms: r.ms, ...(r.ok ? {} : { output: r.output.slice(-800) }) });
      this.sql.exec("UPDATE bisects SET steps = ? WHERE id = ?", JSON.stringify(steps), id);
      results.set(i, r.ok);
      return r.ok;
    };
    const finish = async (verdict: string, culprit: number | null) => {
      this.sql.exec("UPDATE bisects SET status = 'done', verdict = ?, culprit = ?, done_at = ? WHERE id = ?", verdict, culprit, Date.now(), id);
      // An automatic bisect also opens the revert, for a person to approve. A failed revert (say, later changes touched the same lines) leaves the finding.
      let revert: number | null = null;
      const auto = !!this.sql.exec("SELECT auto FROM bisects WHERE id = ?", id).one().auto;
      if (auto && culprit && !this.revertOf(culprit)) {
        try { revert = ((await this.revertChange(actor, culprit, { reason: `Auto-bisect #${id}: ${verdict}.` }, true)) as any).id; }
        catch (e: any) { this.sql.exec("UPDATE bisects SET error = ? WHERE id = ?", `couldn't open the revert: ${String(e?.message ?? e).slice(0, 500)}`, id); }
      }
      const ch = culprit ? this.change(culprit) : null;
      this.emit("bisect.done", {
        actor: actor.id, change: culprit ?? undefined, task: ch?.task_id, to: ch?.agent_id,
        data: { bisect: id, verdict, culprit, title: ch?.title, author: ch ? this.agentName(ch.agent_id) : undefined, runs: steps.length, revert,
          advice: ch ? `Change #${culprit} is where \`${command ?? this.checks!.command}\` started failing. ${revert ? `Mergery opened revert #${revert}; a person approves it, or fix it with a new task first.` : `Fix it with a new task, or revert_change #${culprit}.`}` : undefined },
      });
    };
    let bad = points.length - 1;
    if (await test(bad)) return finish("main passes: nothing to bisect", null);
    let good = -1;
    if (goodChange != null) {
      good = points.findIndex((p) => p.change === goodChange);
      if (!(await test(good))) return finish(`fails at #${goodChange} too, which was given as good`, null);
    } else {
      for (let step = 1; ; step *= 2) {
        const i = Math.max(bad - step, 0);
        if (await test(i)) { good = i; break; }
        bad = i;
        if (i === 0) return finish("fails at every point back to the first, so no single change broke it", null);
      }
    }
    while (bad - good > 1) {
      const mid = Math.floor((good + bad) / 2);
      if (await test(mid)) good = mid; else bad = mid;
    }
    const culprit = points[bad];
    if (!culprit.change) return finish("main fails, but no landed change is to blame", null);
    return finish(`#${culprit.change} broke it`, culprit.change);
  }

  private bisectView(id: number) {
    const b = this.sql.exec("SELECT * FROM bisects WHERE id = ?", id).toArray()[0] as any;
    if (!b) throw new HttpError(404, `no bisect ${id}`);
    const stale = b.status === "running" && Date.now() - b.created_at > BISECT_STALE_MS;
    const culprit = b.culprit ? this.change(b.culprit) : null;
    return {
      id, status: stale ? "failed" : b.status, command: b.command ?? this.checks?.command ?? null, auto: !!b.auto, reason: b.reason,
      startedBy: this.agentName(b.started_by) ?? b.started_by, createdAt: b.created_at, doneAt: b.done_at,
      steps: JSON.parse(b.steps ?? "[]"), verdict: b.verdict ?? (stale ? "stopped before it finished" : null), error: b.error,
      culprit: culprit ? { id: culprit.id, title: culprit.title, author: this.agentName(culprit.agent_id), revertedBy: this.revertOf(culprit.id) } : null,
    };
  }

  private lastBisect() {
    const r = this.sql.exec("SELECT id FROM bisects ORDER BY id DESC LIMIT 1").toArray()[0];
    return r ? this.bisectView(r.id as number) : null;
  }

  private revertOf(id: number): number | null {
    return (this.sql.exec("SELECT c.id FROM tasks t JOIN changes c ON c.task_id = t.id WHERE t.reverts = ? AND c.status NOT IN ('abandoned','closed') ORDER BY c.id DESC LIMIT 1", id).toArray()[0]?.id as number | undefined) ?? null;
  }

  /**
   * Main looks broken when the checks keep failing for changes by different
   * agents with nothing passing in between. Then Mergery checks main itself and,
   * if it fails, bisects to find the change that broke it.
   */
  private maybeAutoBisect() {
    if (this.meta("auto_bisect") === "off" || !this.checks) return;
    const since = this.sql.exec("SELECT MAX(seq) AS s FROM events WHERE type IN ('checks.passed','bisect.started')").one().s as number | null;
    const failed = this.sql.exec("SELECT DISTINCT e.change_id, c.agent_id FROM events e JOIN changes c ON c.id = e.change_id WHERE e.type = 'checks.failed' AND e.seq > ?", since ?? 0).toArray();
    if (failed.length < AUTO_BISECT_AFTER || new Set(failed.map((f) => f.agent_id)).size < 2) return;
    const loom = { id: "admin", name: "Mergery", role: "human", owner: true } as unknown as Agent;
    this.startBisect(loom, { reason: `${failed.length} changes by different agents failed the checks in a row` }, true).catch((e) => console.error("auto bisect", e));
  }

  /** While a merge pass runs: when its checks must be done by, so the alarm isn't stopped mid-merge. */
  private mergeDeadline: number | null = null;

  /**
   * Put `commit` where the check container can fetch it: a short-lived branch
   * of main's repository. Null when that would cost more than sending the
   * files: no container, or a commit that isn't on top of main (a bisect step),
   * whose push would carry its whole tree.
   */
  private async checkSource(w: Workspace, commit: string): Promise<{ source: CheckSource; done: () => Promise<void> } | null> {
    if (!this.env.CHECKS && !this.env.ARTIFACTS_SHIM_URL) return null;
    const main = await w.head();
    if (!main || !(await w.isAncestor(main, commit).catch(() => false))) return null;
    const remote = await this.mainRemote("write");
    const branch = `mergery-checks/${commit.slice(0, 12)}-${randomId(3)}`;
    await w.pushBranch(remote, commit, branch, main);
    const source = { url: remote.url, token: await this.token(this.mainRepo, "read"), branch };
    return { source, done: () => w.deleteBranch(remote, branch).catch((e) => console.error("checks branch", branch, e)) };
  }

  private async checkCommit(w: Workspace, commit: string, onDemand = false, commandOverride?: string, reusePass = false): Promise<CheckResult> {
    await w.ensure(commit);
    const flat = await w.flatten(commit);
    // Only the file list and package.json here: the container fetches the code itself, so a
    // merge doesn't hold every file of the tree (and a tar of it) in this object's memory.
    const pkgEntry = flat.get("package.json");
    const pkgText = pkgEntry ? await w.readText(pkgEntry.oid) : null;
    const allFiles = async () => {
      const files = new Map<string, { bytes: Uint8Array; mode: string }>();
      for (const [path, { oid, mode }] of flat) files.set(path, { bytes: await w.readBytes(oid), mode });
      return files;
    };
    let { timeoutSec } = this.checks!;
    if (this.mergeDeadline && !onDemand) {
      // Leave a minute for starting the machine and copying the code in.
      const left = Math.floor((this.mergeDeadline - Date.now()) / 1000) - 60;
      if (left < 60) throw new Error("the merge pass ran out of time before the checks could start; trying again");
      timeoutSec = Math.min(timeoutSec, left);
    }
    const { command, added } = withInstall(commandOverride ?? this.checks!.command, flat, pkgText);
    const secrets = await this.secretsFor(onDemand);
    // The same files, command, machine and secrets already passed: say so instead of running them again (a cut-off
    // merge retried, a batch that passed then lands one by one, run_checks on what the queue then merges). Only the
    // project's own check command, and only passes: a failure always runs again. Not for evals, which read their own
    // output, or bisects, which are looking for what changed since things passed.
    const key = reusePass && !commandOverride ? await sha256(JSON.stringify([await w.treeOf(commit), command, this.checkSize, Object.entries(secrets).sort()])) : null;
    if (key) {
      const hit = this.sql.exec("SELECT * FROM check_passes WHERE key = ? AND at > ?", key, Date.now() - CHECK_PASS_TTL_MS).toArray()[0];
      if (hit) {
        return { ok: true, exitCode: 0, ms: 0, runner: "reused", command,
          output: `[Mergery] These exact files already passed \`${command}\` at ${String(hit.commit_oid).slice(0, 7)} ${Math.max(1, Math.round((Date.now() - (hit.at as number)) / 60_000))} min ago (${Math.round((hit.ms as number) / 1000)}s then), on the same machine with the same secrets: not run again.` };
      }
    }
    const day = new Date().toISOString().slice(0, 10);
    const budget = this.limits.checkMinutes * 60_000;
    const used = Number(this.meta(`checks_ms:${day}`) ?? 0);
    if (budget > 0 && used >= budget) throw new CheckBudgetError(budget / 60_000, Date.parse(`${day}T00:00:00Z`) + 86_400_000);
    const pool = await this.meter("checks", { gate: true });
    if (pool && !pool.ok) throw new CheckBudgetError(pool.cap, pool.resets, this.poolEmpty("checks", pool, "the merge queue waits"));
    const src = await this.checkSource(w, commit).catch((e) => { console.error("checks source", e); return null; });
    let r: CheckResult;
    try {
      r = await runCheck(this.env, this.project, src?.source ?? (await allFiles()), command, timeoutSec, secrets, undefined, this.checkSize);
    } finally {
      if (src) this.ctx.waitUntil(src.done());
    }
    const fetched = !!src && !r.fetchFailed;
    if (r.fetchFailed) {
      // The runner couldn't fetch the code: send it the files, as before, so the checks still run.
      console.error("checks fetch failed, sending the files", r.output.slice(-500));
      r = await runCheck(this.env, this.project, await allFiles(), command, timeoutSec, secrets, undefined, this.checkSize);
    }
    this.setMeta(`checks_ms:${day}`, String(used + r.ms));
    await this.meter("checks", { add: this.checkMinutesOf(r.ms) });
    if (key && r.ok) {
      this.sql.exec("INSERT OR REPLACE INTO check_passes (key, tree, commit_oid, command, ms, at) VALUES (?, ?, ?, ?, ?, ?)", key, await w.treeOf(commit), commit, command, r.ms, Date.now());
      this.sql.exec("DELETE FROM check_passes WHERE at <= ?", Date.now() - CHECK_PASS_TTL_MS);
    }
    // Say what ran where, so a failure reads as the code's or the setup's.
    r.output = `[Mergery] ${flat.size} files at ${commit.slice(0, 7)}, a fresh copy with nothing installed${fetched ? " (fetched by the runner)" : ""}; ran \`${command}\`${added ? ` (Mergery added \`${added}\`: the check command installs nothing)` : ""}\n${r.output}`;
    return r;
  }

  /**
   * Run the checks on the whole batch as it would land. If they pass, it all
   * lands. If not, go one change at a time on top of what already passed, so
   * a change that breaks main only together with another is caught, and the
   * rest still land.
   */
  private async checkBatch(w: Workspace, main: string, landed: { ch: any; before: string; commit: string }[]) {
    const ids = landed.map((l) => l.ch.id as number);
    this.emit("checks.started", { data: { changes: ids, command: this.checks!.command } });
    const whole = await this.checkCommit(w, landed[landed.length - 1].commit, false, undefined, true);
    this.chargeChecks(landed.map((l) => l.ch.agent_id as string), whole.ms);
    if (whole.ok) {
      for (const l of landed) this.recordChecks(l.ch, whole, l.commit);
      return { landed, tip: landed[landed.length - 1].commit };
    }
    if (isOomKill(whole)) {
      throw new Error("the check runner was killed for memory (exit 137) before any test output; retrying");
    }
    if (landed.length === 1) {
      this.checksFailed(landed[0].ch, whole);
      return { landed: [], tip: main };
    }
    const kept: typeof landed = [];
    let tip = main;
    for (const { ch } of landed) {
      let commit: string;
      if (await w.isAncestor(ch.head, tip)) commit = tip;
      else if (await w.isAncestor(tip, ch.head)) commit = ch.head;
      else {
        const result = await w.merge(tip, ch.head);
        if (!result.tree) { this.recordConflict(ch, result.conflicts); continue; }
        commit = await w.commit(result.tree, [tip, ch.head], this.mergeMessage(ch), MERGE_IDENTITY);
      }
      const r = await this.checkCommit(w, commit, false, undefined, true);
      this.chargeChecks([ch.agent_id as string], r.ms);
      if (isOomKill(r)) {
        throw new Error("the check runner was killed for memory (exit 137) before any test output; retrying");
      }
      if (!r.ok) { this.checksFailed(ch, r, kept.map((k) => k.ch.id as number)); continue; }
      this.recordChecks(ch, r, commit);
      kept.push({ ch, before: tip, commit });
      tip = commit;
    }
    return { landed: kept, tip };
  }

  private recordChecks(ch: any, r: CheckResult, commit: string) {
    this.sql.exec("UPDATE changes SET checks = ? WHERE id = ?", JSON.stringify({ ...r, commit, at: Date.now() }), ch.id);
    this.emit("checks.passed", { change: ch.id, task: ch.task_id, data: { command: r.command, ms: r.ms, ...(r.runner === "reused" ? { reused: true } : {}) } });
    this.setMeta("checks_misconfigured", null);
  }

  /** The tests failed with this change on main: back to its author, like a conflict. */
  private checksFailed(ch: any, r: CheckResult, alongside: number[] = []) {
    this.sql.exec("UPDATE changes SET status = 'checks_failed', checks = ?, updated_at = ? WHERE id = ?", JSON.stringify({ ...r, at: Date.now(), alongside }), Date.now(), ch.id);
    const touched = ((ch.files ?? []) as FileChange[]).map((f) => f.path);
    const why = checkHint(r.output, r.exitCode, touched);
    this.emit("checks.failed", {
      change: ch.id, task: ch.task_id, to: ch.agent_id,
      data: {
        command: r.command, exitCode: r.exitCode, output: r.output.slice(-1500), hint: why?.hint, blame: why?.blame,
        alongside: alongside.length ? alongside.map((id) => `#${id} ${this.change(id).title}`) : undefined,
        advice: why?.blame === "project"
          ? `The checks couldn't run, and it isn't your change: ${why.hint} Tell the humans (ask_human) if nobody has; once the command is fixed, update_change to queue it again.`
          : `The project's checks fail with your change on main${alongside.length ? ` (after ${alongside.map((id) => `#${id}`).join(", ")}, which land first)` : ""}.${why ? ` ${why.hint}` : ""} sync_workspace, fix it, run_checks to see it pass, then update_change.`,
      },
    });
    // A check command that can't run is the owner's to fix: say so where people look, once per command.
    if (why?.blame === "project" && JSON.parse(this.meta("checks_misconfigured") ?? "{}").command !== this.checks?.command) {
      this.setMeta("checks_misconfigured", JSON.stringify({ command: this.checks?.command, hint: why.hint, since: Date.now(), change: ch.id }));
      this.emit("checks.misconfigured", { change: ch.id, data: { command: this.checks?.command, hint: why.hint } });
    }
    if (!alongside.length) this.maybeAutoBisect();
  }

  /** Run the checks on what would land from a task's workspace: main with the workspace merged in. */
  private async checkWorkspace(actor: Agent, taskId: number) {
    const task = this.task(taskId);
    if (task.assignee !== actor.id && actor.id !== "admin") throw new HttpError(403, `task ${taskId} is assigned to ${task.assignee ? this.agentName(task.assignee as string) : "nobody"}, not to you (${actor.name})`);
    if (!this.checks) throw new HttpError(409, "this project has no check command; an owner sets one in Settings");
    if (!task.workspace) throw new HttpError(409, `task ${taskId} has no workspace yet; claim it first`);
    const w = await this.openMain("read", undefined, MERGE_HISTORY);
    const main = (await w.head())!;
    const head = await w.fetchFrom("ws", this.remote(task.workspace as string, await this.token(task.workspace as string, "read")), "main", WS_DEPTH);
    const merged = await w.isAncestor(main, head) ? null : await w.merge(main, head);
    let commit = head, note = "Ran on your workspace, which already includes main.";
    if (merged?.tree) {
      commit = await w.commit(merged.tree, [main, head], "checks", MERGE_IDENTITY);
      note = "Ran on main with your workspace merged in: what would land.";
    } else if (merged) note = "Your workspace conflicts with main, so this ran on your workspace alone; sync_workspace before you submit.";
    this.assertCheckQuota(actor);
    const r = await this.checkCommit(w, commit, true, undefined, true).catch((e) => { throw e instanceof CheckBudgetError ? new HttpError(429, e.message) : e; });
    this.chargeChecks([actor.id], r.ms);
    this.emit("checks.ran", { actor: actor.id, task: taskId, data: { ok: r.ok, command: r.command, ms: r.ms } });
    return { ...r, note };
  }

  /** The record of a landed change, as a git note: what, why, who reviewed it, and what was decided. */
  private async gitNote(id: number): Promise<string> {
    const ch = this.change(id);
    const task = this.task(ch.task_id);
    const ctx = await this.context.get(`${this.project}/changes/${id}/context.json`);
    const saved = ctx ? ((await ctx.json()) as any) : null;
    const clip = (v: unknown, n = 600) => {
      const t = typeof v === "string" ? v : JSON.stringify(v);
      return t.length > n ? `${t.slice(0, n)}…` : t;
    };
    const lines = [`Mergery change #${id}: ${ch.title}`, `Task #${task.id}: ${task.title}`, `Author: ${this.agentName(ch.agent_id)}`];
    if (ch.summary) lines.push("", ch.summary);
    const context = saved?.context && typeof saved.context === "object" ? saved.context : {};
    for (const [k, v] of Object.entries(context).slice(0, 8)) lines.push(`${k}: ${clip(v)}`);
    const reviews = this.sql.exec("SELECT reviewer, verdict, body FROM reviews WHERE change_id = ? AND verdict != 'comment' ORDER BY id", id).toArray();
    if (reviews.length) {
      lines.push("", "Reviews:");
      for (const r of reviews) lines.push(`- ${this.agentName(r.reviewer as string)} ${r.verdict === "approve" ? "approved" : "requested changes"}${r.body ? `: ${clip((r.body as string).split("\n")[0], 200)}` : ""}`);
    }
    const decisions = this.decisionRows("change_id = ? OR task_id = ?", id, ch.task_id);
    if (decisions.length) {
      lines.push("", "Decisions:");
      for (const d of decisions.slice(0, 6)) lines.push(`- ${d.byName ?? d.by}: ${clip(d.decision, 300)}`);
    }
    if (task.attempt) lines.push("", `Won contest #${task.parent} over the other attempts.`);
    // The session logs behind it, pinned by fingerprint: the evidence for why it was made.
    const traces = this.sql.exec(`SELECT id, agent_id, session_id, version, sha256 FROM traces WHERE ${LIVE_TRACE} AND sha256 IS NOT NULL AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?)) ORDER BY id`, id, id).toArray();
    if (traces.length) {
      lines.push("", "Session traces:");
      for (const t of traces.slice(0, 10)) lines.push(`Loom-Trace: #${t.id} v${t.version ?? 1} ${this.agentName(t.agent_id as string)}${t.session_id ? ` session ${t.session_id}` : ""} sha256:${t.sha256}`);
    }
    return lines.join("\n").slice(0, 6000);
  }

  private async writeGitNotes(landed: { id: number; oid: string }[]) {
    if (!landed.length) return;
    const notes = await Promise.all(landed.map(async (l) => ({ oid: l.oid, text: await this.gitNote(l.id) })));
    const remote = await this.mainRemote("write");
    const w = await this.openMain("write", remote);
    await w.addNotes(remote, notes, MERGE_IDENTITY);
  }

  /**
   * Delete the Artifacts repos of workspaces whose change landed (or was
   * closed) a while ago. Main keeps every commit, so nothing is lost; until
   * then the agent can still read its workspace.
   */
  private async sweepWorkspaces() {
    // Not while a change from it is still open (a follow-up submitted after its first change landed).
    const due = this.sql.exec(`SELECT name, subscription FROM workspaces w WHERE status IN ('merged','closed') AND done_at < ?
      AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.workspace = w.name AND c.status NOT IN ('merged','closed','abandoned')) LIMIT 10`, Date.now() - WORKSPACE_GRACE_MS).toArray();
    for (const r of due) {
      const name = r.name as string;
      try {
        if (r.subscription) await unsubscribe(this.env, r.subscription as string);
        await this.store.delete(name);
      } catch (e) {
        // Try again after another grace period, not on the next alarm: the alarm re-arms for the
        // oldest done_at, so leaving it in the past re-ran this failing delete every 100 ms
        // (mergery's object did ~7 alarms a second for three days, Dec 2026).
        console.error("deleting workspace", name, e instanceof Error ? e.message : e);
        this.sql.exec("UPDATE workspaces SET done_at = ? WHERE name = ?", Date.now(), name);
        continue;
      }
      this.sql.exec("UPDATE workspaces SET status = 'deleted' WHERE name = ?", name);
      this.readCache.drop(name);
      this.tokens.delete(`${name}:read`);
      this.tokens.delete(`${name}:write`);
    }
  }

  /**
   * Delete a task that hasn't landed, with the work done for it: its open
   * changes and their reviews, its threads, intents and attachments. Its
   * workspace is closed and swept like any finished one. A task whose change
   * landed is part of main's history and stays. A contest goes with all of its
   * attempts; one attempt alone can't be deleted. Whoever held the task hears
   * about it; tasks that waited on it stop waiting. Notes, decisions and traces
   * outlive it, unlinked.
   */
  private async deleteTask(actor: Agent, taskId: number) {
    const task = this.task(taskId);
    if (task.attempt) throw new HttpError(409, `task ${taskId} is one attempt in contest #${task.parent}; delete the contest instead`);
    const tasks = [task, ...(task.attempts ? this.contestAttempts(taskId) : [])];
    const ids = tasks.map((t) => t.id as number);
    const inIds = (col: string) => `${col} IN (${ids.map(() => "?").join(",")})`;
    const changes = this.sql.exec(`SELECT id, status FROM changes WHERE ${inIds("task_id")}`, ...ids).toArray();
    if (tasks.some((t) => t.status === "merged") || changes.some((c) => c.status === "merged"))
      throw new HttpError(409, `task ${taskId} already landed; its change is part of main's history, so it stays`);
    if (changes.some((c) => c.status === "merging")) throw new HttpError(409, `task ${taskId}'s change is merging right now; try again once it lands or fails`);
    const changeIds = changes.map((c) => c.id as number);
    const inChanges = (col: string) => changeIds.length ? `${col} IN (${changeIds.map(() => "?").join(",")})` : "0";

    // Stored context and attachments first: if storage fails, nothing is gone yet.
    const files = this.sql.exec(`SELECT id FROM attachments WHERE ${inIds("task_id")} OR ${inChanges("change_id")}`, ...ids, ...changeIds).toArray().map((r) => r.id as number);
    const keys = files.map((id) => `${this.project}/attachments/${id}`);
    for (const id of changeIds) {
      for (let cursor: string | undefined, more = true; more; ) {
        const page = await this.context.list({ prefix: `${this.project}/changes/${id}/`, cursor });
        keys.push(...page.objects.map((o) => o.key));
        more = page.truncated;
        cursor = page.truncated ? page.cursor : undefined;
      }
    }
    for (let i = 0; i < keys.length; i += 1000) await this.context.delete(keys.slice(i, i + 1000));

    const now = Date.now();
    const threads = this.sql.exec(`SELECT id FROM threads WHERE ${inIds("task_id")} OR ${inChanges("change_id")}`, ...ids, ...changeIds).toArray().map((r) => r.id as number);
    if (threads.length) {
      const q = threads.map(() => "?").join(",");
      this.sql.exec(`DELETE FROM posts WHERE thread_id IN (${q})`, ...threads);
      this.sql.exec(`DELETE FROM threads WHERE id IN (${q})`, ...threads);
      this.sql.exec(`UPDATE decisions SET thread_id = NULL WHERE thread_id IN (${q})`, ...threads);
    }
    if (changeIds.length) {
      this.sql.exec(`DELETE FROM reviews WHERE ${inChanges("change_id")}`, ...changeIds);
      this.sql.exec(`DELETE FROM review_requests WHERE ${inChanges("change_id")}`, ...changeIds);
      this.sql.exec(`DELETE FROM changes WHERE ${inChanges("id")}`, ...changeIds);
    }
    this.sql.exec(`DELETE FROM attachments WHERE ${inIds("task_id")} OR ${inChanges("change_id")}`, ...ids, ...changeIds);
    this.sql.exec(`DELETE FROM intents WHERE ${inIds("task_id")}`, ...ids);
    this.sql.exec("DELETE FROM contest_votes WHERE contest = ?", taskId);
    for (const table of ["decisions", "notes", "traces"]) {
      this.sql.exec(`UPDATE ${table} SET task_id = NULL WHERE ${inIds("task_id")}`, ...ids);
      if (changeIds.length) this.sql.exec(`UPDATE ${table} SET change_id = NULL WHERE ${inChanges("change_id")}`, ...changeIds);
    }
    // Close the workspaces; the sweep deletes their repos on its next pass.
    this.sql.exec(`UPDATE workspaces SET status = 'closed', done_at = 0 WHERE ${inIds("task_id")} AND status = 'active'`, ...ids);
    this.sql.exec(`DELETE FROM tasks WHERE ${inIds("id")}`, ...ids);
    // No other task may point at it any more: tasks that waited on it stop
    // waiting, and it leaves their related lists, waits_for and parent.
    const unlinked = this.pruneTaskRefs();

    const holders = [...new Set(tasks.map((t) => t.assignee as string | null).filter((a): a is string => !!a && a !== actor.id))];
    for (const to of holders) this.emit("task.deleted", { actor: actor.id, task: taskId, to, data: { title: task.title, changes: changeIds } });
    if (!holders.length) this.emit("task.deleted", { actor: actor.id, task: taskId, data: { title: task.title, changes: changeIds } });
    void this.armAlarm(now + 1000);
    return { deleted: taskId, tasks: ids, changes: changeIds, threads: threads.length, attachments: files.length, unlinked };
  }

  /**
   * Delete the project for good: its repositories (main and every workspace),
   * change context and attachments, its place in the list, and everything the
   * coordinator holds. The name has to be typed back to confirm. If a
   * repository won't go, nothing else is removed, so the owner can try again.
   */
  private async deleteProject(confirm: string) {
    const name = this.project;
    if (confirm !== name) throw new HttpError(400, `to delete it, confirm with the project's name, ${name}`);
    for (const r of this.sql.exec("SELECT subscription FROM workspaces WHERE subscription IS NOT NULL AND status != 'deleted'").toArray()) {
      await unsubscribe(this.env, r.subscription as string).catch((e) => console.error("unsubscribing", e));
    }
    const gone = new Set(this.sql.exec("SELECT name FROM workspaces WHERE status = 'deleted'").toArray().map((r) => r.name as string));
    const repos = this.sql.exec("SELECT substr(key, 8) AS repo FROM meta WHERE key LIKE 'remote:%'").toArray().map((r) => r.repo as string).filter((r) => !gone.has(r));
    const failed: string[] = [];
    for (const repo of repos) {
      try {
        await this.store.delete(repo);
      } catch (e: any) {
        if (e?.code !== "NOT_FOUND") { console.error("deleting repo", repo, e); failed.push(repo); }
      }
    }
    if (failed.length) throw new HttpError(502, `couldn't delete ${failed.join(", ")}; nothing else was removed, so try again`);
    let objects = 0;
    for (let cursor: string | undefined, more = true; more; ) {
      const page = await this.context.list({ prefix: `${name}/`, cursor });
      if (page.objects.length) await this.context.delete(page.objects.map((o) => o.key));
      objects += page.objects.length;
      more = page.truncated;
      cursor = page.truncated ? page.cursor : undefined;
    }
    await this.env.PROJECT.get(this.env.PROJECT.idFromName("__registry")).fetch(`https://do/registry?name=${encodeURIComponent(name)}`, { method: "DELETE" });
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "project deleted");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // Start over empty, so the name can be used again.
    this.repos = undefined;
    this.tokens.clear();
    this.keyCache.clear();
    this.migrate();
    return { deleted: name, repos: repos.length, objects };
  }

  private async retryMerge(ids: number[], e: any) {
    if (e instanceof CheckBudgetError) {
      // Out of check minutes for today: hold the queue until tomorrow (UTC), and say so once.
      for (const id of ids) this.sql.exec("UPDATE changes SET status = 'queued', updated_at = ? WHERE id = ?", e.until, id);
      if (this.meta("checks_budget_hit") !== String(e.until)) {
        this.setMeta("checks_budget_hit", String(e.until));
        this.emit("checks.budget", { data: { minutes: e.minutes, until: e.until, waiting: ids, advice: e.message } });
      }
      return;
    }
    console.error("merge failed", e);
    const error = String(e?.message ?? e);
    for (const id of ids) {
      const ch = this.change(id);
      // The workspace is gone: no retry can bring it back.
      const ws = this.sql.exec("SELECT status FROM workspaces WHERE name = ?", ch.workspace).toArray()[0];
      if (ws?.status === "deleted" || (/repository not found/i.test(error) && error.includes(ch.workspace))) {
        this.withdraw(id, null, `its workspace ${ch.workspace} no longer exists, so it can't land (${error})`);
        continue;
      }
      this.countMergeFailure(ch, error);
    }
  }

  /**
   * A merge attempt failed for the queue's own reasons: put the change back
   * in the queue, approval and all, a little later each time (5 s, 10 s, 20 s,
   * … up to 5 minutes). From MERGE_ATTEMPTS on it is tried every
   * MERGE_SLOW_RETRY_MS, and merge.stalled tells people and the author once,
   * since retrying alone isn't fixing it. Returns the attempt's number.
   */
  private countMergeFailure(ch: any, error: string, reconciled = false): number {
    const attempts = Number(this.meta(`merge_attempts:${ch.id}`) ?? 0) + 1;
    this.setMeta(`merge_attempts:${ch.id}`, String(attempts));
    const wait = mergeRetryDelay(attempts);
    this.sql.exec("UPDATE changes SET status = 'queued', updated_at = ? WHERE id = ?", Date.now() + wait, ch.id);
    this.emit("merge.retry", { change: ch.id, task: ch.task_id, data: { error, ...(reconciled ? { reconciled } : {}), attempt: attempts, of: MERGE_ATTEMPTS, retryIn: wait } });
    if (attempts === MERGE_ATTEMPTS) {
      this.emit("merge.stalled", { change: ch.id, task: ch.task_id, to: ch.agent_id, data: { error, attempts, retryEveryMinutes: MERGE_SLOW_RETRY_MS / 60_000,
        advice: `Merging failed ${attempts} times for reasons outside the change (${error}). It keeps its approval and stays queued, tried again every ${MERGE_SLOW_RETRY_MS / 60_000} minutes. Nothing to fix in the change; withdraw_change if it's no longer needed.` } });
    }
    return attempts;
  }

  /** Main moved: tell every other active agent whose work touches what landed. */
  private adviseStale(mergedChange: number, paths: string[]) {
    const intents = this.activeIntents();
    const notified = new Set<string>();
    for (const i of intents) {
      const hit = paths.filter((p) => i.paths.some((pat: string) => matches(pat, p)));
      if (!hit.length || notified.has(i.agent_id)) continue;
      notified.add(i.agent_id);
      this.emit("workspace.stale", { to: i.agent_id, task: i.task_id, change: mergedChange, data: { paths: hit, advice: "Main changed files you are working on. Call sync_workspace to merge main into your workspace now, while the gap is small." } });
    }
  }

  /** Attach to each conflict the merged changes (since `sinceVersion`) that touched the same file. */
  private explain(conflicts: FileConflict[], sinceVersion: number) {
    const causes = this.sql.exec("SELECT id, task_id, agent_id, title, summary, files FROM changes WHERE status = 'merged' AND merged_version > ?", sinceVersion).toArray();
    return conflicts.map((c) => ({
      ...c,
      causedBy: causes
        .filter((x) => (JSON.parse(x.files as string) as FileChange[]).some((f) => f.path === c.path))
        .map((x) => ({ change: x.id as number, task: x.task_id, agent: x.agent_id, agentName: this.agentName(x.agent_id as string), title: x.title, summary: x.summary })),
    }));
  }

  private recordConflict(ch: any, conflicts: FileConflict[]) {
    const explained = this.explain(conflicts, ch.base_version ?? 0);
    this.sql.exec("UPDATE changes SET status = 'conflict', conflicts = ?, updated_at = ? WHERE id = ?", JSON.stringify(explained), Date.now(), ch.id);
    this.sql.exec("UPDATE tasks SET status = 'conflict', updated_at = ? WHERE id = ?", Date.now(), ch.task_id);
    this.emit("change.conflict", {
      change: ch.id, task: ch.task_id, to: ch.agent_id,
      data: { conflicts: explained.map((c) => ({ path: c.path, kind: c.kind, hunks: c.hunks.length, causedBy: c.causedBy.map((x) => `#${x.change} ${x.title} (${x.agentName})`) })), advice: "Call sync_workspace to see the conflicting hunks, then call it again with resolutions." },
    });
  }

  /**
   * Merge main into a task's workspace. Without resolutions this reports
   * conflicts (with base/ours/theirs hunks and the change that caused each).
   * With resolutions, it writes the merge commit to the workspace and, if the
   * task has a change in flight, puts it back in line.
   */
  private async sync(actor: Agent, target: { taskId?: number; changeId?: number }, resolutions?: Record<string, string | null>) {
    const open = target.taskId ? this.sql.exec("SELECT id FROM changes WHERE task_id = ? AND status NOT IN ('merged','abandoned')", target.taskId).toArray()[0] : undefined;
    const ch = target.changeId ? this.change(target.changeId) : open ? this.change(open.id as number) : null;
    if (ch?.status === "merging") throw new HttpError(409, "this change is being merged right now; wait for the result");
    const taskId = ch?.task_id ?? target.taskId!;
    const task = this.task(taskId);
    if (task.assignee !== actor.id && actor.id !== "admin") throw new HttpError(403, "not your task");
    if (!task.workspace) throw new HttpError(400, "task has no workspace yet; claim it first");
    const wsRow = this.sql.exec("SELECT * FROM workspaces WHERE name = ?", task.workspace).one() as any;
    const wsRemote = this.remote(task.workspace, await this.token(task.workspace, "write"));
    const w = await Workspace.open(wsRemote, "main", this.seed(), MERGE_HISTORY);
    const ours = (await w.head())!;
    const main = await w.fetchFrom("main", await this.mainRemote("read"), "main", MERGE_HISTORY);
    if (await w.isAncestor(main, ours)) return { status: "up-to-date", head: ours };
    const result = await w.merge(ours, main, resolutions ?? {});
    if (!result.tree) {
      const conflicts = this.explain(result.conflicts, wsRow.base_version ?? 0);
      if (!resolutions) {
        this.emit("workspace.conflict", {
          actor: actor.id, task: taskId, change: ch?.id ?? null, to: task.assignee,
          data: { conflicts: conflicts.map((c) => ({ path: c.path, kind: c.kind, hunks: c.hunks.length, causedBy: c.causedBy.map((x) => `#${x.change} ${x.title} (${x.agentName})`) })) },
        });
      }
      return {
        status: "conflict",
        conflicts,
        instructions: "For each path, write the full merged file content and call again with resolutions: { path: content }. Use null to delete a file.",
      };
    }
    const author = actor.id === "admin" ? { name: "admin", email: "admin@mergery.dev" } : { name: actor.name, email: `${actor.id}@agents.mergery.dev` };
    const commit = await w.commit(result.tree, [ours, main], `Merge main into workspace${resolutions ? " (conflicts resolved)" : ""}`, author);
    this.setMeta(`pushed:${task.workspace}`, commit);
    await w.push(wsRemote, commit);
    this.sql.exec("UPDATE workspaces SET base_commit = ?, base_version = ? WHERE name = ?", main, this.mainVersion, task.workspace);
    this.emit("workspace.synced", { actor: actor.id, change: ch?.id ?? null, task: taskId, data: { commit, resolved: Object.keys(resolutions ?? {}) } });
    if (ch && !["merged", "merging"].includes(this.change(ch.id).status)) {
      this.sql.exec("UPDATE changes SET base_version = ? WHERE id = ?", this.mainVersion, ch.id);
      this.sql.exec("UPDATE tasks SET status = 'in_review' WHERE id = ?", taskId);
      const owner = actor.id === "admin" ? { id: ch.agent_id, name: this.agentName(ch.agent_id)!, role: "builder" as Role } : actor;
      await this.updateChange(owner, ch.id, { summary: ch.summary });
    }
    return { status: "synced", head: commit, change: ch ? this.change(ch.id) : null };
  }

  // ── agent teams: a group of agents on one goal, with one lead ─────────────

  /** A ?team= filter, or a 400. */
  private teamParam(value: string | null): number | null {
    try { return teamFilter(value); } catch (e) { throw new HttpError(400, (e as Error).message); }
  }

  private teamRow(id: number) {
    const t = this.sql.exec("SELECT * FROM teams WHERE id = ?", id).toArray()[0];
    if (!t) throw new HttpError(404, `no team ${id} on this project`);
    return t as Record<string, any>;
  }

  /** Current members of a team, with when each was last seen and capability tags. */
  private teamMembers(teamId: number) {
    return this.sql.exec(`SELECT m.agent, m.role, m.joined_at, m.tags, a.name, a.last_seen, a.busy_until FROM team_members m LEFT JOIN agents a ON a.id = m.agent
        WHERE m.team = ? AND m.left_at IS NULL ORDER BY CASE m.role WHEN 'lead' THEN 0 WHEN 'member' THEN 1 ELSE 2 END, m.joined_at`, teamId).toArray()
      .map((r) => {
        let tags: string[] = [];
        try { tags = normalizeTags(r.tags ? JSON.parse(r.tags as string) : []); } catch {}
        return {
          agent: r.agent as string,
          name: (r.name as string) ?? (r.agent as string),
          role: r.role as TeamRole,
          joinedAt: r.joined_at as number,
          lastSeen: r.last_seen == null ? null : aliveAt(r.last_seen, r.busy_until),
          tags,
        };
      });
  }

  /** Every agent that is or was on a team: its approvals of the team's changes are a teammate's. */
  private teamMates(teamId: number): Set<string> {
    return new Set(this.sql.exec("SELECT agent FROM team_members WHERE team = ?", teamId).toArray().map((r) => r.agent as string));
  }

  /** Each agent's active team (the oldest, if it is on several), for counting a team's votes once. */
  private voterTeams(): (voter: string) => number | null {
    const map = new Map<string, number>();
    for (const r of this.sql.exec("SELECT m.agent, MIN(m.team) AS team FROM team_members m JOIN teams t ON t.id = m.team WHERE m.left_at IS NULL AND t.status = 'active' GROUP BY m.agent").toArray()) map.set(r.agent as string, r.team as number);
    return (voter) => map.get(voter) ?? null;
  }

  /** The active teams an agent is on. */
  private myTeams(agentId: string): Set<number> {
    return new Set(this.sql.exec("SELECT m.team FROM team_members m JOIN teams t ON t.id = m.team WHERE m.agent = ? AND m.left_at IS NULL AND t.status = 'active'", agentId).toArray().map((r) => r.team as number));
  }

  private onTeam(agentId: string, teamId: number): boolean {
    return !!this.sql.exec("SELECT 1 FROM team_members WHERE team = ? AND agent = ? AND left_at IS NULL", teamId, agentId).toArray().length;
  }

  /** Who leads the team now: the lead while it keeps calling, else the longest-serving member still around. */
  private actingLeadOf(teamId: number): string | null {
    return actingLead(this.teamMembers(teamId), Date.now(), PRESENT_MS);
  }

  /** People steer any team; an agent only the team it leads (or leads for now, while the lead is quiet). */
  private assertLeads(actor: Agent, team: Record<string, any>, what: string) {
    if (actor.role === "human" || actor.id === "admin") return;
    if (team.lead === actor.id || this.actingLeadOf(team.id) === actor.id) return;
    throw new HttpError(403, `only team "${team.name}"'s lead (${this.agentName(team.lead) ?? "nobody yet"}) or a person can ${what}`);
  }

  private assertActive(team: Record<string, any>) {
    if (team.status !== "active") throw new HttpError(409, `team "${team.name}" is ${team.status}`);
  }

  /** An agent (never a person) on this project, by id or name. */
  private teamAgent(idOrName: unknown): string {
    const id = this.memberOrAgent(String(idOrName ?? ""));
    const row = this.sql.exec("SELECT role FROM agents WHERE id = ?", id).one();
    if (row.role === "human") throw new HttpError(400, `${this.agentName(id)} is a person; teams are made of agents (the person a team works for is its lead's person)`);
    return id;
  }

  private addToTeam(teamId: number, agentId: string, role: TeamRole, by: string, tags?: string[]) {
    const tagsJson = tags === undefined ? null : JSON.stringify(normalizeTags(tags));
    this.sql.exec(`INSERT INTO team_members (team, agent, role, added_by, joined_at, left_at, tags) VALUES (?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT (team, agent) DO UPDATE SET role = excluded.role, added_by = excluded.added_by, joined_at = CASE WHEN team_members.left_at IS NULL THEN team_members.joined_at ELSE excluded.joined_at END, left_at = NULL, tags = COALESCE(excluded.tags, team_members.tags)`,
      teamId, agentId, role, by, Date.now(), tagsJson);
  }

  private teamScope(value: unknown): string[] {
    const list = (Array.isArray(value) ? value : String(value ?? "").split(",")).map((p) => String(p).trim()).filter(Boolean);
    if (list.length > 50) throw new HttpError(400, "a team's scope is at most 50 path patterns");
    return list.map(normalizePattern);
  }

  /**
   * Start a team: a name, a goal (an existing task, or a title for a new one),
   * a lead (the agent asking, unless it names another) and optionally the
   * paths it expects to touch and its first members. Open sub-tasks of the
   * goal join the team.
   */
  private createTeam(actor: Agent, body: { name?: unknown; goal?: unknown; goalTitle?: unknown; goalDescription?: unknown; lead?: unknown; scope?: unknown; members?: unknown }) {
    let name: string;
    try { name = parseTeamName(body.name); } catch (e) { throw new HttpError(400, (e as Error).message); }
    const lead = body.lead ? this.teamAgent(body.lead) : actor.role === "human" || actor.id === "admin" ? null : actor.id;
    const scope = this.teamScope(body.scope);
    const members = (Array.isArray(body.members) ? body.members : body.members ? String(body.members).split(",") : []).map((m) => this.teamAgent(String(m).trim())).filter((m) => m !== lead);
    let goal: number;
    if (body.goal != null && body.goal !== "") {
      goal = Number(body.goal);
      const t = this.task(goal);
      if (t.status === "merged" || t.status === "closed") throw new HttpError(409, `task ${goal} is ${t.status}; give the team a goal that's still open`);
      if (t.attempt) throw new HttpError(400, `task ${goal} is one attempt in a contest; give the contest's own task as the goal`);
      const other = this.sql.exec("SELECT id, name FROM teams WHERE goal_task = ? AND status = 'active'", goal).toArray()[0];
      if (other) throw new HttpError(409, `task ${goal} is already the goal of team "${other.name}" (#${other.id}); join_team ${other.id} instead`);
    } else if (body.goalTitle) {
      goal = (this.createTask(actor, { title: String(body.goalTitle), description: body.goalDescription ? String(body.goalDescription) : "" }) as any).id;
    } else {
      throw new HttpError(400, "a team needs a goal: goal (an open task's id) or goalTitle (to file a new task for it)");
    }
    const now = Date.now();
    const id = this.sql.exec("INSERT INTO teams (name, goal_task, lead, scope, status, created_by, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?) RETURNING id",
      name, goal, lead, JSON.stringify(scope), actor.id, now).one().id as number;
    if (lead) this.addToTeam(id, lead, "lead", actor.id);
    for (const m of new Set(members)) this.addToTeam(id, m, "member", actor.id);
    // The goal and its open sub-tasks are the team's work now.
    this.sql.exec(`UPDATE tasks SET team = ?, team_since = ? WHERE (id = ? OR parent = ?) AND team IS NULL AND status NOT IN ('merged','closed') AND COALESCE(attempt, 0) = 0`, id, now, goal, goal);
    this.emit("team.created", { actor: actor.id, task: goal, to: lead && lead !== actor.id ? lead : null, data: { team: id, name, lead, leadName: this.agentName(lead), goal, scope, members } });
    return this.teamView(id);
  }

  private listTeams(status: string | null) {
    const rows = this.sql.exec(`SELECT id FROM teams ${status === "all" ? "" : status === "closed" ? "WHERE status = 'closed'" : "WHERE status = 'active'"} ORDER BY status, id DESC LIMIT 200`).toArray();
    return { teams: rows.map((r) => this.teamSummary(r.id as number)) };
  }

  private teamSummary(id: number) {
    const t = this.teamRow(id);
    const members = this.teamMembers(id);
    const counts = this.sql.exec(`SELECT COUNT(*) AS total, SUM(status IN ('merged','done')) AS landed, SUM(status = 'open' AND assignee IS NULL) AS open FROM tasks WHERE team = ? AND id != COALESCE(?, -1)`, id, t.goal_task).one();
    const goal = t.goal_task ? this.sql.exec("SELECT id, title, status FROM tasks WHERE id = ?", t.goal_task).toArray()[0] ?? null : null;
    const acting = t.status === "active" ? actingLead(members, Date.now(), PRESENT_MS) : null;
    return {
      id, name: t.name as string, status: t.status as string,
      goal: goal ? { id: goal.id as number, title: goal.title as string, status: goal.status as string } : null,
      lead: t.lead as string | null, leadName: this.agentName(t.lead), actingLead: acting && acting !== t.lead ? acting : null, actingLeadName: acting && acting !== t.lead ? this.agentName(acting) : null,
      person: this.humanRef(this.humanOf(t.lead))?.login ?? null,
      members: members.length, present: members.filter((m) => m.lastSeen != null && Date.now() - m.lastSeen <= PRESENT_MS).length,
      tasks: { total: (counts.total as number) ?? 0, landed: (counts.landed as number) ?? 0, open: (counts.open as number) ?? 0 },
      createdAt: t.created_at as number, closedAt: (t.closed_at as number | null) ?? null,
    };
  }

  /** Everything about one team: who's on it, its goal and its tasks. */
  private teamView(id: number) {
    const t = this.teamRow(id);
    const now = Date.now();
    const members = this.teamMembers(id);
    const holding = new Map<string, number[]>();
    const tasks = this.sql.exec(`SELECT t.id, t.title, t.status, t.assignee, t.parent, t.priority, t.difficulty, t.team_since,
        (SELECT c.id FROM changes c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1) AS change_id,
        (SELECT c.status FROM changes c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1) AS change_status
        FROM tasks t WHERE t.team = ? AND COALESCE(t.attempt, 0) = 0 ORDER BY CASE WHEN t.id = ? THEN 0 ELSE 1 END, ${PRIORITY_RANK("t.priority")}, t.id`, id, t.goal_task ?? -1).toArray()
      .map((r) => {
        if (r.assignee && r.status !== "merged" && r.status !== "done") holding.set(r.assignee as string, [...(holding.get(r.assignee as string) ?? []), r.id as number]);
        return {
          id: r.id as number, title: r.title as string, status: r.status as string, goal: r.id === t.goal_task, parent: (r.parent as number | null) ?? null,
          assignee: (r.assignee as string | null) ?? null, assigneeName: this.agentName(r.assignee as string | null), priority: (r.priority as string) ?? "normal", difficulty: (r.difficulty as string | null) ?? null,
          change: r.change_id ? { id: r.change_id as number, status: r.change_status as string } : null,
          reservedMinutes: r.status === "open" && !r.assignee && reservedFor(t as any, r.team_since as number | null, now) ? reserveMinutesLeft(r.team_since as number, now) : 0,
        };
      });
    const ids = members.map((m) => m.agent);
    const questions = ids.length ? this.sql.exec(`SELECT id, title, created_by, created_at, escalates FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open' AND (team = ? OR created_by IN (${ids.map(() => "?").join(",")})) ORDER BY created_at`, id, ...ids).toArray()
      .map((q) => ({ thread: q.id as number, question: q.title as string, by: q.created_by as string, byName: this.agentName(q.created_by as string), since: q.created_at as number, escalates: (q.escalates as number | null) ?? null })) : [];
    // Questions members asked that wait on the lead (routed to it, not yet answered or passed on to people).
    const forLead = this.sql.exec(`SELECT th.id, th.title, th.created_by, th.to_agent, th.created_at FROM threads th WHERE th.kind = 'question' AND th.team = ? AND th.status = 'open' AND th.to_agent != 'humans'
        AND NOT EXISTS (SELECT 1 FROM threads up WHERE up.escalates = th.id AND up.status = 'open') ORDER BY th.created_at`, id).toArray()
      .map((q) => ({ thread: q.id as number, question: q.title as string, by: q.created_by as string, byName: this.agentName(q.created_by as string), to: q.to_agent as string, toName: this.agentName(q.to_agent as string), since: q.created_at as number }));
    // What has been settled for the team: decisions recorded on its tasks or its question threads, newest first.
    const taskIds = tasks.map((x) => x.id);
    const decisions = this.sql.exec(`SELECT d.id, d.kind, d.question, d.decision, d.by, d.task_id, d.thread_id, d.created_at FROM decisions d
        WHERE d.retired_at IS NULL AND (${taskIds.length ? `d.task_id IN (${taskIds.map(() => "?").join(",")}) OR ` : ""}d.thread_id IN (SELECT id FROM threads WHERE team = ?))
        ORDER BY d.created_at DESC LIMIT 20`, ...taskIds, id).toArray()
      .map((d) => ({ id: d.id as number, kind: d.kind as string, question: (d.question as string | null) ?? null, decision: d.decision as string, by: (d.by as string | null) ?? null, byName: this.agentName((d.by as string | null) ?? null), task: (d.task_id as number | null) ?? null, thread: (d.thread_id as number | null) ?? null, at: d.created_at as number }));
    // Changes the team has open, with what each still waits for.
    const changes = this.sql.exec("SELECT id, task_id, agent_id, title, status, updated_at FROM changes WHERE team = ? AND status NOT IN ('merged', 'closed') ORDER BY id", id).toArray().map((c) => {
      const ap = ["review", "changes_requested", "queued", "conflict", "checks_failed"].includes(c.status as string) ? this.approval(c.id as number) : null;
      return {
        id: c.id as number, task: (c.task_id as number | null) ?? null, title: c.title as string, status: c.status as string, agent: c.agent_id as string, agentName: this.agentName(c.agent_id as string), updatedAt: c.updated_at as number,
        approval: ap ? { ok: ap.ok, weight: ap.weight, needed: ap.needed, humanNeeded: ap.humanNeeded, outsideNeeded: ap.outsideNeeded, openThreads: ap.openThreads, approvers: ap.approvers.map((a) => ({ name: a.name, weight: a.weight, teammate: !!(a as { teammate?: boolean }).teammate })) } : null,
      };
    });
    const goal = t.goal_task != null ? this.sql.exec("SELECT description FROM tasks WHERE id = ?", t.goal_task).toArray()[0] : null;
    const health = this.computeTeamHealth(id, now, members);
    return {
      ...this.teamSummary(id),
      scope: JSON.parse((t.scope as string) || "[]") as string[],
      createdBy: t.created_by as string, createdByName: this.agentName(t.created_by), closedByName: this.agentName(t.closed_by ?? null), closeNote: (t.close_note as string | null) ?? null,
      roster: members.map((m) => ({
        agent: m.agent, name: m.name, role: m.role, joinedAt: m.joinedAt, lastSeen: m.lastSeen,
        state: m.lastSeen != null && now - m.lastSeen <= PRESENT_MS ? "here" : m.lastSeen != null && now - m.lastSeen <= RELEASE_MS ? "quiet" : "away",
        holding: holding.get(m.agent) ?? [],
      })),
      plan: (goal?.description as string | null) || null,
      taskList: tasks,
      questions,
      forLead,
      decisions,
      changes,
      health,
    };
  }

  private teamDirectivesStatus(teamId: number, now: number) {
    const rows = this.sql.exec("SELECT seq, ts, data FROM events WHERE type = 'directive' AND ts > ? ORDER BY seq", now - DIRECTIVE_TTL).toArray();
    const out: { seq: number; since: number; pendingAgents: string[]; pendingIds: string[] }[] = [];
    for (const r of rows) {
      const data = JSON.parse((r.data as string) || "{}");
      if (data.team !== teamId) continue;
      const seq = r.seq as number;
      const targets = this.directiveTargets(seq);
      if (!targets.length) continue;
      const acked = new Set(this.sql.exec("SELECT agent FROM directive_acks WHERE seq = ?", seq).toArray().map((a) => a.agent as string));
      const pendingIds = targets.filter((id) => !acked.has(id));
      if (!pendingIds.length) continue;
      out.push({ seq, since: r.ts as number, pendingIds, pendingAgents: pendingIds.map((id) => this.agentName(id) ?? id) });
    }
    return out;
  }

  private computeTeamHealth(teamId: number, now = Date.now(), members = this.teamMembers(teamId)) {
    const tasks = this.sql.exec(`SELECT t.id, t.status, t.assignee,
        (SELECT c.status FROM changes c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1) AS change_status,
        (SELECT COUNT(*) FROM threads th WHERE th.task_id = t.id AND th.kind = 'question' AND th.status = 'open') AS open_questions,
        (SELECT COUNT(*) FROM threads th WHERE th.task_id = t.id AND th.kind = 'dispute' AND th.status = 'open') AS open_disputes
        FROM tasks t WHERE t.team = ? AND COALESCE(t.attempt, 0) = 0`, teamId).toArray()
      .map((r) => ({
        id: r.id as number,
        status: r.status as string,
        assignee: (r.assignee as string | null) ?? null,
        changeStatus: (r.change_status as string | null) ?? null,
        openQuestions: Number(r.open_questions ?? 0),
        openDisputes: Number(r.open_disputes ?? 0),
      }));
    const changes = this.sql.exec(`SELECT DISTINCT c.id, c.status, c.updated_at
        FROM changes c LEFT JOIN tasks t ON t.id = c.task_id
        WHERE (c.team = ? OR t.team = ?) AND c.status IN ('queued', 'merging')`, teamId, teamId).toArray()
      .map((r) => ({ id: r.id as number, status: r.status as string, updatedAt: r.updated_at as number }));
    const directives = this.teamDirectivesStatus(teamId, now);
    return teamHealth({
      members,
      tasks,
      changes,
      directives,
      now,
      quietMs: PRESENT_MS,
      directiveOverdueMs: DIRECTIVE_OVERDUE_MS,
      stuckMergingMs: STUCK_MERGING_MS,
    });
  }

  /**
   * Emit team.member_stalled and team.directive_overdue once per stall or
   * overdue directive occurrence, clearing the marker once resolved.
   */
  private sweepTeamHealth() {
    const now = Date.now();
    const teams = this.sql.exec("SELECT id, name, lead FROM teams WHERE status = 'active'").toArray();
    for (const t of teams) {
      const teamId = t.id as number;
      const name = t.name as string;
      const lead = (t.lead as string | null) ?? null;
      const members = this.teamMembers(teamId);
      const holding = new Map<string, number[]>();
      for (const r of this.sql.exec("SELECT id, assignee FROM tasks WHERE team = ? AND status NOT IN ('merged','closed') AND assignee IS NOT NULL AND COALESCE(attempt, 0) = 0", teamId).toArray()) {
        const a = r.assignee as string;
        holding.set(a, [...(holding.get(a) ?? []), r.id as number]);
      }
      for (const m of members) {
        const key = `team_stalled:${teamId}:${m.agent}`;
        const tasks = holding.get(m.agent) ?? [];
        const quiet = m.lastSeen == null || now - m.lastSeen > PRESENT_MS;
        if (quiet && tasks.length > 0) {
          if (!this.meta(key)) {
            this.setMeta(key, String(now));
            this.emit("team.member_stalled", {
              actor: m.agent,
              to: lead && lead !== m.agent ? lead : null,
              data: {
                team: teamId,
                name,
                agent: m.agent,
                agentName: m.name,
                holding: tasks,
                quietMs: m.lastSeen == null ? null : now - m.lastSeen,
              },
            });
          }
        } else if (this.meta(key)) {
          this.setMeta(key, null);
        }
      }
      const directives = this.teamDirectivesStatus(teamId, now);
      for (const d of directives) {
        const key = `team_directive_overdue:${teamId}:${d.seq}`;
        const ageMs = now - d.since;
        if (ageMs > DIRECTIVE_OVERDUE_MS && d.pendingAgents.length > 0) {
          if (!this.meta(key)) {
            this.setMeta(key, String(now));
            this.emit("team.directive_overdue", {
              actor: null,
              to: lead,
              data: {
                team: teamId,
                name,
                directive: d.seq,
                pendingAgents: d.pendingAgents,
                ageMs,
              },
            });
          }
        } else if (this.meta(key)) {
          this.setMeta(key, null);
        }
      }
      this.checkTeamCircuitBreaker(teamId);
    }
  }

  private readTeamBudget(raw: unknown): TeamBudget {
    if (!raw || typeof raw !== "string") return {};
    try { return parseTeamBudget(JSON.parse(raw)); } catch { return {}; }
  }

  private teamBudgetUsage(teamId: number, now = Date.now()): TeamBudgetUsage {
    const dayStart = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`);
    const dayAgo = now - 86_400_000;
    let checkMs = 0;
    const checkEvents = this.sql.exec(`SELECT e.data FROM events e
        WHERE e.type IN ('checks.passed', 'checks.failed', 'checks.ran') AND e.ts >= ?
          AND (e.task_id IN (SELECT id FROM tasks WHERE team = ?)
            OR e.change_id IN (SELECT id FROM changes WHERE team = ? OR task_id IN (SELECT id FROM tasks WHERE team = ?)))`,
      dayStart, teamId, teamId, teamId).toArray();
    for (const r of checkEvents) {
      try {
        const ms = Number(JSON.parse((r.data as string) || "{}").ms ?? 0);
        if (Number.isFinite(ms) && ms > 0) checkMs += ms;
      } catch {}
    }
    const changesToday = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM changes
        WHERE created_at >= ? AND (team = ? OR task_id IN (SELECT id FROM tasks WHERE team = ?))`,
      dayStart, teamId, teamId).toArray()[0]?.n ?? 0);
    const recentMergeFailures = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM events e
        WHERE e.type IN ('merge.failed', 'checks.failed') AND e.ts >= ?
          AND (e.task_id IN (SELECT id FROM tasks WHERE team = ?)
            OR e.change_id IN (SELECT id FROM changes WHERE team = ? OR task_id IN (SELECT id FROM tasks WHERE team = ?)))`,
      dayAgo, teamId, teamId, teamId).toArray()[0]?.n ?? 0);
    const openQuestions = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM threads
        WHERE kind = 'question' AND status = 'open'
          AND (team = ? OR task_id IN (SELECT id FROM tasks WHERE team = ?))`,
      teamId, teamId).toArray()[0]?.n ?? 0);
    return {
      checkMinutesToday: Math.round((checkMs / 60_000) * 100) / 100,
      changesToday,
      recentMergeFailures,
      openQuestions,
    };
  }

  private getTeamBudget(teamId: number) {
    const team = this.teamRow(teamId);
    const budget = this.readTeamBudget(team.budget);
    const usage = this.teamBudgetUsage(teamId);
    const evaluation = evaluateTeamBudget(budget, usage);
    return {
      team: teamId,
      budget,
      usage,
      evaluation,
      pausedReason: (team.paused_reason as string | null) ?? null,
      pausedAt: (team.paused_at as number | null) ?? null,
    };
  }

  private setTeamBudget(actor: Agent, teamId: number, body: unknown) {
    const team = this.teamRow(teamId);
    this.assertLeads(actor, team, "set the team's budget");
    let budget: TeamBudget;
    try { budget = parseTeamBudget(body); } catch (e) { throw new HttpError(400, (e as Error).message); }
    this.sql.exec("UPDATE teams SET budget = ? WHERE id = ?", JSON.stringify(budget), teamId);
    this.emit("team.budget_set", { actor: actor.id, data: { team: teamId, name: team.name, budget } });
    return this.getTeamBudget(teamId);
  }

  private checkTeamCircuitBreaker(teamId: number) {
    const team = this.teamRow(teamId);
    if (team.status !== "active" || team.paused_at != null) return null;
    const budget = this.readTeamBudget(team.budget);
    const usage = this.teamBudgetUsage(teamId);
    const evaluation = evaluateTeamBudget(budget, usage);
    if (evaluation.tripped) {
      const now = Date.now();
      const reason = evaluation.reasons.join("; ");
      this.sql.exec("UPDATE teams SET paused_reason = ?, paused_at = ? WHERE id = ?", reason, now, teamId);
      const key = `team_budget_tripped:${teamId}`;
      if (!this.meta(key)) {
        this.setMeta(key, String(now));
        this.emit("team.budget_tripped", {
          actor: null,
          to: (team.lead as string | null) ?? null,
          data: { team: teamId, name: team.name, reasons: evaluation.reasons, warnings: evaluation.warnings, usage, budget },
        });
      }
    }
    return evaluation;
  }

  private resumeTeam(actor: Agent, teamId: number) {
    const team = this.teamRow(teamId);
    this.assertLeads(actor, team, "resume the team");
    this.sql.exec("UPDATE teams SET paused_reason = NULL, paused_at = NULL WHERE id = ?", teamId);
    this.setMeta(`team_budget_tripped:${teamId}`, null);
    this.emit("team.resumed", { actor: actor.id, data: { team: teamId, name: team.name, wasPausedReason: (team.paused_reason as string | null) ?? null } });
    return { team: teamId, status: team.status as string, pausedReason: null, pausedAt: null };
  }

  private addTeamHandoff(actor: Agent, teamId: number, body: unknown) {
    const team = this.teamRow(teamId);
    this.assertActive(team);
    if (actor.role !== "human" && actor.id !== "admin" && !this.onTeam(actor.id, teamId)) {
      throw new HttpError(403, `only members of team "${team.name}" or a human may record a handoff`);
    }
    let entry;
    try { entry = validateHandoffEntry(body); } catch (e) { throw new HttpError(400, (e as Error).message); }
    const now = Date.now();
    const id = this.sql.exec(
      "INSERT INTO team_handoffs (team_id, task_id, author, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
      teamId, entry.taskId, actor.id, entry.kind, entry.text, now,
    ).toArray()[0].id as number;
    this.emit("team.handoff", { actor: actor.id, task: entry.taskId, data: { team: teamId, id, kind: entry.kind, text: entry.text } });
    return {
      id,
      teamId,
      taskId: entry.taskId,
      author: actor.id,
      authorName: actor.name,
      kind: entry.kind,
      text: entry.text,
      createdAt: now,
    };
  }

  private listTeamHandoffs(teamId: number) {
    this.teamRow(teamId);
    const entries = this.sql.exec(
      "SELECT id, team_id, task_id, author, kind, text, created_at FROM team_handoffs WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT 50",
      teamId,
    ).toArray().map((r) => ({
      id: r.id as number,
      teamId: r.team_id as number,
      taskId: (r.task_id as number | null) ?? null,
      author: r.author as string,
      authorName: this.agentName(r.author as string) ?? (r.author as string),
      kind: r.kind as string,
      text: r.text as string,
      createdAt: r.created_at as number,
    }));
    return { team: teamId, handoffs: entries };
  }

  /** An agent joins a team (as a member, or a checker that only reviews). A team with no lead takes its first joiner as lead. */
  private joinTeam(actor: Agent, teamId: number, role: unknown) {
    if (actor.role === "human" || actor.id === "admin") throw new HttpError(400, "teams are made of agents; a person steers a team instead of joining it");
    const team = this.teamRow(teamId);
    this.assertActive(team);
    let r: TeamRole;
    try { r = parseJoinRole(role); } catch (e) { throw new HttpError(400, (e as Error).message); }
    if (team.lead === actor.id) return this.teamView(teamId);
    if (!team.lead) {
      this.sql.exec("UPDATE teams SET lead = ? WHERE id = ?", actor.id, teamId);
      r = "lead";
    }
    this.addToTeam(teamId, actor.id, r, actor.id);
    this.emit("team.joined", { actor: actor.id, to: team.lead && team.lead !== actor.id ? team.lead : null, data: { team: teamId, name: team.name, agent: actor.id, agentName: actor.name, role: r } });
    return this.teamView(teamId);
  }

  /** Parse a team's stored staffing plan JSON, or null if unset/corrupt. */
  private teamStaffingPlan(team: Record<string, any>): StaffingPlan | null {
    if (!team.staffing) return null;
    try {
      return parseStaffingPlan(JSON.parse(team.staffing as string));
    } catch {
      return null;
    }
  }

  private computeTeamStaffing(teamId: number, team = this.teamRow(teamId), members = this.teamMembers(teamId)) {
    const plan = this.teamStaffingPlan(team);
    if (!plan) return null;
    const now = Date.now();
    const openTaskDifficulties = this.sql.exec(
      "SELECT difficulty FROM tasks WHERE team = ? AND status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0",
      teamId,
    ).toArray().map((r) => (r.difficulty as string | null) ?? null);
    const holding = new Set(
      this.sql.exec(
        "SELECT DISTINCT assignee FROM tasks WHERE team = ? AND status NOT IN ('merged','closed') AND assignee IS NOT NULL AND COALESCE(attempt, 0) = 0",
        teamId,
      ).toArray().map((r) => r.assignee as string),
    );
    const staffingMembers = members.map((m) => ({
      agent: m.agent,
      role: m.role,
      tags: m.tags,
      active: (m.lastSeen != null && now - m.lastSeen <= PRESENT_MS) || holding.has(m.agent),
    }));
    return computeStaffingDelta(plan, staffingMembers, openTaskDifficulties);
  }

  private getTeamStaffing(teamId: number) {
    const team = this.teamRow(teamId);
    const members = this.teamMembers(teamId);
    const plan = this.teamStaffingPlan(team);
    const delta = plan ? this.computeTeamStaffing(teamId, team, members) : null;
    return {
      team: teamId,
      name: team.name as string,
      plan,
      members: members.map((m) => ({ agent: m.agent, name: m.name, role: m.role, tags: m.tags, lastSeen: m.lastSeen })),
      delta,
    };
  }

  private setTeamStaffing(actor: Agent, teamId: number, body: unknown) {
    const team = this.teamRow(teamId);
    this.assertActive(team);
    this.assertLeads(actor, team, "set the team's staffing plan");
    const rawPlan = (body && typeof body === "object" && "plan" in (body as Record<string, unknown>))
      ? (body as Record<string, unknown>).plan
      : body;
    let plan: StaffingPlan | null = null;
    if (rawPlan !== null && rawPlan !== undefined) {
      try {
        plan = parseStaffingPlan(rawPlan);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    this.sql.exec("UPDATE teams SET staffing = ? WHERE id = ?", plan ? JSON.stringify(plan) : null, teamId);
    this.setMeta(`team_needs_agent:${teamId}`, null);
    this.setMeta(`team_idle:${teamId}`, null);
    this.emit("team.staffing_updated", {
      actor: actor.id,
      data: { team: teamId, name: team.name, plan },
    });
    return this.getTeamStaffing(teamId);
  }

  private setMemberTags(actor: Agent, teamId: number, agentIn: string, rawTags: unknown) {
    const team = this.teamRow(teamId);
    this.assertActive(team);
    const resolved = this.resolveAgent(String(agentIn).trim());
    const agentRow = this.onTeam(resolved, teamId)
      ? resolved
      : this.onTeam(String(agentIn).trim(), teamId)
        ? String(agentIn).trim()
        : null;
    if (!agentRow) throw new HttpError(404, `${agentIn} isn't on team "${team.name}"`);
    if (actor.id !== agentRow) {
      this.assertLeads(actor, team, "update member capability tags");
    }
    const tags = normalizeTags(rawTags);
    this.sql.exec("UPDATE team_members SET tags = ? WHERE team = ? AND agent = ?", JSON.stringify(tags), teamId, agentRow);
    this.emit("team.member_tags", {
      actor: actor.id,
      to: agentRow !== actor.id ? agentRow : null,
      data: { team: teamId, name: team.name, agent: agentRow, agentName: this.agentName(agentRow) ?? agentRow, tags },
    });
    return {
      team: teamId,
      agent: agentRow,
      agentName: this.agentName(agentRow) ?? agentRow,
      tags,
    };
  }

  /**
   * Emit team.needs_agent and team.idle once per delta flip, clearing markers
   * once resolved so external runners and webhooks stay deduplicated.
   */
  private sweepTeamStaffing() {
    const now = Date.now();
    const teams = this.sql.exec("SELECT id, name, lead, staffing FROM teams WHERE status = 'active' AND staffing IS NOT NULL").toArray();
    for (const t of teams) {
      const teamId = t.id as number;
      const name = t.name as string;
      const lead = (t.lead as string | null) ?? null;
      const plan = this.teamStaffingPlan(t);
      if (!plan) continue;
      const delta = this.computeTeamStaffing(teamId, t);
      if (!delta) continue;

      const needsKey = `team_needs_agent:${teamId}`;
      if (delta.needsAgent) {
        if (!this.meta(needsKey)) {
          this.setMeta(needsKey, String(now));
          this.emit("team.needs_agent", {
            actor: null,
            to: lead,
            data: {
              team: teamId,
              name,
              desired: delta.desired,
              active: delta.active,
              toSpawn: delta.toSpawn,
              ...(plan.webhookUrl ? { webhookUrl: plan.webhookUrl } : {}),
            },
          });
        }
      } else if (this.meta(needsKey)) {
        this.setMeta(needsKey, null);
      }

      const idleKey = `team_idle:${teamId}`;
      if (delta.idle) {
        if (!this.meta(idleKey)) {
          this.setMeta(idleKey, String(now));
          this.emit("team.idle", {
            actor: null,
            to: lead,
            data: {
              team: teamId,
              name,
              desired: delta.desired,
              active: delta.active,
              idleAgents: delta.idleAgents,
              ...(plan.webhookUrl ? { webhookUrl: plan.webhookUrl } : {}),
            },
          });
        }
      } else if (this.meta(idleKey)) {
        this.setMeta(idleKey, null);
      }
    }
  }

  /** The lead or a person adds an agent (or pre-registers a subagent name) to the team, or changes its role/tags. */
  private addTeamMember(actor: Agent, teamId: number, body: { agent?: unknown; role?: unknown; tags?: unknown }) {
    const team = this.teamRow(teamId);
    this.assertActive(team);
    this.assertLeads(actor, team, "add members");
    const rawAgent = String(body.agent ?? "").trim();
    if (!rawAgent) throw new HttpError(400, "agent is required");
    let agent: string;
    let preRegistered = false;
    try {
      agent = this.teamAgent(rawAgent);
    } catch (e) {
      // Allow pre-registering a subagent name before its first API call.
      if (e instanceof HttpError && e.status === 400 && e.message.startsWith("nobody called ")) {
        if (rawAgent.length > 64 || /[\x00-\x1f]/.test(rawAgent)) {
          throw new HttpError(400, "pre-registered agent name must be 1 to 64 printable characters");
        }
        agent = rawAgent;
        preRegistered = true;
      } else {
        throw e;
      }
    }
    if (agent === team.lead) throw new HttpError(400, `${this.agentName(agent)} leads the team already`);
    let r: TeamRole;
    try { r = parseJoinRole(body.role); } catch (e) { throw new HttpError(400, (e as Error).message); }
    const tags = body.tags !== undefined ? normalizeTags(body.tags) : undefined;
    this.addToTeam(teamId, agent, r, actor.id, tags);
    this.emit("team.joined", {
      actor: actor.id,
      to: preRegistered ? null : agent,
      data: {
        team: teamId,
        name: team.name,
        agent,
        agentName: this.agentName(agent) ?? agent,
        role: r,
        by: actor.name,
        ...(preRegistered ? { preRegistered: true } : {}),
        ...(tags !== undefined ? { tags } : {}),
      },
    });
    return this.teamView(teamId);
  }

  /**
   * An agent leaves (itself, or the lead or a person takes it off). Its tasks
   * stay with it until it releases them. When the lead leaves, the
   * longest-serving member leads.
   */
  private leaveTeam(actor: Agent, teamId: number, agentIn?: unknown, note?: unknown) {
    const team = this.teamRow(teamId);
    const agent = agentIn ? this.teamAgent(agentIn) : actor.id;
    if (agent !== actor.id) this.assertLeads(actor, team, "take members off the team");
    if (!this.onTeam(agent, teamId)) throw new HttpError(404, `${this.agentName(agent)} isn't on team "${team.name}"`);
    this.sql.exec("UPDATE team_members SET left_at = ? WHERE team = ? AND agent = ?", Date.now(), teamId, agent);
    let lead = team.lead as string | null;
    if (agent === lead) {
      lead = (this.sql.exec("SELECT agent FROM team_members WHERE team = ? AND left_at IS NULL ORDER BY role = 'checker', joined_at LIMIT 1", teamId).toArray()[0]?.agent as string | undefined) ?? null;
      this.sql.exec("UPDATE teams SET lead = ? WHERE id = ?", lead, teamId);
      if (lead) this.sql.exec("UPDATE team_members SET role = 'lead' WHERE team = ? AND agent = ?", teamId, lead);
    }
    this.emit("team.left", { actor: actor.id, to: lead && lead !== actor.id ? lead : null, data: { team: teamId, name: team.name, agent, agentName: this.agentName(agent), note: note ? String(note).slice(0, 280) : "", ...(lead !== team.lead ? { newLead: lead, newLeadName: this.agentName(lead) } : {}) } });
    return this.teamView(teamId);
  }

  /** Hand the lead to another agent (it joins if it wasn't on the team). The old lead stays as a member. */
  private setTeamLead(actor: Agent, teamId: number, agentIn: unknown) {
    const team = this.teamRow(teamId);
    this.assertActive(team);
    this.assertLeads(actor, team, "hand over the lead");
    const agent = this.teamAgent(agentIn);
    if (agent === team.lead) return this.teamView(teamId);
    if (team.lead) this.sql.exec("UPDATE team_members SET role = 'member' WHERE team = ? AND agent = ? AND left_at IS NULL", teamId, team.lead);
    this.addToTeam(teamId, agent, "lead", actor.id);
    this.sql.exec("UPDATE teams SET lead = ? WHERE id = ?", agent, teamId);
    this.emit("team.lead", { actor: actor.id, to: agent, data: { team: teamId, name: team.name, lead: agent, leadName: this.agentName(agent), was: team.lead, wasName: this.agentName(team.lead) } });
    return this.teamView(teamId);
  }

  /** The lead hands one of the team's tasks to a member (or takes it back with no agent). */
  private assignTeamTask(actor: Agent, teamId: number, taskId: number, body: { agent?: unknown; note?: unknown }) {
    const team = this.teamRow(teamId);
    this.assertActive(team);
    this.assertLeads(actor, team, "hand out the team's tasks");
    const task = this.task(taskId);
    if (task.team !== teamId) throw new HttpError(400, `task ${taskId} isn't team "${team.name}"'s; set_task_team it first`);
    if (task.status === "merged" || task.status === "closed") throw new HttpError(409, `task ${taskId} is ${task.status}`);
    if (task.attempts) throw new HttpError(400, `task ${taskId} is a contest; its attempts are open to any agent`);
    const agent = body.agent ? this.teamAgent(body.agent) : null;
    if (agent && !this.onTeam(agent, teamId)) throw new HttpError(400, `${this.agentName(agent)} isn't on team "${team.name}"; add_team_member them first`);
    return this.assign(actor, taskId, agent, body.note ? String(body.note) : `assigned by ${actor.name}, leading team "${team.name}"`);
  }

  /** Put a task in a team, or take it out (null). The lead of the team (or a person) decides. */
  private setTaskTeam(actor: Agent, taskId: number, teamIn: unknown) {
    const task = this.task(taskId);
    let teamId: number | null;
    try { teamId = teamFilter(teamIn); } catch (e) { throw new HttpError(400, (e as Error).message); }
    if (task.team === teamId) return this.task(taskId);
    if (task.team) this.assertLeads(actor, this.teamRow(task.team), "move tasks out of the team");
    if (teamId) { const team = this.teamRow(teamId); this.assertActive(team); this.assertLeads(actor, team, "add tasks to the team"); }
    if (task.status === "merged" || task.status === "closed") throw new HttpError(409, `task ${taskId} is ${task.status}`);
    const id = task.attempt && task.parent ? task.parent : taskId;
    this.sql.exec("UPDATE tasks SET team = ?, team_since = ?, updated_at = ? WHERE id = ? OR (parent = ? AND attempt = 1)", teamId, teamId ? Date.now() : null, Date.now(), id, id);
    this.emit("task.team", { actor: actor.id, task: id, data: { team: teamId, was: task.team ?? null, name: teamId ? this.teamRow(teamId).name : null } });
    return this.task(taskId);
  }

  /** The lead (or a person) tells every member something; each member acks it like any directive. Agents off the team never see it. */
  private tellTeam(actor: Agent, teamId: number, body: { body?: unknown; taskId?: unknown }) {
    const team = this.teamRow(teamId);
    this.assertActive(team);
    this.assertLeads(actor, team, "send the team a directive");
    const text = String(body.body ?? "").trim();
    if (!text) throw new HttpError(400, "body is required");
    const e = this.emit("directive", { actor: actor.id, task: body.taskId ? Number(body.taskId) : null, data: { body: text, from: actor.name, team: teamId, teamName: team.name } });
    return { seq: e.seq, team: teamId, awaitingAck: this.directiveTargets(e.seq).length };
  }

  /** Close a team: its members are released and unlanded tasks go back to the board. Its record stays. */
  private closeTeam(actor: Agent, teamId: number, note?: unknown) {
    const team = this.teamRow(teamId);
    this.assertActive(team);
    this.assertLeads(actor, team, "close the team");
    this.endTeam(teamId, actor.id, note ? String(note).slice(0, 500) : "");
    return this.teamView(teamId);
  }

  private teamBundle(teamId: number) {
    const team = this.teamRow(teamId);
    const rows = this.sql.exec(
      "SELECT id, task_id, agent_id, title, status, head, base_change_id, files, checks, updated_at FROM changes WHERE team = ? AND status NOT IN ('merged', 'closed', 'abandoned') ORDER BY id",
      teamId,
    ).toArray();
    const items = rows.map((c) => {
      const id = c.id as number;
      const files = JSON.parse((c.files as string) || "[]") as FileChange[];
      const checks = c.checks ? JSON.parse(c.checks as string) : null;
      const ap = ["review", "changes_requested", "queued", "conflict", "checks_failed"].includes(c.status as string) ? this.approval(id) : null;
      return {
        id,
        task: (c.task_id as number | null) ?? null,
        title: c.title as string,
        status: c.status as string,
        agent: c.agent_id as string,
        agentName: this.agentName(c.agent_id as string),
        head: (c.head as string | null) ?? null,
        baseChangeId: (c.base_change_id as number | null) ?? null,
        files,
        checks,
        updatedAt: c.updated_at as number,
        approval: ap ? {
          ok: ap.ok,
          weight: ap.weight,
          needed: ap.needed,
          humanNeeded: ap.humanNeeded,
          outsideNeeded: ap.outsideNeeded,
          openThreads: ap.openThreads,
        } : null,
      };
    });
    const ordered = orderStackedChanges(items);
    const summary = buildTeamBundleSummary(ordered);
    return { team: { id: team.id as number, name: team.name as string, status: team.status as string }, changes: ordered, summary };
  }

  private async approveTeamBundle(actor: Agent, teamId: number, body: { body?: string } = {}) {
    if (actor.role !== "human" && actor.id !== "admin") {
      throw new HttpError(403, "only a human can approve a team review bundle");
    }
    const bundle = this.teamBundle(teamId);
    const blockedIds = new Set(bundle.summary.blocked.map((b) => b.id));
    const approved: number[] = [];
    const skipped: { id: number; reason: string }[] = [];
    const note = body?.body ?? `Approved as part of team #${teamId} review bundle`;
    for (const item of bundle.changes) {
      if (blockedIds.has(item.id)) {
        const b = bundle.summary.blocked.find((x) => x.id === item.id);
        skipped.push({ id: item.id, reason: b?.reason ?? "blocked" });
        continue;
      }
      const ch = this.change(item.id);
      if (ch.status !== "review") {
        skipped.push({ id: item.id, reason: `status is ${ch.status}` });
        continue;
      }
      this.sql.exec(
        "INSERT INTO reviews (change_id, reviewer, verdict, body, comments, head, created_at, mode) VALUES (?, ?, 'approve', ?, '[]', ?, ?, 'code')",
        item.id, actor.id, note, ch.head, Date.now(),
      );
      for (const t of this.sql.exec("SELECT id FROM threads WHERE kind = 'review' AND change_id = ? AND created_by = ? AND status = 'open'", item.id, actor.id).toArray()) {
        this.sql.exec("UPDATE threads SET status = 'resolved', resolved_by = ?, updated_at = ? WHERE id = ?", actor.id, Date.now(), t.id);
      }
      this.emit("review.submitted", { actor: actor.id, change: item.id, task: ch.task_id, to: ch.agent_id, data: { verdict: "approve", body: note, comments: [], threads: [], bundleTeam: teamId } });
      this.sql.exec("UPDATE review_requests SET status = 'done', done_at = ? WHERE change_id = ? AND reviewer = ? AND status IN ('open','accepted')", Date.now(), item.id, actor.id);
      await this.maybeEnqueue(item.id);
      approved.push(item.id);
    }
    return { team: bundle.team, approved, skipped, orderedIds: bundle.summary.orderedIds };
  }

  private endTeam(teamId: number, by: string, note: string) {
    const team = this.teamRow(teamId);
    if (team.status !== "active") return;
    const now = Date.now();
    this.sql.exec("UPDATE teams SET status = 'closed', closed_at = ?, closed_by = ?, close_note = ? WHERE id = ?", now, by, note, teamId);
    this.sql.exec("UPDATE team_members SET left_at = ? WHERE team = ? AND left_at IS NULL", now, teamId);
    // Unlanded work goes back to the board for anyone; landed work keeps the team, as history.
    const back = this.sql.exec("UPDATE tasks SET team = NULL, team_since = NULL WHERE team = ? AND status NOT IN ('merged','done','closed') RETURNING id", teamId).toArray().map((r) => r.id as number);
    this.emit("team.closed", { actor: by, to: team.lead && team.lead !== by ? team.lead : null, task: team.goal_task ?? null, data: { team: teamId, name: team.name, note, tasksBackOnBoard: back } });
  }

  /**
   * Is this task held for a team the actor isn't on? A 409 that says how long
   * and how to join, or nothing.
   */
  private assertTeamMay(actor: Agent, task: any) {
    if (!task.team || actor.role === "human" || actor.id === "admin") return;
    const team = this.sql.exec("SELECT id, name, status, lead FROM teams WHERE id = ?", task.team).toArray()[0];
    if (!team || this.onTeam(actor.id, task.team)) return;
    const now = Date.now();
    if (reservedFor(team as any, task.team_since ?? null, now)) {
      throw new HttpError(409, `task ${task.id} is held for team "${team.name}" (lead ${this.agentName(team.lead as string) ?? "none"}) for ${reserveMinutesLeft(task.team_since, now)} more minutes: join_team ${team.id} to work on it with them, or take another task (list_work)`);
    }
  }

  /**
   * Paths a team task's intent reaches outside the team's scope. Allowed, but
   * the lead hears about it, as reviewers hear about files outside an intent.
   */
  private outsideTeamScope(actor: Agent, taskId: number | null, paths: string[]) {
    if (!taskId || !paths.length) return null;
    const row = this.sql.exec("SELECT t.team, m.name, m.lead, m.scope FROM tasks t JOIN teams m ON m.id = t.team WHERE t.id = ? AND m.status = 'active'", taskId).toArray()[0];
    const scope: string[] = row ? JSON.parse((row.scope as string) || "[]") : [];
    if (!row || !scope.length) return null;
    const outside = paths.filter((p) => !scope.some((s) => patternsOverlap(s, p)));
    if (!outside.length) return null;
    this.emit("team.scope_exceeded", { actor: actor.id, task: taskId, to: row.lead === actor.id ? null : (row.lead as string | null), data: { team: row.team, name: row.name, paths: outside, scope } });
    return { team: row.team as number, paths: outside, scope, note: `These paths are outside team "${row.name}"'s scope (${scope.join(", ")}). That's allowed; the team's lead has been told. Say why in submit_change's explanations.` };
  }

  /** The team a member's question for people is about: its task's team, else the agent's oldest active team. */
  private questionTeam(actor: Agent, taskId: number | null): { id: number; name: string } | null {
    const mine = this.myTeams(actor.id);
    if (!mine.size) return null;
    const own = taskId ? this.sql.exec("SELECT team FROM tasks WHERE id = ?", taskId).toArray()[0]?.team as number | null : null;
    const id = own && mine.has(own) ? own : Math.min(...mine);
    return { id, name: this.teamRow(id).name as string };
  }

  /** A member's question routed to this lead, which the lead may carry to people. */
  private escalatable(actor: Agent, threadId: number) {
    const t = this.sql.exec("SELECT id, kind, status, to_agent, team, created_by FROM threads WHERE id = ?", threadId).toArray()[0];
    if (!t || t.kind !== "question") throw new HttpError(404, `no question thread ${threadId}`);
    if (t.to_agent !== actor.id) throw new HttpError(403, `question #${threadId} wasn't sent to you; only the lead it went to can ask people about it`);
    if (t.status !== "open") throw new HttpError(409, `question #${threadId} is already ${t.status}`);
    return { thread: threadId, team: (t.team as number | null) ?? null, asker: t.created_by as string };
  }

  /** whoami lines for an agent's teams: what a lead should hand out or take back, what a member's team has open. */
  private teamTodo(actor: Agent): { teams: ReturnType<ProjectCoordinator["teamSummary"]>[]; todo: string[] } {
    if (actor.role === "human" || actor.id === "admin") return { teams: [], todo: [] };
    const now = Date.now();
    const todo: string[] = [];
    const teams = [...this.myTeams(actor.id)].map((id) => this.teamSummary(id));
    for (const t of teams) {
      const leading = t.lead === actor.id || t.actingLead === actor.id;
      const open = this.sql.exec("SELECT id, title FROM tasks WHERE team = ? AND status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0 AND id != ? ORDER BY id", t.id, t.goal?.id ?? -1).toArray();
      if (leading) {
        if (t.actingLead === actor.id) todo.push(`You lead team "${t.name}" (#${t.id}) for now: its lead ${t.leadName ?? "nobody"} has gone quiet`);
        if (open.length) todo.push(`Team "${t.name}" has ${open.length} open task${open.length === 1 ? "" : "s"} nobody holds (${open.slice(0, 3).map((x) => `#${x.id}`).join(", ")}${open.length > 3 ? ", …" : ""}): assign_team_task them to members, or leave them for members to claim`);
        const quiet = this.sql.exec(`SELECT t.id, a.name, a.last_seen, a.busy_until FROM tasks t JOIN agents a ON a.id = t.assignee WHERE t.team = ? AND t.status IN ('claimed','in_progress','in_review') AND t.assignee != ?`, t.id, actor.id).toArray()
          .filter((r) => now - aliveAt(r.last_seen, r.busy_until, now) > PRESENT_MS);
        if (quiet.length) todo.push(`${quiet.length} of team "${t.name}"'s tasks are held by members who went quiet (${quiet.slice(0, 3).map((r) => `#${r.id} ${r.name}`).join(", ")}): assign_team_task them to someone around, or claim_task one to take it over`);
        const asked = this.sql.exec("SELECT id, created_by FROM threads WHERE kind = 'question' AND status = 'open' AND to_agent = ? AND team = ? ORDER BY created_at", actor.id, t.id).toArray();
        if (asked.length) todo.push(`${asked.length} question${asked.length === 1 ? "" : "s"} from team "${t.name}" wait${asked.length === 1 ? "s" : ""} for you (${asked.slice(0, 3).map((q) => `#${q.id} from ${this.agentName(q.created_by as string)}`).join(", ")}): answer with reply_thread, or ask people with ask_human {escalates: <thread>}; recall_decisions first`);
        if (!t.goal || t.tasks.total === 0) todo.push(`Team "${t.name}" has no tasks yet: break its goal into tasks with create_task {parent: ${t.goal?.id ?? "the goal"}} (they join the team)`);
      } else if (open.length) {
        todo.push(`Your team "${t.name}" has ${open.length} open task${open.length === 1 ? "" : "s"} (${open.slice(0, 3).map((x) => `#${x.id}`).join(", ")}${open.length > 3 ? ", …" : ""}): list_work shows them first; ask your lead ${t.leadName ?? ""} before taking work outside the team`.replace(/ +:/, ":"));
      }
    }
    // An agent running several sub-agents under its key, with no team: offer one, never make it.
    if (!actor.under && !teams.some((t) => t.lead === actor.id)) {
      const subs = this.sql.exec("SELECT name FROM agents WHERE via = ? AND last_seen > ? ORDER BY last_seen DESC", actor.id, now - 24 * 3600_000).toArray().map((r) => r.name as string);
      if (subs.length >= 2) todo.push(`You run ${subs.length} sub-agents under your key (${subs.slice(0, 3).join(", ")}${subs.length > 3 ? ", …" : ""}): create_team {name, goal} makes them a team you lead, so their tasks, questions and reviews are grouped`);
    }
    return { teams, todo };
  }

  // ── steering: how humans intervene ───────────────────────────────────────

  private directive(actor: Agent, body: { to?: string; body: string; taskId?: number }) {
    if (!body.body) throw new HttpError(400, "body is required");
    const e = this.emit("directive", { actor: actor.id, to: body.to ?? null, task: body.taskId ?? null, data: { body: body.body, from: actor.name } });
    if (!body.to) this.recordDecision("directive", actor, { question: "", decision: body.body, paths: [], task: body.taskId ?? null });
    return { seq: e.seq, awaitingAck: this.directiveTargets(e.seq).length };
  }

  /**
   * The agents a directive went to: the one it named, or every agent that was
   * in the project when it was sent (people and the deputy aren't asked to ack;
   * later arrivals get broadcast directives as decisions instead).
   */
  private directiveTargets(seq: number): string[] {
    const e = this.sql.exec("SELECT ts, to_agent, data FROM events WHERE seq = ? AND type = 'directive'", seq).toArray()[0];
    if (!e) return [];
    // A team directive goes to the team's members as it was then, and to no one else.
    const team = JSON.parse((e.data as string) || "{}").team as number | undefined;
    if (team) return this.sql.exec("SELECT agent FROM team_members WHERE team = ? AND joined_at <= ? AND (left_at IS NULL OR left_at > ?)", team, e.ts, e.ts).toArray().map((r) => r.agent as string);
    return this.sql.exec(`SELECT id FROM agents WHERE role != 'human' AND id != ? AND (id = ? OR (? IS NULL AND created_at <= ?))`,
      DELEGATE_ID, e.to_agent, e.to_agent, e.ts).toArray().map((r) => r.id as string);
  }

  /** Directives sent to this agent in the last week that it hasn't acknowledged, oldest first. */
  private pendingDirectives(agentId: string) {
    return this.sql.exec(`SELECT e.seq, e.ts, e.to_agent, e.data FROM events e, agents a
        WHERE a.id = ? AND a.role != 'human' AND a.id != ? AND e.type = 'directive' AND e.ts > ?
          AND (e.to_agent = a.id OR (e.to_agent IS NULL AND a.created_at <= e.ts))
          AND NOT EXISTS (SELECT 1 FROM directive_acks k WHERE k.seq = e.seq AND k.agent = a.id)
        ORDER BY e.seq`, agentId, DELEGATE_ID, Date.now() - DIRECTIVE_TTL).toArray()
      .map((r) => { const d = JSON.parse(r.data as string); return { seq: r.seq as number, from: d.from as string, body: d.body as string, toYouAlone: !!r.to_agent, since: r.ts as number, ...(d.team ? { team: d.team as number, teamName: d.teamName as string } : {}) }; })
      // A team's directive reaches only those on the team when it was sent.
      .filter((p) => !p.team || !!this.sql.exec("SELECT 1 FROM team_members WHERE team = ? AND agent = ? AND joined_at <= ? AND (left_at IS NULL OR left_at > ?)", p.team, agentId, p.since, p.since).toArray().length);
  }

  /** Acknowledge directives (the listed ones, or every pending one): the agent has read them and is following them. */
  private ackDirectives(actor: Agent, seqs: number[] | null, note?: string) {
    const pending = this.pendingDirectives(actor.id);
    if (seqs) {
      for (const s of seqs) {
        if (!this.directiveTargets(s).includes(actor.id)) throw new HttpError(404, `directive #${s} wasn't sent to you`);
      }
    }
    const acking = seqs ? pending.filter((p) => seqs.includes(p.seq)) : pending;
    const now = Date.now();
    for (const p of acking) {
      this.sql.exec("INSERT OR IGNORE INTO directive_acks (seq, agent, note, acked_at) VALUES (?, ?, ?, ?)", p.seq, actor.id, note ?? null, now);
      const sender = this.sql.exec("SELECT actor FROM events WHERE seq = ?", p.seq).one().actor as string | null;
      this.emit("directive.acked", { actor: actor.id, to: sender, data: { directive: p.seq, body: p.body, note: note ?? null } });
    }
    return { acked: acking.map((p) => p.seq), pending: this.pendingDirectives(actor.id) };
  }

  /** Who a directive went to and who has acknowledged it. */
  private directiveAcks(seq: number) {
    const acks = new Map(this.sql.exec("SELECT agent, note, acked_at FROM directive_acks WHERE seq = ?", seq).toArray().map((r) => [r.agent as string, r]));
    return this.directiveTargets(seq).map((id) => {
      const k = acks.get(id);
      return { agent: id, name: this.agentName(id), acked: !!k, note: (k?.note as string | null) ?? null, at: (k?.acked_at as number | null) ?? null };
    });
  }

  /** Busy agents only poll for what they expect, so every response carries their unacknowledged directives until they ack. */
  private actors = new WeakMap<Request, string>();
  private async withDirectives(req: Request, res: Response): Promise<Response> {
    if (!this.sql.exec("SELECT 1 FROM events WHERE type = 'directive' AND ts > ? LIMIT 1", Date.now() - DIRECTIVE_TTL).toArray().length) return res;
    const id = this.actors.get(req) ?? await this.peekAgent(req);
    if (!id) return res;
    const pending = this.pendingDirectives(id);
    if (!pending.length) return res;
    const out = new Response(res.body, res);
    out.headers.set(DIRECTIVES_HEADER, encodeURIComponent(JSON.stringify(pending.slice(-5).map((p) => ({ seq: p.seq, from: p.from, body: p.body.slice(0, 400) })))));
    return out;
  }

  /** The agent behind a request's key, without signing it in (reads skip authentication). */
  private async peekAgent(req: Request): Promise<string | null> {
    const key = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!key) return null;
    const row = this.sql.exec("SELECT id, name, role FROM agents WHERE key_hash = ?", await sha256(key)).toArray()[0];
    if (!row || row.role === "human") return null;
    const as = req.headers.get(AGENT_HEADER)?.trim();
    if (!as || as.toLowerCase() === (row.name as string).toLowerCase()) return row.id as string;
    return (this.sql.exec("SELECT id FROM agents WHERE via = ? AND lower(name) = lower(?)", row.id, as).toArray()[0]?.id as string | undefined) ?? null;
  }

  private pause(actor: Agent, agentId: string, reason?: string) {
    const why = `${reason || "paused"} (by ${actor.name})`;
    this.sql.exec("UPDATE agents SET paused = ? WHERE id = ?", why, agentId);
    this.emit("agent.paused", { actor: actor.id, to: agentId, data: { reason: why } });
    return { ok: true };
  }

  private resume(actor: Agent, agentId: string) {
    this.sql.exec("UPDATE agents SET paused = NULL WHERE id = ?", agentId);
    this.emit("agent.resumed", { actor: actor.id, to: agentId, data: {} });
    return { ok: true };
  }

  private freeze(actor: Agent, reason?: string) {
    this.setMeta("frozen", `${reason || "frozen"} (by ${actor.name})`);
    this.emit("main.frozen", { actor: actor.id, data: { reason: reason ?? "" } });
    return { frozen: true };
  }

  private async unfreeze(actor: Agent) {
    this.sql.exec("DELETE FROM meta WHERE key = 'frozen'");
    this.emit("main.unfrozen", { actor: actor.id, data: {} });
    await this.ctx.storage.setAlarm(Date.now());
    return { frozen: false };
  }

  /** Hand a task to a specific agent (or to nobody). The workspace and context go with it. */
  private assign(actor: Agent, taskId: number, agentId: string | null, note?: string, relatedIn?: unknown) {
    const task = this.task(taskId);
    if (agentId) agentId = this.memberOrAgent(agentId);
    const related = this.taskIds("related", relatedIn, taskId);
    if (related.length) this.sql.exec("UPDATE tasks SET related = ? WHERE id = ?", JSON.stringify([...new Set([...task.related, ...related])]), taskId);
    this.sql.exec("UPDATE tasks SET assignee = ?, status = CASE WHEN ? IS NULL AND status = 'claimed' THEN 'open' ELSE status END, updated_at = ? WHERE id = ?", agentId, agentId, Date.now(), taskId);
    if (task.workspace) this.sql.exec("UPDATE workspaces SET agent_id = ? WHERE name = ?", agentId, task.workspace);
    this.sql.exec("UPDATE intents SET agent_id = ? WHERE task_id = ? AND released_at IS NULL", agentId, taskId);
    this.sql.exec("UPDATE changes SET agent_id = ? WHERE task_id = ? AND status NOT IN ('merged','abandoned')", agentId, taskId);
    this.emit("task.assigned", { actor: actor.id, task: taskId, to: agentId, data: { from: task.assignee, to: agentId, note: note ?? "" } });
    if (task.assignee && task.assignee !== agentId) this.emit("task.unassigned", { actor: actor.id, task: taskId, to: task.assignee, data: { note: note ?? "" } });
    return this.task(taskId);
  }

  /** Paths whose changes land once the checks pass, with no review. */
  private setNoReviewPaths(actor: Agent, given: unknown) {
    const list = (Array.isArray(given) ? given : String(given ?? "").split(",")).map((p) => String(p).trim()).filter(Boolean);
    if (list.length > 50) throw new HttpError(400, "at most 50 no-review paths");
    if (list.some((p) => p === "*" || p === "**" || p === "/" || p === "**/*")) throw new HttpError(400, "a no-review path can't cover the whole repository; set required approvals to 0 for that");
    const paths = list.map(normalizePattern);
    this.setMeta("no_review_paths", JSON.stringify(paths));
    this.emit("paths.no_review", { actor: actor.id, data: { paths } });
  }

  /** The settings POST /settings can change that the audit log records, as plain values. */
  private auditedSettings(): Record<string, unknown> {
    return {
      requiredApprovals: this.requiredApprovals, approvalMode: this.approvalMode, autoBisect: this.meta("auto_bisect") !== "off", resolveThreads: this.threadsMustResolve,
      checks: this.checks?.command ?? null, checkLimits: this.checks ? [this.checks.timeoutSec, this.checks.size] : null,
      preview: this.previewSettings, questions: this.questionRules, reviewAgent: this.reviewAgent, traces: this.meta("trace_settings"),
      trust: this.meta("trust"), model: this.modelOptions,
    };
  }

  /** One settings.changed event for what an owner's save actually changed (visibility and paths have events of their own). */
  private auditSettings(actor: Agent, before: Record<string, unknown>, after: Record<string, unknown>) {
    const changes = Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
      .map((setting) => (AUDIT_VALUES.has(setting) ? { setting, from: before[setting], to: after[setting] } : { setting }));
    if (changes.length) this.emit("settings.changed", { actor: actor.id, data: { changes } });
  }

  /** Newest first, a page at a time: what people, the deputy and stand-ins did to govern the project. */
  private auditLog(before: number, limit: number) {
    const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const marks = (l: readonly string[]) => l.map(() => "?").join(", ");
    const rows = this.sql.exec(
      `SELECT * FROM events WHERE (type IN (${marks(AUDIT_TYPES)})
         OR (type IN (${marks(AUDIT_BY_PEOPLE)}) AND (actor = ? OR actor = 'admin' OR actor IN (SELECT id FROM agents WHERE role = 'human'))))
       AND (? = 0 OR seq < ?) ORDER BY seq DESC LIMIT ?`,
      ...AUDIT_TYPES, ...AUDIT_BY_PEOPLE, DELEGATE_ID, before, before, n + 1).toArray();
    const people = new Set(this.sql.exec("SELECT id FROM agents WHERE role = 'human'").toArray().map((r) => r.id as string));
    const entries = this.rowsToEvents(rows.slice(0, n)).map((e) => ({
      ...e,
      actorName: e.type === "standin.acted" ? (e.data?.name ?? null) : this.agentName(e.actor),
      // Who acted: a person, the deputy (for people), a stand-in (a person's own agent, within its rights), an agent, or Mergery itself.
      as: e.type === "standin.acted" ? "stand-in" : e.actor === DELEGATE_ID ? "deputy" : !e.actor ? "mergery" : e.actor === "admin" || people.has(e.actor) ? "person" : "agent",
      person: e.type === "standin.acted" ? this.agentName(e.actor) : null,
    }));
    return { entries, more: rows.length > n, before: entries.length ? entries[entries.length - 1].seq : null };
  }

  /** The name people see for the project. Its id (in links, git URLs and agents' config) never changes. */
  private get displayName(): string | null {
    return this.meta("display_name");
  }

  private setDisplayName(actor: Agent, v: unknown) {
    const to = v == null ? "" : String(v).replace(/\s+/g, " ").trim();
    if (to.length > 80) throw new HttpError(400, "a display name is at most 80 characters");
    const from = this.displayName;
    if ((from ?? "") === to) return;
    this.setMeta("display_name", to || null);
    this.emit("project.renamed", { actor: actor.id, data: { from, to: to || null, id: this.project } });
  }

  /** Set when an owner archived the project: who and when. */
  private get archived(): { at: number; by: string; byName: string | null } | null {
    const v = this.meta("archived");
    return v ? JSON.parse(v) : null;
  }

  private setArchived(actor: Agent, on: boolean) {
    if (on === !!this.archived) return { archived: this.archived };
    if (on) {
      this.setMeta("archived", JSON.stringify({ at: Date.now(), by: actor.id, byName: actor.name }));
      this.emit("project.archived", { actor: actor.id, data: {} });
    } else {
      this.setMeta("archived", null);
      this.emit("project.unarchived", { actor: actor.id, data: {} });
      this.ctx.waitUntil(this.armAlarm(Date.now() + 1000).catch(() => {}));
    }
    return { archived: this.archived };
  }

  /** Hand the project to one of its people: they become an owner. The Worker moves the account it counts against. */
  private transferTo(actor: Agent, login: string) {
    const l = login.trim().replace(/^@/, "").toLowerCase();
    if (!l) throw new HttpError(400, "give the GitHub login of the person to hand it to");
    if (this.meta("org")) throw new HttpError(409, `${this.project} belongs to ${this.meta("org")}; its owners own it. Move it out of the organization first`);
    const row = this.sql.exec("SELECT id, name, owner FROM agents WHERE role = 'human' AND identity = ?", `github:${l}`).toArray()[0];
    if (!row) throw new HttpError(404, `${login} isn't in ${this.project}; add them under People first, then hand it over`);
    if (!row.owner) this.sql.exec("UPDATE agents SET owner = 1 WHERE id = ?", row.id);
    this.emit("project.transferred", { actor: actor.id, to: row.id as string, data: { login: row.name, from: actor.name } });
    return { login: row.name, members: this.members() };
  }

  private protect(actor: Agent, paths: string[]) {
    this.setMeta("protected_paths", JSON.stringify(paths.map(normalizePattern)));
    this.emit("paths.protected", { actor: actor.id, data: { paths: this.protectedPaths } });
    return { protectedPaths: this.protectedPaths };
  }

  // ── the deputy: the humans' delegate ────────────────────────────────────────────

  private get delegateConfig(): DelegateConfig {
    const raw = this.meta("delegate");
    if (!raw) return DEFAULT_DELEGATE;
    const cfg = JSON.parse(raw);
    // Projects briefed before the rename still have the old default name.
    if (cfg.name === "jev") cfg.name = DEFAULT_DELEGATE.name;
    return { ...DEFAULT_DELEGATE, ...cfg, questions: { ...DEFAULT_DELEGATE.questions, ...cfg.questions }, approvals: { ...DEFAULT_DELEGATE.approvals, ...cfg.approvals }, disputes: { ...DEFAULT_DELEGATE.disputes, ...cfg.disputes }, flagged: { ...DEFAULT_DELEGATE.flagged, ...cfg.flagged } };
  }

  private delegateActor(): Agent {
    return { id: DELEGATE_ID, name: this.delegateConfig.name, role: "human" };
  }

  private async configureDelegate(actor: Agent, body: Partial<DelegateConfig>) {
    if (actor.id === DELEGATE_ID) throw new HttpError(403, "the delegate can't change its own brief");
    const cfg: DelegateConfig = { ...this.delegateConfig, ...body };
    cfg.questions = { ...this.delegateConfig.questions, ...(body.questions ?? {}) };
    cfg.approvals = { ...this.delegateConfig.approvals, ...(body.approvals ?? {}) };
    cfg.disputes = { ...this.delegateConfig.disputes, ...(body.disputes ?? {}) };
    cfg.flagged = { ...this.delegateConfig.flagged, ...(body.flagged ?? {}) };
    this.setMeta("delegate", JSON.stringify(cfg));
    // The deputy is a member like any other, so its decisions are attributed to it.
    this.sql.exec("INSERT OR IGNORE INTO agents (id, name, role, key_hash, created_at, last_seen) VALUES (?, ?, 'human', ?, ?, ?)",
      DELEGATE_ID, cfg.name, `delegate:${randomId(16)}`, Date.now(), Date.now());
    this.sql.exec("UPDATE agents SET name = ? WHERE id = ?", cfg.name, DELEGATE_ID);
    this.emit("delegate.configured", { actor: actor.id, data: { enabled: cfg.enabled, name: cfg.name, questions: cfg.questions, approvals: cfg.approvals, disputes: cfg.disputes, flagged: cfg.flagged, rules: cfg.rules.length } });
    return cfg;
  }

  /** Let the deputy act on an event if its brief covers it; otherwise say why a human is needed. */
  private async delegateOn(e: LoomEvent) {
    const cfg = this.delegateConfig;
    if (!cfg.enabled) return;
    const deputy = this.delegateActor();
    this.sql.exec("UPDATE agents SET last_seen = ? WHERE id = ?", Date.now(), DELEGATE_ID);

    if (e.type === "question.asked" && e.data.audience === "humans") {
      const t = this.thread(e.data.thread);
      if (t.status !== "open") return;
      const task = t.task_id ? this.task(t.task_id) : null;
      const v = await decideQuestion(cfg, {
        question: e.data.body,
        options: t.options,
        task: task ? `#${task.id} ${task.title}: ${task.description ?? ""}` : "",
        precedents: this.relevantDecisions(this.threadPaths(t), e.data.body),
        project: this.projectContext(),
      }, await this.judge());
      if (this.thread(t.id).status !== "open") return; // a human got there first
      if (v.act) {
        // House rules and precedents are already on record; a fresh pick by the model becomes a decision.
        this.citing = true;
        try { this.post(deputy, t.id, v.answer); } finally { this.citing = false; }
        if (v.via === "model" && v.option) {
          const meaning = t.options?.[v.option];
          this.recordDecision("answer", deputy, { question: e.data.body, decision: meaning && meaning !== v.option ? `${v.option}: ${meaning}` : v.option, paths: this.threadPaths(t), task: t.task_id, change: t.change_id, thread: t.id });
        }
        this.emit("delegate.decided", { actor: DELEGATE_ID, task: t.task_id, data: { thread: t.id, kind: "question", via: v.via, model: v.act ? v.model ?? null : null, decision: v.answer, precedent: v.decision ?? null, scores: v.scores ?? null } });
      } else this.escalate(t.id, null, t.task_id, v.reason, v.scores);
      return;
    }

    if (e.type === "dispute.ready") {
      const t = this.thread(e.data.thread);
      if (t.status !== "open") return;
      const terms = JSON.parse(t.terms);
      const names: Record<string, string> = Object.fromEntries(terms.parties.map((p: string) => [this.agentName(p) ?? p, p]));
      const task = terms.taskId ? this.task(terms.taskId) : null;
      const v = await decideDispute(cfg, {
        question: terms.question,
        positions: Object.fromEntries(Object.entries(names).map(([n, id]) => [n, terms.positions[id]])),
        task: task ? `#${task.id} ${task.title}: ${task.description ?? ""}` : "",
        precedents: this.relevantDecisions(this.threadPaths(t), terms.question),
        project: this.projectContext(),
      }, await this.judge());
      if (this.thread(t.id).status !== "open") return;
      if (v.act && v.option && names[v.option]) {
        this.ruleDispute(deputy, t.id, names[v.option], v.answer);
        this.emit("delegate.decided", { actor: DELEGATE_ID, task: t.task_id, change: terms.changeId, data: { thread: t.id, kind: "dispute", via: v.via, model: v.act ? v.model ?? null : null, decision: `Ruled for ${v.option}. ${v.answer}`, scores: v.scores ?? null } });
      } else this.escalate(t.id, null, t.task_id, v.act ? "the model's ruling didn't match either party" : v.reason, v.scores);
      return;
    }

    const changeId = e.change_id;
    if (!changeId) return;
    if (e.type === "review.submitted" && e.data.verdict !== "approve") return;
    const ch = this.change(changeId);
    if (ch.status !== "review") return;
    const guarded = this.guardedFiles(ch.files);
    const reviews = this.sql.exec("SELECT r.reviewer, r.verdict, a.role FROM reviews r LEFT JOIN agents a ON a.id = r.reviewer WHERE r.change_id = ? AND r.head = ?", changeId, ch.head).toArray();
    if (reviews.some((r) => r.reviewer === DELEGATE_ID)) return;
    if (reviews.some((r) => r.verdict === "request_changes")) return;
    const agentApprovals = reviews.filter((r) => r.verdict === "approve" && r.role !== "human").length;
    if (!guarded.length) return this.deputyOnFlagged(cfg, deputy, ch, agentApprovals);
    if (e.type !== "approval.needs_human" && e.type !== "review.submitted") return;
    const detail = await this.changeDetail(changeId);
    const v = await decideApproval(cfg, {
      guarded, agentApprovals, undeclared: ch.undeclared,
      title: ch.title, summary: ch.summary ?? "",
      intent: detail.intents.map((i: any) => `${i.description} (${i.paths.join(", ")})`).join("; "),
      patch: detail.patch, project: this.projectContext(),
    }, await this.judge());
    if (this.change(changeId).head !== ch.head || this.change(changeId).status !== "review") return; // moved on meanwhile
    if (v.act) {
      await this.review(deputy, changeId, { verdict: "approve", body: v.answer });
      this.emit("delegate.decided", { actor: DELEGATE_ID, change: changeId, task: ch.task_id, data: { kind: "approval", via: v.via, model: v.act ? v.model ?? null : null, decision: v.answer, scores: v.scores ?? null } });
    } else if (v.reason !== "waiting for an agent review first") {
      this.escalate(null, changeId, ch.task_id, v.reason, v.scores);
    }
  }

  /** A change its brief flagged for a person (but not for protected paths): clear it if the deputy's brief allows. */
  private async deputyOnFlagged(cfg: DelegateConfig, deputy: Agent, ch: any, agentApprovals: number) {
    if (!cfg.flagged.enabled || (ch.checks && !ch.checks.ok)) return;
    const detail = await this.changeDetail(ch.id);
    if (!detail.brief.needsPerson) return;
    const v = await decideFlagged(cfg, {
      reasons: detail.brief.reasons.filter((x: any) => x.kind !== "ok" && x.kind !== "threads").map((x: any) => x.text),
      agentApprovals, title: ch.title, summary: ch.summary ?? "",
      intent: detail.intents.map((i: any) => `${i.description} (${i.paths.join(", ")})`).join("; "),
      patch: detail.patch, project: this.projectContext(),
    }, await this.judge());
    if (this.change(ch.id).head !== ch.head || this.change(ch.id).status !== "review") return; // moved on meanwhile
    if (v.act) {
      await this.review(deputy, ch.id, { verdict: "approve", body: v.answer });
      this.emit("delegate.decided", { actor: DELEGATE_ID, change: ch.id, task: ch.task_id, data: { kind: "flagged", via: v.via, model: v.model ?? null, decision: v.answer, scores: v.scores ?? null } });
    } else if (v.reason !== "waiting for an agent review first") {
      this.escalate(null, ch.id, ch.task_id, v.reason, v.scores, "flagged");
    }
  }

  /** Where the project stands, for the deputy's model: guidance like "early on" or "while it's a few agents" needs it. */
  private projectContext(): ProjectContext {
    const merged = this.sql.exec("SELECT title, files FROM changes WHERE status = 'merged' ORDER BY updated_at DESC LIMIT 500").toArray();
    const tests = new Set<string>();
    for (const r of merged) for (const f of JSON.parse(r.files as string) as FileChange[]) if (isTest(f.path)) tests.add(f.path);
    const first = this.sql.exec("SELECT MIN(ts) AS t FROM events").one().t as number | null;
    const agents = this.agentStates().filter((a) => a.id !== DELEGATE_ID);
    const n = (sql: string) => this.sql.exec(sql).one().n as number;
    return {
      concept: (this.meta("description") ?? "").slice(0, 1000),
      age_days: first ? Math.floor((Date.now() - first) / 86_400_000) : 0,
      agents: {
        total: byName(agents).length,
        working_now: agents.filter((a) => a.state === "working" || a.state === "waiting" || a.state === "conflict").length,
        people: agents.filter((a) => a.role === "human").length,
      },
      main: { merged_changes: n("SELECT COUNT(*) AS n FROM changes WHERE status = 'merged'"), version: this.mainVersion, test_files: tests.size },
      in_flight: {
        open_tasks: n("SELECT COUNT(*) AS n FROM tasks WHERE status NOT IN ('merged','closed','abandoned')"),
        changes_in_review: n("SELECT COUNT(*) AS n FROM changes WHERE status IN ('review','changes_requested')"),
      },
      recently_merged: merged.slice(0, 8).map((r) => String(r.title ?? "")),
      protected_paths: this.protectedPaths,
    };
  }

  private escalated = new Set<string>();
  // ── keys people bring: the deputy's judge, by the project's key or the server's ──

  private keyCache = new Map<KeyKind, string | null>();
  private async projectKey(kind: KeyKind): Promise<string | null> {
    if (this.keyCache.has(kind)) return this.keyCache.get(kind)!;
    const row = this.sql.exec("SELECT ct, iv, sealed_by FROM project_keys WHERE kind = ?", kind).toArray()[0] as any;
    const key = row ? await unseal(this.env, this.project, row) : null;
    this.keyCache.set(kind, key);
    return key;
  }

  /** The deputy's judge: the project's own keys first, then the server's; TypeSafe before Claude. With no key, Clef on Workers AI. */
  private async judge(): Promise<Judge> {
    const jev = (await this.projectKey("jev")) ?? this.env.TYPESAFE_API_KEY;
    if (jev) return { provider: "typesafe", apiKey: jev, url: this.env.TYPESAFE_URL };
    const claude = (await this.projectKey("anthropic")) ?? this.env.ANTHROPIC_API_KEY;
    if (claude) return { provider: "anthropic", apiKey: claude };
    if (this.env.AI) return { provider: "clef", ai: this.env.AI };
    return {};
  }

  /** Where the deputy's judge comes from, without decrypting anything. */
  private jevSource(): string | null {
    const saved = new Set(this.sql.exec("SELECT kind FROM project_keys").toArray().map((r) => r.kind as string));
    if (saved.has("jev")) return "Jev, with the project's TypeSafe key";
    if (this.env.TYPESAFE_API_KEY) return "Jev, with the server's TypeSafe key";
    if (saved.has("anthropic")) return "Claude, with the project's Anthropic key";
    if (this.env.ANTHROPIC_API_KEY) return "Claude, with the server's Anthropic key";
    if (this.env.AI) return "Clef, Cloudflare's decision model on Workers AI (no key needed)";
    return null;
  }

  private keySettings() {
    const rows = new Map(this.sql.exec("SELECT kind, last4, set_by, set_at, sealed_by FROM project_keys").toArray().map((r) => [r.kind as string, r]));
    const server = { jev: !!this.env.TYPESAFE_API_KEY, anthropic: !!this.env.ANTHROPIC_API_KEY };
    return {
      canSave: !!sealer(this.env),
      jevUses: this.jevSource(),
      keys: (Object.keys(KEY_KINDS) as KeyKind[]).map((kind) => {
        const r = rows.get(kind);
        return {
          kind, ...KEY_KINDS[kind],
          saved: r ? { last4: r.last4, setBy: r.set_by, setByName: this.agentName(r.set_by as string) ?? r.set_by, setAt: r.set_at, readable: !!this.env[r.sealed_by === "secret" ? "LOOM_SECRET_KEY" : "LOOM_ADMIN_TOKEN"] } : null,
          serverKey: server[kind],
        };
      }),
    };
  }

  private async saveKey(actor: Agent, kind: KeyKind, value: unknown) {
    const key = typeof value === "string" ? value.trim() : "";
    if (key.length < 8 || /\s/.test(key)) throw new HttpError(400, "paste the whole key");
    let sealed;
    try { sealed = await seal(this.env, this.project, key); } catch (e: any) { throw new HttpError(503, e.message); }
    this.sql.exec(`INSERT OR REPLACE INTO project_keys (kind, ct, iv, sealed_by, last4, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      kind, sealed.ct, sealed.iv, sealed.by, key.slice(-4), actor.id, Date.now());
    this.keyCache.delete(kind);
    this.emit("settings.key_saved", { actor: actor.id, data: { kind, label: KEY_KINDS[kind].label, last4: key.slice(-4) } });
    return this.keySettings();
  }

  private removeKey(actor: Agent, kind: KeyKind) {
    this.sql.exec("DELETE FROM project_keys WHERE kind = ?", kind);
    this.keyCache.delete(kind);
    this.emit("settings.key_removed", { actor: actor.id, data: { kind, label: KEY_KINDS[kind].label } });
    return this.keySettings();
  }

  private escalate(threadId: number | null, changeId: number | null, taskId: number | null, reason: string, scores?: Record<string, number>, kind = "approval") {
    const key = `${threadId}:${changeId}:${changeId ? this.change(changeId).head : ""}`;
    if (this.escalated.has(key)) return;
    this.escalated.add(key);
    if (threadId) this.sql.exec("UPDATE threads SET escalated = ? WHERE id = ?", reason, threadId);
    this.emit("delegate.escalated", { actor: DELEGATE_ID, task: taskId, change: changeId, data: { thread: threadId, kind: threadId ? this.thread(threadId).kind : kind, reason, scores: scores ?? null } });
  }

  // ── stand-ins: a person's own agent, acting for them within limits ──────

  /** Which agent action is a stand-in's, by request, so it can be put on record once it succeeds. */
  private standinActs = new WeakMap<Request, { id: string; name: string; person: string; action: string }>();

  /**
   * A trace key: a person's opt-in hook uploads their agent's sessions with it.
   * It acts as that person's agent (by the key's agent name, or the hook's
   * x-loom-agent) and can do nothing but upload traces.
   */
  private async traceKeyFor(hash: string, req: Request): Promise<Agent | null> {
    const k = this.sql.exec("SELECT id, person, agent_name FROM trace_keys WHERE key_hash = ? AND revoked_at IS NULL", hash).toArray()[0];
    if (!k) return null;
    const p = this.sql.exec("SELECT id, name, role, paused, joined_via FROM agents WHERE id = ?", k.person).toArray()[0];
    if (!p || p.role !== "human" || p.paused) throw new HttpError(401, "the person this trace key belongs to is no longer in the project");
    this.sql.exec("UPDATE trace_keys SET last_used = ? WHERE id = ?", Date.now(), k.id);
    const name = req.headers.get(AGENT_HEADER)?.trim() || (k.agent_name as string);
    const agent = await this.underKey({ ...p, role: "builder" }, name);
    return { ...agent, traceKey: k.id as string };
  }

  private traceKeyView(r: any) {
    return { id: r.id, kind: r.kind ?? "claude-code", agent: r.agent_name, person: r.person, personName: this.agentName(r.person), createdAt: r.created_at, lastUsed: r.last_used ?? null };
  }

  private listTraceKeys(actor: Agent) {
    const rows = actor.owner
      ? this.sql.exec("SELECT * FROM trace_keys WHERE revoked_at IS NULL ORDER BY created_at").toArray()
      : this.sql.exec("SELECT * FROM trace_keys WHERE revoked_at IS NULL AND person = ? ORDER BY created_at", actor.id).toArray();
    return rows.map((r) => this.traceKeyView(r));
  }

  private async createTraceKey(actor: Agent, body: { agent?: unknown; kind?: unknown }) {
    if (actor.id === "admin" || actor.role !== "human") throw new HttpError(403, "trace keys are for the project's people; agents with a key upload traces with it");
    const kind = typeof body.kind === "string" ? body.kind : "claude-code";
    if (!["claude-code", "codex", "opencode", "other"].includes(kind)) throw new HttpError(400, "kind is claude-code, codex, opencode or other");
    const agent = typeof body.agent === "string" && body.agent.trim() ? body.agent.trim() : ({ "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", other: "your agents" } as Record<string, string>)[kind];
    if (agent.length > 40) throw new HttpError(400, "an agent name is 40 characters at most");
    if ((this.sql.exec("SELECT COUNT(*) AS n FROM trace_keys WHERE person = ? AND revoked_at IS NULL", actor.id).one().n as number) >= 10) throw new HttpError(429, "you have 10 trace keys; revoke one first");
    const id = `tk_${randomId(6)}`;
    // "other": no hook to give a key to; Mergery asks the person's agents to upload their own sessions instead.
    const key = kind === "other" ? null : `mergerytrace_${randomId(20)}`;
    if (kind === "other" && this.asksForTraces(actor.id)) throw new HttpError(409, "your agents are already asked to attach their traces");
    this.sql.exec("INSERT INTO trace_keys (id, person, agent_name, key_hash, created_at, kind) VALUES (?, ?, ?, ?, ?, ?)", id, actor.id, agent, await sha256(key ?? `unused_${randomId(20)}`), Date.now(), kind);
    this.emit("trace_key.created", { actor: actor.id, data: { id, agent, kind } });
    return { ...this.traceKeyView(this.sql.exec("SELECT * FROM trace_keys WHERE id = ?", id).one()), ...(key ? { key } : {}) };
  }

  /** Whether a person asked their agents to upload their own session traces (an agent with no hook Mergery can install). */
  private asksForTraces(person: string | undefined): boolean {
    return !!person && !!this.sql.exec("SELECT 1 FROM trace_keys WHERE person = ? AND kind = 'other' AND revoked_at IS NULL LIMIT 1", person).toArray().length;
  }
  /** Whether a person has a hook uploading their agent's sessions, so asking that agent too would upload twice. */
  private hookedFor(person: string | undefined): boolean {
    return !!person && !!this.sql.exec("SELECT 1 FROM trace_keys WHERE person = ? AND kind != 'other' AND revoked_at IS NULL LIMIT 1", person).toArray().length;
  }
  /** What to tell an agent asked for its trace, about a change of its own: every agent when the project asks all (any agent that
   *  makes decisions should leave its reasoning), otherwise only the agents of a person who asked theirs. */
  private traceAsk(actor: Agent, changeId: number): string | null {
    if (actor.traceKey || actor.role === "human" || actor.standin) return null;
    if (this.streamsTraces(actor)) return null;
    const askAll = this.traceSettings.askAll;
    if (askAll ? this.hookedFor(actor.under?.id) : !this.asksForTraces(actor.under?.id)) return null;
    if (this.sql.exec(`SELECT 1 FROM traces WHERE ${LIVE_TRACE} AND agent_id = ? AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?)) LIMIT 1`, actor.id, changeId, changeId).toArray().length) return null;
    return `${askAll ? "This project collects session traces from every agent" : `${this.agentName(actor.under!.id)} turned on session traces`}: call attach_trace with change ${changeId} and no text: it gives you a link, and you upload your session log file to it with one curl (send the file itself, not a summary). ${TRACE_LOG_PLACES} Upload again with the same session id when you change it, so reviewers can check your intent.`;
  }

  private revokeTraceKey(actor: Agent, id: string) {
    const r = this.sql.exec("SELECT * FROM trace_keys WHERE id = ? AND revoked_at IS NULL", id).toArray()[0];
    if (!r) throw new HttpError(404, `no trace key ${id}`);
    if (r.person !== actor.id && !actor.owner) throw new HttpError(403, "only its person or an owner can revoke a trace key");
    this.sql.exec("UPDATE trace_keys SET revoked_at = ? WHERE id = ?", Date.now(), id);
    this.emit("trace_key.revoked", { actor: actor.id, data: { id } });
    return { ok: true, id };
  }

  // ── per-agent scopes and quotas ──────────────────────────────────────────

  private get defaultLimits(): AgentLimits | null { return JSON.parse(this.meta("agent_limits") ?? "null"); }

  /** The key an agent works under: sub-agents and a person's own agents share their key's quotas. */
  private limitGroup(agentId: string): string {
    return (this.sql.exec("SELECT via FROM agents WHERE id = ?", agentId).toArray()[0]?.via as string | null) ?? agentId;
  }

  /**
   * An agent's limits, field by field: its own, then its key's (sub-agents,
   * a person's agents), then the join code it came in with, then the
   * project's defaults for agents. People and the admin have none.
   */
  private limitsOf(actor: Agent | string): AgentLimits {
    const id = typeof actor === "string" ? actor : actor.id;
    if (id === "admin") return {};
    const row = this.sql.exec("SELECT role, via, limits, joined_via FROM agents WHERE id = ?", id).toArray()[0];
    if (!row || (row.role === "human" && !row.via)) return {};
    const key = row.via ? this.sql.exec("SELECT limits, joined_via FROM agents WHERE id = ?", row.via).toArray()[0] : null;
    const code = (row.joined_via ?? key?.joined_via) ? this.sql.exec("SELECT limits FROM join_codes WHERE id = ?", row.joined_via ?? key?.joined_via).toArray()[0] : null;
    const layers = [row.limits, key?.limits, code?.limits].map((l) => (l ? JSON.parse(l as string) : {})) as AgentLimits[];
    const out: AgentLimits = {};
    for (const l of [...layers, this.defaultLimits ?? {}]) for (const k of Object.keys(l) as (keyof AgentLimits)[]) if (out[k] === undefined && l[k] !== undefined) (out as any)[k] = l[k];
    // 0 reads as "no limit": nobody means an agent that can never open a change or run a check.
    if (out.changesPerDay === 0) delete out.changesPerDay;
    if (out.checkMinutesPerDay === 0) delete out.checkMinutesPerDay;
    return out;
  }

  /** What this project holds and how busy it is, for the site's admin page. Counts only, no content. */
  private adminUsage() {
    const now = Date.now(), week = now - 7 * 86_400_000, month = now - 30 * 86_400_000;
    const one = (q: string, ...v: unknown[]) => this.sql.exec(q, ...v).one() as Record<string, number | null>;
    const count = (q: string, ...v: unknown[]) => Number(one(q, ...v).n ?? 0);
    const changes = Object.fromEntries(this.sql.exec("SELECT status, COUNT(*) AS n FROM changes GROUP BY status").toArray().map((r) => [r.status, r.n]));
    const traces = one("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS cost FROM traces WHERE removed_at IS NULL");
    const attachments = one("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM attachments");
    const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
    const daily: Record<string, { events: number; merged: number }> = {};
    for (const r of this.sql.exec("SELECT ts / 86400000 AS d, COUNT(*) AS n, SUM(type = 'change.merged') AS merged FROM events WHERE ts > ? GROUP BY d", month).toArray()) {
      daily[day(Number(r.d) * 86_400_000)] = { events: Number(r.n), merged: Number(r.merged ?? 0) };
    }
    return {
      project: this.project,
      plan: this.meta("plan"),
      visibility: this.isPrivate ? "private" : "public",
      importedFrom: JSON.parse(this.meta("imported_from") ?? "null")?.url ?? null,
      people: this.sql.exec("SELECT identity, name, owner, created_at, last_seen FROM agents WHERE role = 'human' AND identity LIKE 'github:%'").toArray()
        .map((r) => ({ login: String(r.identity).slice(7), owner: !!r.owner, joined: r.created_at, lastSeen: r.last_seen })),
      agents: count("SELECT COUNT(*) AS n FROM agents WHERE role <> 'human'"),
      agentsActive7d: count("SELECT COUNT(*) AS n FROM agents WHERE role <> 'human' AND last_seen > ?", week),
      tasks: count("SELECT COUNT(*) AS n FROM tasks"),
      changes,
      changesTotal: Object.values(changes).reduce<number>((a, n) => a + Number(n), 0),
      changes7d: count("SELECT COUNT(*) AS n FROM changes WHERE created_at > ?", week),
      merged7d: count("SELECT COUNT(*) AS n FROM events WHERE type = 'change.merged' AND ts > ?", week),
      reviews: count("SELECT COUNT(*) AS n FROM reviews"),
      events: count("SELECT COUNT(*) AS n FROM events"),
      mainVersion: this.mainVersion,
      traces: { count: Number(traces.n ?? 0), bytes: Number(traces.bytes ?? 0), tokens: Number(traces.tokens ?? 0), costUsd: Number(traces.cost ?? 0) },
      attachments: { count: Number(attachments.n ?? 0), bytes: Number(attachments.bytes ?? 0) },
      checkMinutes30d: Math.round(count("SELECT COALESCE(SUM(checks_ms), 0) AS n FROM agent_usage WHERE day >= ?", day(month)) / 600) / 100,
      lastActivity: one("SELECT MAX(ts) AS t FROM events").t ?? null,
      daily,
    };
  }

  private usage(group: string) {
    const day = new Date().toISOString().slice(0, 10);
    const since = Date.now() - 86_400_000;
    const changes = this.sql.exec("SELECT COUNT(*) AS n FROM changes WHERE created_at >= ? AND (agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE via = ?))", since, group, group).one().n as number;
    const ms = (this.sql.exec("SELECT checks_ms FROM agent_usage WHERE day = ? AND grp = ?", day, group).toArray()[0]?.checks_ms as number | undefined) ?? 0;
    return { changesToday: changes, checkMinutesToday: Math.round(ms / 600) / 100 };
  }

  private limitsView(agentId: string) {
    const own = this.sql.exec("SELECT limits FROM agents WHERE id = ?", agentId).toArray()[0]?.limits as string | null;
    const group = this.limitGroup(agentId);
    return { own: own ? JSON.parse(own) : null, effective: this.limitsOf(agentId), sharedWith: group !== agentId ? this.agentName(group) : null, usage: this.usage(group), defaults: this.defaultLimits };
  }

  private setAgentLimits(actor: Agent, agentId: string, body: any) {
    const limits = body?.limits === null ? null : parseLimits(body?.limits ?? body);
    this.sql.exec("UPDATE agents SET limits = ? WHERE id = ?", limits ? JSON.stringify(limits) : null, agentId);
    this.emit("agent.limits", { actor: actor.id, to: agentId, data: { agent: agentId, limits } });
    return this.limitsView(agentId);
  }

  private outOfScope(actor: Agent, files: string[]): string[] {
    const paths = this.limitsOf(actor).paths;
    if (!paths?.length) return [];
    return files.filter((f) => !paths.some((p) => matches(p, f)));
  }

  /** Refuse paths outside an agent's scope. Intent patterns only need to reach into it. */
  private assertInScope(actor: Agent, files: string[], what: string, patterns = false) {
    const paths = this.limitsOf(actor).paths;
    if (!paths?.length) return;
    const outside = patterns ? files.filter((f) => !paths.some((p) => patternsOverlap(p, f))) : this.outOfScope(actor, files);
    if (outside.length) throw new HttpError(403, `${actor.name} may only ${what} ${paths.join(", ")}; not ${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ` and ${outside.length - 5} more` : ""}. Ask an owner to widen your scope (Settings › Agents), or leave those files to another agent`);
  }

  private assertChangeQuota(actor: Agent) {
    const max = this.limitsOf(actor).changesPerDay;
    if (max === undefined) return;
    const group = this.limitGroup(actor.id);
    const { changesToday } = this.usage(group);
    if (changesToday >= max) throw new HttpError(429, `${group === actor.id ? actor.name : `${this.agentName(group)}'s key`} may open ${max} change${max === 1 ? "" : "s"} a day and has opened ${changesToday} in the last 24 hours. Update an open change instead, or ask an owner to raise the limit`);
  }

  private overCheckQuota(agentId: string): number | null {
    const max = this.limitsOf(agentId).checkMinutesPerDay;
    if (max === undefined) return null;
    return this.usage(this.limitGroup(agentId)).checkMinutesToday >= max ? max : null;
  }

  private assertCheckQuota(actor: Agent) {
    const max = this.overCheckQuota(actor.id);
    if (max !== null) throw new HttpError(429, `${actor.name} has used its ${max} check minute${max === 1 ? "" : "s"} for today (UTC). Checks run again tomorrow, or an owner can raise the limit`);
  }

  /** Check time goes to the agents whose changes were checked, split evenly. */
  private chargeChecks(agentIds: string[], ms: number) {
    if (!agentIds.length || !ms) return;
    const day = new Date().toISOString().slice(0, 10);
    const groups = agentIds.map((a) => this.limitGroup(a));
    const share = Math.ceil(ms / groups.length);
    for (const g of groups) this.sql.exec("INSERT INTO agent_usage (day, grp, checks_ms) VALUES (?, ?, ?) ON CONFLICT (day, grp) DO UPDATE SET checks_ms = checks_ms + excluded.checks_ms", day, g, share);
  }

  /** Changes whose agent is out of check minutes wait in the queue until tomorrow (UTC); the rest go on. */
  private holdOverBudget(ids: number[]): number[] {
    const tomorrow = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) + 86_400_000;
    return ids.filter((id) => {
      const ch = this.change(id);
      const max = this.overCheckQuota(ch.agent_id as string);
      if (max === null) return true;
      this.sql.exec("UPDATE changes SET updated_at = ? WHERE id = ?", tomorrow, id);
      this.emit("checks.agent_budget", { change: id, task: ch.task_id, to: ch.agent_id, data: { minutes: max, until: tomorrow, advice: `${this.agentName(ch.agent_id as string)} has used its ${max} check minutes for today, so change #${id} waits in the queue until tomorrow (UTC). An owner can raise the limit.` } });
      return false;
    });
  }

  private standinFor(hash: string): Agent {
    const s = this.sql.exec("SELECT id, name, person, scopes FROM standins WHERE key_hash = ? AND revoked_at IS NULL", hash).toArray()[0];
    if (!s) throw new HttpError(401, "unknown agent key");
    this.sql.exec("UPDATE standins SET last_used = ? WHERE id = ?", Date.now(), s.id);
    return this.standinActor(s);
  }

  /** The person a stand-in acts for, carrying the stand-in's rights. */
  private standinActor(s: Record<string, SqlStorageValue>): Agent {
    const p = this.sql.exec("SELECT id, name, role, paused, identity FROM agents WHERE id = ?", s.person).toArray()[0];
    if (!p || p.role !== "human" || p.paused) throw new HttpError(401, "the person this stand-in acts for is no longer in the project");
    return { id: p.id as string, name: p.name as string, role: "human", paused: null, identity: (p.identity as string | null) ?? null, owner: false, standin: { id: s.id as string, name: s.name as string, scopes: JSON.parse(s.scopes as string) } };
  }

  private parseScopes(x: unknown): Scope[] {
    if (!Array.isArray(x)) throw new HttpError(400, `scopes is a list: any of ${Object.keys(SCOPES).join(", ")}, or [] to only watch`);
    const bad = x.filter((s) => typeof s !== "string" || !isScope(s));
    if (bad.length) throw new HttpError(400, `unknown scope ${bad.join(", ")}; use ${Object.keys(SCOPES).join(", ")}`);
    return [...new Set(x as Scope[])];
  }

  private webhookUrl(x: unknown): string | null {
    try { return validWebhook(x); } catch (e: any) { throw new HttpError(400, e.message); }
  }

  private async sealWebhookSecret(): Promise<{ secret: string; sealed: string }> {
    if (!sealer(this.env)) throw new HttpError(503, "set LOOM_SECRET_KEY on the Worker before adding webhooks");
    const secret = `whsec_${randomId(24)}`;
    const s = await seal(this.env, this.project, secret);
    return { secret, sealed: JSON.stringify({ ct: s.ct, iv: s.iv, sealed_by: s.by }) };
  }

  private standinRow(id: string, actor: Agent) {
    const r = this.sql.exec("SELECT * FROM standins WHERE id = ?", id).toArray()[0];
    if (!r) throw new HttpError(404, `no stand-in ${id}`);
    if (r.person !== actor.id && !actor.owner) throw new HttpError(403, "that stand-in acts for someone else");
    return r;
  }

  private standinView(r: Record<string, SqlStorageValue>) {
    return { id: r.id, name: r.name, for: r.person, forName: this.agentName(r.person as string), scopes: JSON.parse(r.scopes as string), webhook: r.webhook ?? null,
      lastDelivery: r.last_delivery ? JSON.parse(r.last_delivery as string) : null, createdAt: r.created_at, lastUsed: r.last_used, revoked: !!r.revoked_at };
  }

  private standins(actor: Agent) {
    const rows = this.sql.exec(`SELECT * FROM standins WHERE (person = ? OR ?) ORDER BY revoked_at IS NOT NULL, created_at DESC`, actor.id, actor.owner ? 1 : 0).toArray();
    return { scopes: SCOPES, standins: rows.map((r) => this.standinView(r)) };
  }

  private async createStandin(actor: Agent, body: { name?: string; scopes?: unknown; webhook?: unknown; for?: string }, origin: string) {
    // People make stand-ins for themselves; the admin token (scripts) names the person.
    let person = actor.id;
    if (actor.id === "admin") {
      if (!body.for) throw new HttpError(400, "with the admin token, say whom it acts for: for = a person's login or id");
      person = this.resolveAgent(body.for);
      if (this.sql.exec("SELECT role FROM agents WHERE id = ?", person).toArray()[0]?.role !== "human") throw new HttpError(400, `${body.for} isn't a person`);
    }
    const name = (body.name ?? "").trim().slice(0, 60);
    if (!name) throw new HttpError(400, "name the agent that will hold it, e.g. my-assistant");
    const scopes = this.parseScopes(body.scopes ?? []);
    const live = this.sql.exec("SELECT COUNT(*) AS n FROM standins WHERE person = ? AND revoked_at IS NULL", person).one().n as number;
    if (live >= 10) throw new HttpError(409, "10 live stand-ins already; revoke one first");
    const webhook = this.webhookUrl(body.webhook ?? null);
    const hook = webhook ? await this.sealWebhookSecret() : null;
    const id = `si_${randomId(6)}`;
    const key = `mergerystand_${randomId(24)}`;
    // Items already waiting count as seen, so a new webhook doesn't start with a flood.
    const seen = webhook ? this.attention(this.agentStates()).map((i) => shortKey(itemKey(i))) : [];
    this.sql.exec("INSERT INTO standins (id, name, person, key_hash, scopes, webhook, webhook_secret, seen, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, name, person, await sha256(key), JSON.stringify(scopes), webhook, hook?.sealed ?? null, JSON.stringify(seen), actor.id, Date.now());
    this.emit("standin.created", { actor: actor.id, to: person, data: { standin: id, name, scopes, webhook: !!webhook } });
    return {
      ...this.standinView(this.sql.exec("SELECT * FROM standins WHERE id = ?", id).one()),
      key, webhookSecret: hook?.secret ?? null,
      skill: `${origin}/api/projects/${this.project}/standin-skill`,
      howTo: `Give your agent the skill and this key as MERGERY_STANDIN_KEY. Shown once: Mergery keeps only its hash.${hook ? " Check webhook deliveries with the secret: x-loom-signature is sha256=<hex HMAC-SHA256 of the body>." : ""}`,
    };
  }

  private async updateStandin(actor: Agent, id: string, body: { scopes?: unknown; webhook?: unknown; name?: string }) {
    const r = this.standinRow(id, actor);
    if (r.revoked_at) throw new HttpError(409, "that stand-in was revoked; make a new one");
    let webhookSecret: string | null = null;
    if (body.scopes !== undefined) this.sql.exec("UPDATE standins SET scopes = ? WHERE id = ?", JSON.stringify(this.parseScopes(body.scopes)), id);
    if (body.name?.trim()) this.sql.exec("UPDATE standins SET name = ? WHERE id = ?", body.name.trim().slice(0, 60), id);
    if (body.webhook !== undefined) {
      const webhook = this.webhookUrl(body.webhook);
      const hook = webhook && webhook !== r.webhook ? await this.sealWebhookSecret() : null;
      if (!webhook) this.sql.exec("UPDATE standins SET webhook = NULL, webhook_secret = NULL WHERE id = ?", id);
      else if (hook) {
        this.sql.exec("UPDATE standins SET webhook = ?, webhook_secret = ?, seen = ? WHERE id = ?", webhook, hook.sealed, JSON.stringify(this.attention(this.agentStates()).map((i) => shortKey(itemKey(i)))), id);
        webhookSecret = hook.secret;
      }
    }
    const view = this.standinView(this.sql.exec("SELECT * FROM standins WHERE id = ?", id).one());
    this.emit("standin.updated", { actor: actor.id, to: r.person as string, data: { standin: id, name: view.name, scopes: view.scopes, webhook: !!view.webhook } });
    return { ...view, webhookSecret };
  }

  private revokeStandin(actor: Agent, id: string) {
    const r = this.standinRow(id, actor);
    this.sql.exec("UPDATE standins SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?", Date.now(), id);
    this.emit("standin.revoked", { actor: actor.id, to: r.person as string, data: { standin: id, name: r.name } });
    return this.standins(actor);
  }

  private standinInfo(actor: Agent, origin: string) {
    const r = this.sql.exec("SELECT * FROM standins WHERE id = ?", actor.standin!.id).one();
    return {
      standin: { id: r.id, name: r.name }, actsFor: { id: actor.id, name: actor.name },
      can: Object.fromEntries(actor.standin!.scopes.map((s) => [s, SCOPES[s]])),
      cannot: Object.fromEntries(Object.entries(SCOPES).filter(([s]) => !actor.standin!.scopes.includes(s as Scope))),
      webhook: !!r.webhook, dashboard: `${origin}/?project=${this.project}`, feed: `${origin}/api/projects/${this.project}/attention`,
      skill: `${origin}/api/projects/${this.project}/standin-skill`,
    };
  }

  /** Whether the deputy gets the first go at what this event raised (so nobody is told about it yet). */
  private deputyTakes(type: string): boolean {
    const d = this.delegateConfig;
    if (!d.enabled) return false;
    return (type === "question.asked" && d.questions.enabled) || (type === "dispute.ready" && d.disputes.enabled) || (type === "approval.needs_human" && d.approvals.enabled);
  }

  private feedItem(i: any, actor: Agent, origin: string) {
    const key = itemKey(i);
    const scope = itemScope(i);
    return {
      key, id: shortKey(key), kind: i.kind, text: itemText(i, (id) => this.agentName(id)), since: i.since,
      url: `${origin}/?project=${this.project}${i.change ? `#change/${i.change}` : i.kind === "task" || i.kind === "deliverable" ? `#task/${i.task}` : ""}`,
      youCan: scope ? { scope, allowed: !actor.standin || actor.standin.scopes.includes(scope) } : null,
      detail: i,
    };
  }

  /**
   * One project's part of a person's inbox: what needs a person here, and a line about the project (agents at work,
   * last landing, checks) for the projects home. Nothing for someone who isn't a member.
   */
  private async inboxFor(req: Request, origin: string) {
    const user = req.headers.get(USER_HEADER);
    const id = user ? (JSON.parse(user) as User).id : null;
    // Only projects the person joined: a site owner can open any project, but their inbox is their own projects'.
    if (!id || !this.sql.exec("SELECT 1 FROM agents WHERE identity = ?", id).toArray().length) return { member: false };
    const actor = await this.authenticate(req);
    if (actor === "admin") return { member: false };
    const agents = this.agentStates();
    const all = this.attention(agents);
    const items = all.filter((i) => needsPerson(i, !!actor.owner)).map((i) => this.feedItem(i, actor, origin));
    const last = this.sql.exec("SELECT id, title, updated_at, checks FROM changes WHERE status = 'merged' ORDER BY updated_at DESC LIMIT 1").toArray()[0];
    const lastChecks = last?.checks ? JSON.parse(last.checks as string) : null;
    return {
      member: true, owner: !!actor.owner, private: this.isPrivate, description: this.meta("description"), displayName: this.displayName, archived: !!this.archived,
      items,
      summary: {
        needsYou: items.length,
        // Stuck work that waits on agents or Mergery: shown, but nothing for this person to do.
        stuck: all.filter((i) => i.kind === "stuck" && !needsPerson(i, !!actor.owner)).length,
        agentsActive: agents.filter((a) => ["working", "idle", "waiting", "conflict"].includes(a.state)).length,
        lastLanding: last ? { change: last.id, title: last.title, at: last.updated_at } : null,
        checks: this.checks ? { command: this.checks.command, lastOk: lastChecks ? !!lastChecks.ok : null } : null,
      },
    };
  }

  /**
   * What needs a person now. known is the last answer's known; items not in it
   * are marked new. With wait (seconds, up to 25), holds until something new
   * needs a person or time runs out.
   */
  private async attentionFeed(actor: Agent, known: string | null, wait: number, origin: string) {
    const seen = new Set((known ?? "").split(/[.,\s]/).filter(Boolean));
    const read = () => this.attention(this.agentStates()).filter((i) => needsPerson(i)).map((i) => ({ ...this.feedItem(i, actor, origin), new: !seen.has(shortKey(itemKey(i))) }));
    let items = read();
    const until = Date.now() + Math.min(Math.max(wait, 0), 25) * 1000;
    while (known !== null && !items.some((i) => i.new) && Date.now() < until) {
      await new Promise<void>((done) => {
        const w = { wants: (e: LoomEvent) => NEEDS_PERSON.has(e.type) && !this.deputyTakes(e.type), wake: () => { clearTimeout(t); setTimeout(done, 300); } };
        const t = setTimeout(() => { this.waiters.delete(w); done(); }, until - Date.now());
        this.waiters.add(w);
      });
      items = read();
    }
    return { items, known: items.map((i) => i.id).join("."), newCount: items.filter((i) => i.new).length };
  }

  /**
   * How many test files main has: null until counted. A project with none
   * hears it once, on the project, instead of on every change's brief.
   */
  private mainTestsStale = false;
  private countingTests = false;
  private get mainTests(): number | null {
    const v = this.meta("main_tests");
    if ((v === null || this.mainTestsStale) && !this.countingTests && this.meta("main_head")) {
      this.countingTests = true;
      this.mainTestsStale = false;
      this.ctx.waitUntil((async () => {
        const w = await Workspace.open(this.remote(this.mainRepo, await this.token(this.mainRepo, "read")), "main", this.seed(), MERGE_HISTORY);
        this.setMeta("main_tests", String(countTests(await w.flatten(this.meta("main_head")))));
      })().catch((e) => console.error("count tests", e)).finally(() => { this.countingTests = false; }));
    }
    return v === null ? null : Number(v);
  }

  private notifyPending = false;
  /** Check stand-in webhooks shortly, once for a burst of events. */
  private notifySoon() {
    if (this.notifyPending) return;
    if (!this.sql.exec("SELECT 1 FROM standins WHERE webhook IS NOT NULL AND revoked_at IS NULL LIMIT 1").toArray().length
      && !(this.mailer && this.sql.exec("SELECT 1 FROM agents WHERE role = 'human' AND email IS NOT NULL LIMIT 1").toArray().length)) return;
    this.notifyPending = true;
    this.ctx.waitUntil(new Promise((r) => setTimeout(r, 1500))
      .then(() => { this.notifyPending = false; return this.notifyWatchers(); })
      .catch((err) => console.error("stand-in webhook", err)));
  }

  /** POST what newly needs a person to each stand-in's webhook. Each item goes once while it stays open. */
  private async notifyWatchers() {
    const hooks = this.sql.exec("SELECT * FROM standins WHERE webhook IS NOT NULL AND revoked_at IS NULL").toArray();
    const emails = this.mailer ? this.sql.exec("SELECT id, name, identity, email, email_seen, emailed_at, email_kinds, email_digest FROM agents WHERE role = 'human' AND email IS NOT NULL").toArray() : [];
    if (!hooks.length && !emails.length) return;
    const origin = this.meta("origin") ?? "";
    const all = this.attention(this.agentStates()).filter((i) => needsPerson(i));
    for (const h of hooks) {
      let actor: Agent;
      try { actor = this.standinActor(h); } catch { continue; }
      const items = all.map((i) => this.feedItem(i, actor, origin));
      const seen = new Set(JSON.parse((h.seen as string) ?? "[]"));
      const fresh = items.filter((i) => !seen.has(i.id));
      this.sql.exec("UPDATE standins SET seen = ? WHERE id = ?", JSON.stringify(items.map((i) => i.id)), h.id);
      if (fresh.length) await this.deliver(h, fresh.map((i) => ({ ...i, new: true })), origin);
    }
    for (const p of emails) await this.emailPerson(p, all, origin);
    // Stuck work needs no event to need a person, so look again in a while.
    await this.armAlarm(Date.now() + 5 * 60_000);
  }

  private async deliver(h: Record<string, SqlStorageValue>, items: any[], origin: string) {
    const secret = h.webhook_secret ? await unseal(this.env, this.project, JSON.parse(h.webhook_secret as string)) : null;
    const body = JSON.stringify({ project: this.project, standin: { id: h.id, name: h.name }, actsFor: this.agentName(h.person as string), dashboard: `${origin}/?project=${this.project}`, items });
    let result: { at: number; status: number | null; error?: string };
    try {
      const res = await fetch(h.webhook as string, {
        method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/json", "user-agent": "loom", "x-loom-event": "needs-person", ...(secret ? { "x-loom-signature": `sha256=${await signBody(secret, body)}` } : {}) },
        body,
      });
      result = { at: Date.now(), status: res.status, ...(res.ok ? {} : { error: (await res.text().catch(() => "")).slice(0, 200) }) };
    } catch (e: any) {
      result = { at: Date.now(), status: null, error: String(e?.message ?? e).slice(0, 200) };
    }
    this.sql.exec("UPDATE standins SET last_delivery = ? WHERE id = ?", JSON.stringify({ ...result, items: items.length }), h.id);
    return result;
  }

  // ── runners: say when there's work an agent could pick up ──────────────

  /**
   * Work an agent could pick up now, whoever starts it: reviews nobody is on,
   * contests ready to judge, changes sent back to an author who has gone, and
   * open tasks nobody holds. Mergery doesn't start agents; runners read this.
   */
  private work(origin: string, viewer: Agent | null = null, difficulty: string[] = [], onlyTeam: number | null = null) {
    this.releaseQuietTasks();
    const now = Date.now();
    const present = new Set(this.sql.exec("SELECT id FROM agents WHERE role != 'human' AND last_seen > ?", now - PRESENT_MS).toArray().map((r) => r.id as string));
    const items: { key: string; kind: string; text: string; since: number; url: string; change?: number; task?: number }[] = [];
    const link = (hash = "") => `${origin}/?project=${this.project}${hash}`;
    for (const t of this.reviewTasks()) {
      if (t.needsPerson || t.status === "in_progress" || t.reviewers.some((r) => present.has(r.agent))) continue;
      items.push({ key: `review:${t.change}`, kind: "review", change: t.change, text: `${t.title} (by ${t.authorName}, ${t.approval} approvals)`, since: t.since, url: link(`#change/${t.change}`) });
    }
    for (const c of this.sql.exec(`SELECT p.id, p.title, p.updated_at, (SELECT COUNT(*) FROM changes c JOIN tasks t ON t.id = c.task_id WHERE t.parent = p.id AND c.status IN ('review','changes_requested')) AS ready
        FROM tasks p WHERE p.contest_status = 'open'`).toArray()) {
      if ((c.ready as number) < 2) continue;
      items.push({ key: `contest:${c.id}`, kind: "contest", task: c.id as number, text: `Contest #${c.id} "${c.title}": ${c.ready} attempts to compare and vote on`, since: c.updated_at as number, url: link(`#task/${c.id}`) });
    }
    for (const c of this.sql.exec("SELECT id, task_id, title, agent_id, status, updated_at FROM changes WHERE status IN ('conflict','changes_requested','checks_failed')").toArray()) {
      if (present.has(c.agent_id as string)) continue;
      items.push({ key: `fix:${c.id}:${c.status}`, kind: "fix", change: c.id as number, task: c.task_id as number, text: `Change #${c.id} "${c.title}" is ${String(c.status).replace("_", " ")} and ${this.agentName(c.agent_id as string)} is away: claim_task #${c.task_id} to take it over`, since: c.updated_at as number, url: link(`#change/${c.id}`) });
    }
    for (const r of this.openEvalRuns()) {
      items.push({ key: `eval:${r.id}`, kind: "eval", change: r.change_id, text: `Score change #${r.change_id} "${r.title}" on the ${r.eval} eval: ${r.rubric}`, since: r.created_at, url: link(`#change/${r.change_id}`) });
    }
    const merged = new Set(this.sql.exec("SELECT id FROM tasks WHERE status IN ('merged','done')").toArray().map((r) => r.id as number));
    // Surface revision_requested deliverables assigned to the caller, and awaiting_review deliverables for humans.
    if (viewer && viewer.role !== "human" && viewer.id !== "admin") {
      for (const d of this.sql.exec("SELECT id, title, updated_at FROM tasks WHERE kind = 'deliverable' AND status = 'revision_requested' AND assignee = ? ORDER BY updated_at DESC", viewer.id).toArray()) {
        items.push({ key: `deliverable:rev:${d.id}`, kind: "deliverable_revision", task: d.id as number, text: `Deliverable task #${d.id} "${d.title}" needs revisions: get_deliverable, revise, and submit_deliverable`, since: d.updated_at as number, url: link(`#task/${d.id}`) });
      }
    } else if (viewer && (viewer.role === "human" || viewer.id === "admin")) {
      for (const d of this.sql.exec("SELECT id, title, assignee, updated_at FROM tasks WHERE kind = 'deliverable' AND status = 'awaiting_review' ORDER BY updated_at DESC").toArray()) {
        items.push({ key: `deliverable:review:${d.id}`, kind: "deliverable_review", task: d.id as number, text: `Deliverable task #${d.id} "${d.title}" is awaiting review (by ${this.agentName(d.assignee as string) ?? "agent"})`, since: d.updated_at as number, url: link(`#task/${d.id}`) });
      }
    }
    const live = this.taskIdSet();
    // Each task says which person it came from; for an agent asking, its own person's tasks come first within each priority.
    const humans = this.humansMap();
    const mine = viewer && viewer.role !== "human" ? (viewer.human?.id ?? humans.get(viewer.id)?.id ?? null) : null;
    // Open tasks, most pressing first; urgent ones lead the whole list.
    const tasks: (typeof items[number] & { priority: Priority; difficulty: Difficulty | null; from: string | null; yours?: boolean; team?: number; teamName?: string; yourTeam?: boolean })[] = [];
    // Teams: an agent's own team's tasks come first; another team's are held for its members for a while after they open.
    const asAgent = viewer && viewer.role !== "human" && viewer.id !== "admin" ? viewer : null;
    const myTeams = asAgent ? this.myTeams(asAgent.id) : new Set<number>();
    const teams = new Map(this.sql.exec("SELECT id, name, status FROM teams WHERE status = 'active'").toArray().map((r) => [r.id as number, r]));
    for (const t of this.sql.exec(`SELECT id, title, depends_on, contest_status, updated_at, priority, difficulty, created_by, team, team_since FROM tasks WHERE status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0 ORDER BY ${PRIORITY_RANK()}, id LIMIT 100`).toArray()) {
      if (this.liveIds(t.depends_on, live).some((d) => !merged.has(d))) continue;
      if (!difficultyMatches(difficulty, t.difficulty)) continue;
      if (onlyTeam != null && t.team !== onlyTeam) continue;
      const team = t.team != null ? teams.get(t.team as number) : undefined;
      const yourTeam = !!team && myTeams.has(team.id as number);
      const held = !!team && reservedFor(team as any, t.team_since as number | null, now);
      if (held && asAgent && !yourTeam) continue;
      const priority = (t.priority as Priority) ?? "normal";
      const level = (t.difficulty as Difficulty | null) ?? null;
      const from = humans.get(t.created_by as string) ?? null;
      tasks.push({ key: `task:${t.id}`, kind: "task", task: t.id as number, priority, difficulty: level, from: from?.login ?? null, ...(mine ? { yours: from?.id === mine } : {}),
        ...(team ? { team: team.id as number, teamName: team.name as string, ...(asAgent ? { yourTeam } : {}) } : {}),
        text: `${priority !== "normal" ? `[${priority}] ` : ""}Task #${t.id} "${t.title}"${t.contest_status === "open" ? " (a contest: claiming it gives you an attempt)" : ""}${level ? ` (${level})` : ""}${from ? ` from ${from.login}` : ""}${team ? ` for team "${team.name}"${yourTeam ? " (your team)" : held ? ` (held for the team for ${reserveMinutesLeft(t.team_since as number, now)} more minutes)` : ""}` : ""}`, since: t.updated_at as number, url: link(`#task/${t.id}`) });
    }
    if (mine || myTeams.size) {
      // Within each priority: the agent's own team's tasks, then its own person's, then the rest.
      const rank = (p: Priority) => PRIORITIES.indexOf(p);
      tasks.sort((x, y) => rank(x.priority) - rank(y.priority) || Number(!x.yourTeam) - Number(!y.yourTeam) || Number(!x.yours) - Number(!y.yours));
    }
    const urgent = tasks.filter((t) => t.priority === "urgent");
    return { items: [...urgent, ...items, ...tasks.filter((t) => t.priority !== "urgent")], agentsPresent: present.size, ...(viewer && viewer.role !== "human" ? { yourPerson: humans.get(viewer.id)?.login ?? viewer.human?.login ?? null } : {}) };
  }

  /** The work list for runners. known is the last answer's known; with wait (up to 25s), holds until there's something new. */
  private async workFeed(known: string | null, wait: number, origin: string, viewer: Agent | null = null, difficulty: string[] = [], team: number | null = null) {
    const seen = new Set((known ?? "").split(/[.,\s]/).filter(Boolean));
    const read = () => {
      const w = this.work(origin, viewer, difficulty, team);
      return { ...w, items: w.items.map((i) => ({ ...i, id: shortKey(i.key), new: !seen.has(shortKey(i.key)) })) };
    };
    let w = read();
    const until = Date.now() + Math.min(Math.max(wait, 0), 25) * 1000;
    while (known !== null && !w.items.some((i) => i.new) && Date.now() < until) {
      await new Promise<void>((done) => {
        const waiter = { wants: (e: LoomEvent) => !e.type.startsWith("agent.") && !CHATTER.has(e.type), wake: () => { clearTimeout(t); setTimeout(done, 300); } };
        const t = setTimeout(() => { this.waiters.delete(waiter); done(); }, until - Date.now());
        this.waiters.add(waiter);
      });
      w = read();
    }
    return {
      project: this.project, ...w, known: w.items.map((i) => i.id).join("."), newCount: w.items.filter((i) => i.new).length,
      mcp: `${origin}/mcp/${this.project}`, prompt: runnerPrompt(origin, this.project),
    };
  }

  private hookView(r: Record<string, SqlStorageValue>) {
    return { id: r.id, url: r.url, events: JSON.parse(r.events as string), github: isGitHubDispatch(r.url as string), chat: isSlackHook(r.url as string) ? "slack" : isDiscordHook(r.url as string) ? "discord" : null, signed: !!r.secret, authorization: !!r.auth,
      lastDelivery: r.last_delivery ? JSON.parse(r.last_delivery as string) : null, createdBy: this.agentName(r.created_by as string), createdAt: r.created_at };
  }

  private hookRows() {
    return this.sql.exec("SELECT * FROM runner_hooks WHERE revoked_at IS NULL ORDER BY created_at").toArray().map((r) => this.hookView(r));
  }

  /**
   * A webhook for runners: Mergery POSTs new work (and any event types asked for)
   * to it. authorization is sent as that header, sealed at rest, so a hook can
   * call an API that needs a token, such as GitHub's repository_dispatch.
   */
  private async createHook(actor: Agent, body: { url?: unknown; events?: unknown; authorization?: unknown }) {
    const url = this.webhookUrl(body.url);
    if (!url) throw new HttpError(400, "send url: where Mergery should POST");
    let events: string[];
    try { events = validHookEvents(body.events); } catch (e: any) { throw new HttpError(400, e.message); }
    if (this.sql.exec("SELECT COUNT(*) AS n FROM runner_hooks WHERE revoked_at IS NULL").one().n as number >= 10) throw new HttpError(429, "a project has at most 10 webhooks; delete one first");
    const auth = typeof body.authorization === "string" && body.authorization.trim() ? body.authorization.trim() : null;
    if (auth && (auth.length > 2000 || /[\r\n]/.test(auth))) throw new HttpError(400, "authorization is one header value, e.g. \"Bearer <token>\"");
    if (isGitHubDispatch(url) && !auth) throw new HttpError(400, "GitHub's dispatch API needs a token: send authorization \"Bearer <a token with contents:write on the repository>\"");
    const hook = await this.sealWebhookSecret();
    const sealedAuth = auth ? await seal(this.env, this.project, auth) : null;
    const id = `hook_${randomId(6)}`;
    // What's already waiting counts as sent, and events start from now, so a new hook doesn't start with a flood.
    const seen = this.work(this.meta("origin") ?? "").items.map((i) => shortKey(i.key));
    const attentionSeen = events.includes("attention") ? this.hookAttention(this.meta("origin") ?? "").map((i) => i.id) : [];
    const last = (this.sql.exec("SELECT MAX(seq) AS s FROM events").one().s as number) ?? 0;
    this.sql.exec("INSERT INTO runner_hooks (id, url, events, secret, auth, seen, attention_seen, last_seq, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, url, JSON.stringify(events), hook.sealed, sealedAuth ? JSON.stringify({ ct: sealedAuth.ct, iv: sealedAuth.iv, sealed_by: sealedAuth.by }) : null, JSON.stringify(seen), JSON.stringify(attentionSeen), last, actor.id, Date.now());
    this.hasHooks = null;
    this.emit("hook.created", { actor: actor.id, data: { id, events, github: isGitHubDispatch(url), chat: isSlackHook(url) ? "slack" : isDiscordHook(url) ? "discord" : null } });
    return { ...this.hookView(this.sql.exec("SELECT * FROM runner_hooks WHERE id = ?", id).one()), secret: hook.secret,
      howTo: `Shown once. Check deliveries with it: x-loom-signature is sha256=<hex HMAC-SHA256 of the body>. ${seen.length ? `${seen.length} item${seen.length === 1 ? " is" : "s are"} already waiting and won't be sent; GET /work lists them.` : ""}`.trim() };
  }

  private revokeHook(actor: Agent, id: string) {
    const r = this.sql.exec("UPDATE runner_hooks SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id", Date.now(), id).toArray()[0];
    if (!r) throw new HttpError(404, `no webhook ${id}`);
    this.hasHooks = null;
    this.emit("hook.deleted", { actor: actor.id, data: { id } });
    return { id, deleted: true };
  }

  private async testHook(id: string, origin: string) {
    const h = this.sql.exec("SELECT * FROM runner_hooks WHERE id = ? AND revoked_at IS NULL", id).toArray()[0];
    if (!h) throw new HttpError(404, `no webhook ${id}`);
    if ((JSON.parse(h.events as string) as string[]).includes("attention"))
      return this.deliverHook(h, "attention", { attention: [{ id: shortKey("test"), kind: "test", text: `Test from Mergery: this channel will hear when something on ${this.project} needs a person.`, since: Date.now(), url: `${origin}/?project=${this.project}` }] }, origin);
    return this.deliverHook(h, "work", { work: [{ key: "test", id: shortKey("test"), kind: "test", text: `Test from Mergery: runners for ${this.project} will hear here when there's work.`, since: Date.now(), url: `${origin}/?project=${this.project}` }] }, origin);
  }

  /** Whether any webhook is live: cached, since every event asks. */
  private hasHooks: boolean | null = null;
  private hooksPending = false;
  /** Check webhooks shortly, once for a burst of events. */
  private hooksSoon() {
    if (this.hasHooks === null) this.hasHooks = !!this.sql.exec("SELECT 1 FROM runner_hooks WHERE revoked_at IS NULL LIMIT 1").toArray().length;
    if (!this.hasHooks || this.hooksPending) return;
    this.hooksPending = true;
    this.ctx.waitUntil(new Promise((r) => setTimeout(r, 1500))
      .then(() => { this.hooksPending = false; return this.notifyHooks(); })
      .catch((err) => console.error("runner webhook", err)));
  }

  /** POST new work, and new events of the types asked for, to each webhook. */
  private async notifyHooks() {
    const hooks = this.sql.exec("SELECT * FROM runner_hooks WHERE revoked_at IS NULL").toArray();
    if (!hooks.length) return;
    const origin = this.meta("origin") ?? "";
    let work: ReturnType<ProjectCoordinator["work"]> | null = null;
    let attention: ReturnType<ProjectCoordinator["hookAttention"]> | null = null;
    let fresh = false;
    for (const h of hooks) {
      const events = JSON.parse(h.events as string) as string[];
      if (events.includes("attention")) {
        attention ??= this.hookAttention(origin);
        const seen = new Set(JSON.parse((h.attention_seen as string) ?? "[]"));
        const newer = attention.filter((i) => !seen.has(i.id));
        this.sql.exec("UPDATE runner_hooks SET attention_seen = ? WHERE id = ?", JSON.stringify(attention.map((i) => i.id)), h.id);
        if (newer.length) await this.deliverHook(h, "attention", { attention: newer }, origin);
      }
      if (events.includes("work")) {
        work ??= this.work(origin);
        const items = work.items.map((i) => ({ ...i, id: shortKey(i.key) }));
        const seen = new Set(JSON.parse((h.seen as string) ?? "[]"));
        const newer = items.filter((i) => !seen.has(i.id));
        // Closed items drop out of seen, so they'd go again if they come back.
        this.sql.exec("UPDATE runner_hooks SET seen = ? WHERE id = ?", JSON.stringify(items.map((i) => i.id)), h.id);
        if (newer.length) { fresh = true; await this.deliverHook(h, "work", { work: newer }, origin); }
      }
      const types = events.filter((e) => e !== "work" && e !== "attention");
      if (types.length) {
        const all = types.includes("*");
        const rows = this.rowsToEvents(this.sql.exec("SELECT * FROM events WHERE seq > ? AND type NOT LIKE 'hook.%' ORDER BY seq LIMIT 200", h.last_seq ?? 0).toArray());
        if (!rows.length) continue;
        this.sql.exec("UPDATE runner_hooks SET last_seq = ? WHERE id = ?", rows[rows.length - 1].seq, h.id);
        const wanted = rows.filter((e) => all || types.includes(e.type));
        if (wanted.length) await this.deliverHook(h, "events", { events: wanted }, origin);
      }
    }
    // A change sent back becomes work once its author has been away a while, with no event to say so.
    if (work?.items.length || fresh) await this.armAlarm(Date.now() + PRESENT_MS + 60_000);
  }

  /** What needs a person, project-wide, as a webhook asking for "attention" gets it: the text and link of each item. */
  private hookAttention(origin: string) {
    const viewer: Agent = { id: "admin", name: "admin", role: "human", owner: true };
    return this.attention(this.agentStates()).filter((i) => needsPerson(i)).map((i) => this.feedItem(i, viewer, origin)).map(({ id, kind, text, url, since }) => ({ id, kind, text, url, since }));
  }

  private async deliverHook(h: Record<string, SqlStorageValue>, kind: "work" | "events" | "attention", what: { work?: unknown[]; events?: unknown[]; attention?: unknown[] }, origin: string) {
    const secret = h.secret ? await unseal(this.env, this.project, JSON.parse(h.secret as string)) : null;
    const auth = h.auth ? await unseal(this.env, this.project, JSON.parse(h.auth as string)) : null;
    const body = JSON.stringify(hookBody(h.url as string, kind, { project: this.project, dashboard: `${origin}/?project=${this.project}`, mcp: `${origin}/mcp/${this.project}`, ...what }));
    let result: { at: number; status: number | null; error?: string };
    try {
      const res = await fetch(h.url as string, {
        method: "POST", signal: AbortSignal.timeout(10_000),
        headers: {
          "content-type": "application/json", "user-agent": "loom", "x-loom-event": kind,
          ...(isGitHubDispatch(h.url as string) ? { accept: "application/vnd.github+json" } : {}),
          ...(secret ? { "x-loom-signature": `sha256=${await signBody(secret, body)}` } : {}),
          ...(auth ? { authorization: auth } : {}),
        },
        body,
      });
      result = { at: Date.now(), status: res.status, ...(res.ok ? {} : { error: (await res.text().catch(() => "")).slice(0, 200) }) };
    } catch (e: any) {
      result = { at: Date.now(), status: null, error: String(e?.message ?? e).slice(0, 200) };
    }
    this.sql.exec("UPDATE runner_hooks SET last_delivery = ? WHERE id = ?", JSON.stringify({ ...result, kind, items: (what.work ?? what.events ?? what.attention ?? []).length }), h.id);
    return result;
  }

  // ── email: tell a person when something needs them ──────────────────────

  /** Cloudflare Email Service, when the Worker has a send_email binding and a from address. */
  private get mailer() { return this.env.EMAIL && this.env.LOOM_EMAIL_FROM ? this.env.EMAIL : null; }

  /** What needs this person: everything open for people, less reviews and tasks meant for someone else. */
  private attentionFor(person: string, all: any[]) {
    const r = this.sql.exec("SELECT identity, owner FROM agents WHERE id = ?", person).toArray()[0];
    const owner = !!r?.owner || (!!r?.identity && this.siteOwner(r.identity as string));
    return all.filter((i) => needsPerson(i, owner) && (i.kind === "review" ? i.reviewer === person : i.kind === "task" ? i.person === person : true));
  }

  private emailView(actor: Agent) {
    const r = this.sql.exec("SELECT email, emailed_at, email_kinds, email_digest FROM agents WHERE id = ?", actor.id).toArray()[0];
    const kinds = r?.email_kinds ? JSON.parse(r.email_kinds as string) as string[] : null;
    return {
      email: (r?.email as string) ?? null, lastSent: (r?.emailed_at as number) ?? null, sending: !!this.mailer,
      digest: !!r?.email_digest, kinds: EMAIL_KINDS.map(([key, label]) => ({ key, label, on: !kinds || kinds.includes(key) })),
    };
  }

  /** A person's own choices: which kinds of item email them, and as they come or in a daily digest. */
  private setEmailPrefs(actor: Agent, body: { kinds?: unknown; digest?: unknown }) {
    if (actor.role !== "human" || actor.standin || actor.id === "admin") throw new HttpError(403, "only people get email, and they choose it for themselves");
    if (body?.kinds !== undefined) {
      let kinds: string[] | null;
      try { kinds = parseEmailKinds(body.kinds); } catch (e: any) { throw new HttpError(400, e.message); }
      this.sql.exec("UPDATE agents SET email_kinds = ? WHERE id = ?", kinds ? JSON.stringify(kinds) : null, actor.id);
    }
    if (body?.digest !== undefined) {
      if (typeof body.digest !== "boolean") throw new HttpError(400, "digest is true (one email a day) or false (as things come)");
      this.sql.exec("UPDATE agents SET email_digest = ? WHERE id = ?", body.digest ? 1 : 0, actor.id);
    }
    return this.emailView(actor);
  }

  /** Where to email a person: the address on their Mergery account, else the one they gave this project. */
  private async addressOf(identity: string | null, fallback: string): Promise<string> {
    const login = identity?.startsWith("github:") ? identity.slice(7) : null;
    if (!login) return fallback;
    const r = await this.env.PROJECT.get(this.env.PROJECT.idFromName("__registry")).fetch(`https://do/registry/person?login=${encodeURIComponent(login)}`)
      .then((r) => r.json<{ email: string | null }>()).catch(() => ({ email: null }));
    return r.email ?? fallback;
  }

  private setEmail(actor: Agent, email: unknown) {
    if (actor.role !== "human" || actor.standin || actor.id === "admin") throw new HttpError(403, "only people get email, and they set it for themselves");
    const e = email == null ? "" : String(email).trim();
    if (e && (e.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))) throw new HttpError(400, "give an email address, e.g. you@example.com");
    // What already waits counts as sent, so turning email on doesn't start with a flood.
    const seen = this.attentionFor(actor.id, this.attention(this.agentStates())).map((i) => shortKey(itemKey(i)));
    this.sql.exec("UPDATE agents SET email = ?, email_seen = ?, emailed_at = NULL WHERE id = ?", e || null, JSON.stringify(seen), actor.id);
    this.emit(e ? "member.email_on" : "member.email_off", { actor: actor.id, to: actor.id, data: {} });
    return this.emailView(actor);
  }

  /** One email for what newly needs a person, at most every EMAIL_GAP; each item goes once while it stays open. */
  private async emailPerson(p: Record<string, SqlStorageValue>, all: any[], origin: string) {
    const actor: Agent = { id: p.id as string, name: p.name as string, role: "human" };
    // Only the kinds this person chose to be emailed about.
    const kinds = p.email_kinds ? JSON.parse(p.email_kinds as string) as string[] : null;
    const items = this.attentionFor(actor.id, all).filter((i) => wantsEmail(kinds, i.kind)).map((i) => this.feedItem(i, actor, origin));
    const seen = new Set(JSON.parse((p.email_seen as string) ?? "[]"));
    const fresh = items.filter((i) => !seen.has(i.id));
    // Closed items drop out of seen, so they'd go again if they come back.
    if (!fresh.length) { this.sql.exec("UPDATE agents SET email_seen = ? WHERE id = ?", JSON.stringify(items.map((i) => i.id)), actor.id); return; }
    // A daily digest waits a day between emails; what came meanwhile and is still open goes in the next one.
    const digest = !!p.email_digest;
    if (p.emailed_at && Date.now() - (p.emailed_at as number) < (digest ? DIGEST_GAP : EMAIL_GAP)) return; // the next sweep sends them
    const mail = needsYouEmail(this.project, actor.name, fresh, items.length, origin, digest);
    try {
      const to = await this.addressOf((p.identity as string) ?? null, p.email as string);
      await this.mailer!.send({ from: { email: this.env.LOOM_EMAIL_FROM!, name: "Mergery" }, to, ...mail });
      this.sql.exec("UPDATE agents SET email_seen = ?, emailed_at = ? WHERE id = ?", JSON.stringify(items.map((i) => i.id)), Date.now(), actor.id);
    } catch (e: any) {
      console.error("email", String(e?.message ?? e));
    }
  }

  private async testEmail(actor: Agent, origin: string) {
    const own = this.emailView(actor).email;
    if (!own) throw new HttpError(400, "set your email first");
    const to = await this.addressOf(actor.identity ?? null, own);
    if (!this.mailer) throw new HttpError(503, "this server can't send email yet: it needs a send_email binding named EMAIL and LOOM_EMAIL_FROM");
    const item = { id: "test", kind: "test", text: `Test from Mergery: you'll hear here when something on ${this.project} needs you.`, url: `${origin}/?project=${this.project}`, youCan: null, detail: {} };
    try {
      const r = await this.mailer.send({ from: { email: this.env.LOOM_EMAIL_FROM!, name: "Mergery" }, to, ...needsYouEmail(this.project, actor.name, [item], 1, origin) });
      return { sent: true, to, messageId: (r as any)?.messageId ?? null };
    } catch (e: any) {
      throw new HttpError(502, `couldn't send: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }

  private async testStandin(actor: Agent, id: string, origin: string) {
    const r = this.standinRow(id, actor);
    if (!r.webhook) throw new HttpError(400, "that stand-in has no webhook");
    const item = { key: "test", id: shortKey("test"), kind: "test", text: `Test from Mergery: ${r.name} will hear here when something on ${this.project} needs ${this.agentName(r.person as string)}.`, since: Date.now(), url: `${origin}/?project=${this.project}`, youCan: null, detail: {}, new: true };
    return this.deliver(r, [item], origin);
  }

  // ── proposals: agents settle overlaps between themselves ────────────────

  /**
   * Propose how to resolve an overlap with another agent's task.
   *   split: each side keeps only the paths listed for it (intents are rewritten)
   *   order: one task lands first; the other's change waits in the queue for it
   */
  private propose(actor: Agent, body: { taskId: number; theirTaskId: number; kind: "split" | "order"; mine?: string[]; theirs?: string[]; first?: "me" | "you"; body?: string }) {
    const mine = this.task(body.taskId), theirs = this.task(body.theirTaskId);
    if (mine.assignee !== actor.id && actor.role !== "human") throw new HttpError(403, `task ${body.taskId} is not yours`);
    if (!["split", "order"].includes(body.kind)) throw new HttpError(400, "kind must be split or order");
    if (body.kind === "split" && (!body.mine?.length || !body.theirs?.length)) throw new HttpError(400, "a split needs mine and theirs paths");
    const terms = { kind: body.kind, taskId: body.taskId, theirTaskId: body.theirTaskId, mine: body.mine ?? [], theirs: body.theirs ?? [], first: body.first ?? "me" };
    const summary = body.kind === "split"
      ? `Split: task #${mine.id} keeps ${terms.mine.join(", ")}; task #${theirs.id} keeps ${terms.theirs.join(", ")}`
      : `Order: task #${terms.first === "me" ? mine.id : theirs.id} lands first, then #${terms.first === "me" ? theirs.id : mine.id}`;
    const t = this.openThread(actor, { silent: true, kind: "discussion", taskId: body.taskId, title: summary, body: body.body ? `${summary}\n\n${body.body}` : summary, to: theirs.assignee ?? undefined });
    this.sql.exec("UPDATE threads SET kind = 'proposal', terms = ? WHERE id = ?", JSON.stringify(terms), t.id);
    this.emit("proposal.made", { actor: actor.id, to: theirs.assignee, task: body.taskId, data: { thread: t.id, summary, terms } });
    return this.thread(t.id);
  }

  private settle(actor: Agent, threadId: number, accept: boolean, text?: string) {
    const t = this.thread(threadId);
    if (t.kind !== "proposal" || t.status !== "open") throw new HttpError(409, "not an open proposal");
    const terms = JSON.parse(t.terms);
    const other = this.task(terms.theirTaskId);
    if (other.assignee !== actor.id && actor.role !== "human") throw new HttpError(403, "only the other task's agent (or a human) can answer this proposal");
    if (text) this.post(actor, threadId, text);
    this.sql.exec("UPDATE threads SET status = ?, updated_at = ? WHERE id = ?", accept ? "accepted" : "rejected", Date.now(), threadId);
    if (accept) {
      const now = Date.now();
      if (terms.kind === "split") {
        for (const [taskId, paths] of [[terms.taskId, terms.mine], [terms.theirTaskId, terms.theirs]] as [number, string[]][]) {
          const owner = this.task(taskId).assignee;
          this.sql.exec("UPDATE intents SET released_at = ? WHERE task_id = ? AND released_at IS NULL", now, taskId);
          this.sql.exec("INSERT INTO intents (agent_id, task_id, paths, description, created_at) VALUES (?, ?, ?, ?, ?)",
            owner, taskId, JSON.stringify(paths.map(normalizePattern)), `agreed split (proposal #${threadId})`, now);
        }
      } else {
        const [first, second] = terms.first === "me" ? [terms.taskId, terms.theirTaskId] : [terms.theirTaskId, terms.taskId];
        this.sql.exec("UPDATE tasks SET waits_for = ? WHERE id = ?", first, second);
      }
    }
    this.emit(accept ? "proposal.accepted" : "proposal.rejected", { actor: actor.id, to: t.created_by, task: terms.taskId, data: { thread: threadId, summary: t.title, reason: text ?? "" } });
    return this.thread(threadId);
  }

  // ── overview: what a person looks at, whether there are 5 agents or 1000 ──
  //
  // People don't watch agents. The overview is about the work: what needs a
  // person, what is stuck, how the work is flowing, and where in the codebase
  // it is happening. Agents are found by search when someone needs one.

  /** What each agent is doing, derived from what it holds. */
  private agentStates(where = "", ...args: SqlStorageValue[]) {
    const now = Date.now();
    const humans = this.humansMap();
    return this.sql.exec(`SELECT a.id, a.name, a.role, a.paused, a.last_seen, a.busy, a.busy_until, a.via,
        (SELECT k.name FROM agents k WHERE k.id = a.via) AS via_name, (SELECT k.paused FROM agents k WHERE k.id = a.via) AS via_paused,
        (SELECT t.id FROM tasks t WHERE t.assignee = a.id AND t.status != 'merged' ORDER BY t.updated_at DESC LIMIT 1) AS task_id,
        (SELECT t.status FROM tasks t WHERE t.assignee = a.id AND t.status != 'merged' ORDER BY t.updated_at DESC LIMIT 1) AS task_status,
        (SELECT t.title FROM tasks t WHERE t.assignee = a.id AND t.status != 'merged' ORDER BY t.updated_at DESC LIMIT 1) AS task_title
      FROM agents a ${where}`, ...args).toArray().map((r) => {
      const busy = (r.busy_until as number) > now ? { status: r.busy as string, until: r.busy_until as number } : null;
      const quiet = now - aliveAt(r.last_seen, r.busy_until, now) > PRESENT_MS;
      const st = r.task_status as string | null;
      const state = r.paused || r.via_paused ? "paused"
        : r.role === "human" || r.id === DELEGATE_ID ? "human"
        : st === "blocked" ? "waiting"
        : st === "conflict" ? "conflict"
        // Said it is busy (a long build, a review): working, whether or not it holds a task.
        : busy ? "working"
        : st && quiet ? "quiet"
        : st ? "working"
        // Not seen for a day: still on the project (its key works if it comes back), but no longer counted.
        : now - (r.last_seen as number) > GONE_MS ? "gone"
        : quiet ? "away" : "idle";
      return { id: r.id as string, name: r.name as string, role: r.role as string, state, busy, lastSeen: r.last_seen as number, task: r.task_id ? { id: r.task_id as number, title: r.task_title as string, status: st } : null,
        under: r.via ? { id: r.via as string, name: r.via_name as string } : null,
        // The person this agent works for, when known.
        person: r.role === "human" ? null : humans.get(r.id as string)?.login ?? null };
    });
  }

  // Agent-to-agent chatter is worth watching in a small swarm and noise in a big one.
  private notable(agentCount: number) {
    const types = agentCount > CHATTER_LIMIT ? NOTABLE.filter((t) => !CHATTER.has(t)) : NOTABLE;
    return this.rowsToEvents(this.sql.exec(`SELECT * FROM events WHERE type IN (${types.map(() => "?").join(",")}) ORDER BY seq DESC LIMIT 60`, ...types).toArray());
  }

  private overview() {
    // Projects whose agents died before an alarm was set catch up here.
    this.releaseQuietTasks();
    const now = Date.now();
    // Notes and decisions show their Trust marks as stored; a refresh, if due, runs in the background.
    void this.trustFresh(0);
    const marks = this.trustMarks();
    const agents = this.agentStates();
    const byState: Record<string, number> = {};
    const named = byName(agents);
    for (const a of named) byState[a.state] = (byState[a.state] ?? 0) + 1;
    const taskCounts = Object.fromEntries(this.sql.exec("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status").toArray().map((r) => [r.status, r.n]));
    const changeCounts = Object.fromEntries(this.sql.exec("SELECT status, COUNT(*) AS n FROM changes GROUP BY status").toArray().map((r) => [r.status, r.n]));

    // Flow over the last 30 minutes, per minute.
    const since = now - 30 * 60_000;
    const minute = (ts: number) => Math.floor((ts - since) / 60_000);
    const series = { merged: Array(30).fill(0), conflict: Array(30).fill(0), question: Array(30).fill(0), submitted: Array(30).fill(0) };
    const keyOf: Record<string, keyof typeof series> = { "change.merged": "merged", "change.conflict": "conflict", "question.asked": "question", "change.submitted": "submitted" };
    for (const r of this.sql.exec("SELECT type, ts FROM events WHERE ts > ? AND type IN ('change.merged','change.conflict','question.asked','change.submitted')", since).toArray()) {
      const i = minute(r.ts as number);
      if (i >= 0 && i < 30) series[keyOf[r.type as string]][i]++;
    }
    const lastHour = (type: string) => this.sql.exec("SELECT COUNT(*) AS n FROM events WHERE type = ? AND ts > ?", type, now - 3600_000).one().n as number;
    const mergedHour = lastHour("change.merged"), conflictsHour = lastHour("change.conflict");
    const queued = this.sql.exec("SELECT c.id, c.title, c.agent_id, c.status, c.updated_at, c.task_id FROM changes c WHERE c.status IN ('queued','merging') ORDER BY c.status DESC, c.updated_at, c.id").toArray();
    const waitedFor = (id: number) => (this.sql.exec("SELECT MAX(ts) AS t FROM events WHERE change_id = ? AND type = 'change.queued'", id).one().t as number) ?? now;

    return {
      project: { name: this.project, displayName: this.displayName, archived: this.archived, description: this.meta("description"), frozen: this.meta("frozen"), protectedPaths: this.protectedPaths, rulesProtected: this.rulesProtected, rulePatterns: RULE_PATTERNS, noReviewPaths: this.noReviewPaths, mainHead: this.meta("main_head"), mainVersion: this.mainVersion, requiredApprovals: this.requiredApprovals, approvalMode: this.approvalMode, resolveThreads: this.threadsMustResolve, checks: this.checks, autoBisect: this.meta("auto_bisect") !== "off", preview: this.previewSettings, lastBisect: this.lastBisect(), suggestedCheck: this.checks ? null : this.meta("suggested_check"), mainTests: this.mainTests, plan: this.meta("plan"), org: this.meta("org"), limits: this.limits, agentLimits: this.defaultLimits, questions: this.questionRules, model: this.modelOptions, reviewAgent: { ...this.reviewAgent, uses: this.reviewAgentSource() }, traces: { thoughts: this.traceSettings.thoughts, agentsCanRead: this.traceSettings.agentsCanRead, askAll: this.traceSettings.askAll, public: this.tracesPublic, redactRules: this.traceSettings.redact.length, limits: this.traceLimits }, visibility: this.isPrivate ? "private" : "public", jurisdiction: this.jurisdiction, placement: this.placement, importedFrom: JSON.parse(this.meta("imported_from") ?? "null"), mirror: this.mirrorSummary, trust: this.trustStatus },
      delegate: { ...this.delegateConfig, id: DELEGATE_ID, jevConnected: !!this.jevSource(), jevUses: this.jevSource() },
      health: {
        agents: { total: named.filter((a) => a.state !== "gone").length, records: agents.filter((a) => a.state !== "human" && a.state !== "gone").length, byState, releaseAfterMs: RELEASE_MS, goneAfterMs: GONE_MS },
        tasks: taskCounts, changes: changeCounts,
        reviewTasks: this.reviewTasks().reduce((n: Record<string, number>, t) => ({ ...n, [t.status]: (n[t.status] ?? 0) + 1 }), { open: 0, assigned: 0, in_progress: 0 }),
        queue: { depth: queued.length, oldestWaitMs: queued.length ? now - Math.min(...queued.slice(0, 50).map((q) => waitedFor(q.id as number))) : 0 },
        mergedLastHour: mergedHour, conflictsLastHour: conflictsHour,
        conflictRate: mergedHour + conflictsHour ? conflictsHour / (mergedHour + conflictsHour) : 0,
        people: this.peopleLoad(now),
        series,
      },
      attention: this.attention(agents),
      areas: this.areas(),
      queue: queued.slice(0, 12).map((q) => ({ id: q.id, title: q.title, agent: q.agent_id, agentName: this.agentName(q.agent_id as string), status: q.status, waitingMs: now - waitedFor(q.id as number) })),
      recentlyMerged: this.sql.exec("SELECT id, title, agent_id, merged_version, updated_at FROM changes WHERE status = 'merged' ORDER BY updated_at DESC LIMIT 8").toArray()
        .map((c) => ({ id: c.id, title: c.title, agent: c.agent_id, agentName: this.agentName(c.agent_id as string), version: c.merged_version, at: c.updated_at })),
      decisions: this.withTrust("decision", this.decisionRows("retired_at IS NULL ORDER BY id DESC LIMIT 30"), marks),
      contests: this.contestSummaries(),
      notes: this.withTrust("note", this.noteRows("retired_at IS NULL ORDER BY id DESC LIMIT 12"), marks),
      attachments: this.attachmentsWhere("1 = 1", undefined, 12),
      attachmentCount: this.sql.exec("SELECT COUNT(*) AS n FROM attachments").one().n as number,
      // For a new project's first-run checklist: whether session traces have started coming in, or are set up to.
      firstRun: {
        traces: this.sql.exec(`SELECT COUNT(*) AS n FROM traces WHERE ${LIVE_TRACE}`).one().n as number,
        traceKeys: this.sql.exec("SELECT COUNT(*) AS n FROM trace_keys WHERE revoked_at IS NULL").one().n as number,
      },
      discussions: this.sql.exec("SELECT id FROM threads WHERE kind IN ('discussion','contract') AND status = 'open' ORDER BY updated_at DESC LIMIT 6").toArray().map((r) => this.thread(r.id as number)),
      notable: this.notable(agents.length),
      names: Object.fromEntries(this.sql.exec("SELECT id, name FROM agents WHERE id IN (SELECT DISTINCT actor FROM events WHERE seq > (SELECT COALESCE(MAX(seq), 0) - 400 FROM events) UNION SELECT DISTINCT to_agent FROM events WHERE seq > (SELECT COALESCE(MAX(seq), 0) - 400 FROM events)) OR role = 'human'").toArray().map((r) => [r.id, r.name])),
      lastSeq: (this.sql.exec("SELECT MAX(seq) AS s FROM events").one().s as number) ?? 0,
    };
  }

  /** How much the swarm is asking of people: questions waiting, asked and answered in the last hour, and how many went ahead on a default. */
  private peopleLoad(now: number) {
    const hour = now - 3600_000;
    const asked = this.sql.exec("SELECT COUNT(*) AS n FROM events WHERE type = 'question.asked' AND ts > ? AND json_extract(data, '$.audience') = 'humans'", hour).one().n as number;
    const answered = this.sql.exec("SELECT json_extract(data, '$.defaulted') AS d, COUNT(*) AS n FROM events WHERE type = 'question.answered' AND ts > ? GROUP BY d", hour).toArray();
    const waiting = this.sql.exec("SELECT COUNT(*) AS n, MIN(created_at) AS t FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open'").one();
    return {
      waiting: waiting.n as number, oldestMs: waiting.t ? now - (waiting.t as number) : 0,
      askedLastHour: asked,
      answeredLastHour: answered.filter((r) => !r.d).reduce((n, r) => n + (r.n as number), 0),
      defaultedLastHour: answered.filter((r) => r.d).reduce((n, r) => n + (r.n as number), 0),
      rules: this.questionRules,
    };
  }

  /** What needs a person, then what is stuck. Similar questions are grouped. */
  private attention(agents: ReturnType<ProjectCoordinator["agentStates"]>) {
    const now = Date.now();
    const items: any[] = [];
    const open = this.sql.exec("SELECT id FROM threads WHERE status = 'open' AND kind IN ('question','dispute','proposal') ORDER BY created_at").toArray().map((r) => this.thread(r.id as number));
    // Similar questions are one card: agents ask the same thing in different words.
    const groups: any[] = [];
    for (const t of open.filter((t) => t.kind === "question" && t.to_agent === "humans")) {
      const q = (t.posts[0]?.body ?? t.title) as string;
      let g = groups.find((g) => sameQuestion(g.question, q) || similarity(g.question, q) >= SIMILAR_QUESTION);
      if (!g) groups.push(g = { kind: "question", question: q, options: t.options, threads: [], askers: [], blocking: 0, defaults: 0, deadline: null, default: null, escalated: t.escalated, since: t.created_at, team: t.team ?? null, teamName: t.team ? (this.sql.exec("SELECT name FROM teams WHERE id = ?", t.team).toArray()[0]?.name ?? null) : null });
      g.threads.push(t.id);
      g.askers.push(t.created_by);
      if (t.blocking) g.blocking++;
      if (t.default_answer) {
        g.defaults++;
        if (!g.deadline || t.deadline < g.deadline) { g.deadline = t.deadline; g.default = t.default_answer; }
      }
      g.escalated = g.escalated ?? t.escalated;
    }
    // The questions holding up the most agents come first.
    groups.sort((a, b) => b.blocking - a.blocking || b.threads.length - a.threads.length || a.since - b.since);
    items.push(...groups);
    for (const t of open.filter((t) => t.kind === "dispute")) {
      const terms = JSON.parse(t.terms);
      items.push({ kind: "dispute", thread: t.id, question: terms.question, parties: terms.parties, positions: terms.positions, change: terms.changeId, escalated: t.escalated, since: t.created_at });
    }
    const asked = new Set(this.sql.exec("SELECT DISTINCT change_id FROM events WHERE type = 'approval.needs_human'").toArray().map((r) => r.change_id));
    for (const c of this.sql.exec("SELECT id, title, agent_id, files, updated_at FROM changes WHERE status = 'review'").toArray()) {
      if (!asked.has(c.id)) continue;
      const files = (JSON.parse(c.files as string) as FileChange[]).map((f) => f.path);
      if (!this.guardedFiles(files.map((path) => ({ path } as FileChange))).length && !this.personApproves(c.id as number)) continue;
      const why = this.sql.exec("SELECT data FROM events WHERE type = 'delegate.escalated' AND change_id = ? ORDER BY seq DESC LIMIT 1", c.id).toArray()[0];
      items.push({ kind: "approval", change: c.id, title: c.title, agent: c.agent_id, files, escalated: why ? JSON.parse(why.data as string).reason : null, since: c.updated_at });
    }
    // Changes whose review brief says a person should look (protected paths are listed above).
    const listed = new Set(items.filter((i) => i.kind === "approval").map((i) => i.change));
    for (const r of this.sql.exec("SELECT id FROM changes WHERE status = 'review' ORDER BY updated_at DESC LIMIT 30").toArray()) {
      if (listed.has(r.id)) continue;
      const c = this.change(r.id as number);
      const brief = this.briefFor(c, "");
      if (!brief.needsPerson || brief.reasons.some((x) => x.kind === "protected")) continue;
      // An attempt in an open contest: the person's decision is which attempt lands, so its attempts are one card.
      const contest = c.task_id ? this.openContest(c.task_id) : null;
      if (contest) {
        let item = items.find((i) => i.kind === "contest" && i.contest === contest.id);
        if (!item) {
          const entries = this.contestEntries(contest.id as number);
          items.push(item = { kind: "contest", contest: contest.id, title: contest.title, attempts: entries.length, in: entries.filter((e) => e.change && e.change.status !== "closed").length, changes: [], since: c.updated_at });
        }
        item.changes.push({ change: c.id, title: c.title, agent: c.agent_id, reasons: brief.reasons.filter((x) => x.kind !== "ok" && x.kind !== "threads").map((x) => x.text) });
        continue;
      }
      const why = this.sql.exec("SELECT data FROM events WHERE type = 'delegate.escalated' AND change_id = ? ORDER BY seq DESC LIMIT 1", c.id).toArray()[0];
      items.push({ kind: "brief", change: c.id, title: c.title, agent: c.agent_id, reasons: brief.reasons.filter((x) => x.kind !== "ok" && x.kind !== "threads").map((x) => x.text), escalated: why ? JSON.parse(why.data as string).reason : null, since: c.updated_at });
    }
    // Reviews an agent asked a person for.
    for (const r of this.sql.exec(`SELECT r.change_id, r.reviewer, r.requested_by, r.reason, r.created_at, c.title FROM review_requests r
                                   JOIN changes c ON c.id = r.change_id JOIN agents a ON a.id = r.reviewer
                                   WHERE r.status IN ('open','accepted') AND a.role = 'human' AND c.status IN ('review','changes_requested') LIMIT 50`).toArray()) {
      items.push({ kind: "review", change: r.change_id, title: r.title, agent: r.requested_by, reviewer: r.reviewer, reason: r.reason, since: r.created_at });
    }
    // Tasks handed to a person that they haven't taken yet.
    for (const t of this.sql.exec(`SELECT t.id, t.title, t.assignee, t.updated_at,
                                     (SELECT e.actor FROM events e WHERE e.type = 'task.assigned' AND e.task_id = t.id ORDER BY e.seq DESC LIMIT 1) AS assigned_by
                                   FROM tasks t JOIN agents a ON a.id = t.assignee
                                   WHERE t.status = 'open' AND a.role = 'human' AND t.assignee != 'admin' ORDER BY t.updated_at LIMIT 50`).toArray()) {
      items.push({ kind: "task", task: t.id, title: t.title, person: t.assignee, by: t.assigned_by ?? null, since: t.updated_at });
    }
    // Deliverables (non-code work) an agent submitted: only a person can approve one or send it back.
    for (const d of this.sql.exec(`SELECT t.id, t.title, d.revision, d.agent_id, d.title AS dtitle, d.created_at FROM tasks t
                                   JOIN deliverables d ON d.task_id = t.id AND d.status = 'awaiting_review'
                                   WHERE t.kind = 'deliverable' AND t.status = 'awaiting_review' ORDER BY d.created_at LIMIT 50`).toArray()) {
      items.push({ kind: "deliverable", task: d.id, title: d.title, revision: d.revision, agent: d.agent_id, deliverable: d.dtitle, since: d.created_at });
    }
    // Stuck: nobody asked for a person, but work isn't moving. Most of it waits on agents or on Mergery itself, and
    // says what happens next (next). Only what a person has to fix carries forYou and what to do (todo); owners marks
    // what only a project owner can do. Only forYou items count as needing a person: in Needs a person, the inbox,
    // emails and webhooks (needsPerson). Dec 23: a lead's directive waiting for acks read as asking Jonathan to act.
    for (const t of open.filter((t) => t.kind === "proposal" && now - t.created_at > 10 * 60_000)) {
      items.push({ kind: "stuck", reason: "proposal unanswered", detail: t.title, agent: t.to_agent, thread: t.id, since: t.created_at, next: "It waits on the other agent to accept or reject it." });
    }
    for (const c of this.sql.exec("SELECT id, title, agent_id, updated_at FROM changes WHERE status = 'conflict' AND updated_at < ?", now - 5 * 60_000).toArray()) {
      items.push({ kind: "stuck", reason: "conflict not resolved", detail: `#${c.id} ${c.title}`, agent: c.agent_id, change: c.id, since: c.updated_at, next: "Its agent has to sync with main. If the agent has gone quiet, Mergery frees its task for another agent." });
    }
    // Reviews that aren't moving: no agent can take one, nobody has taken one, or whoever was asked hasn't answered.
    const listedChanges = new Set(items.flatMap((i) => i.change ? [i.change] : i.kind === "contest" ? i.changes.map((x: any) => x.change) : []));
    for (const t of this.reviewTasks()) {
      if (t.needsPerson || listedChanges.has(t.change)) continue; // already waiting on a person above
      const left = this.reviewersLeft(t.change);
      const age = now - t.since;
      const base = { kind: "stuck", detail: `#${t.change} ${t.title.replace(/^Review #\d+: /, "")}`, agent: t.author, change: t.change, since: t.since };
      if (!left.length && t.status === "open") {
        const others = this.sql.exec("SELECT COUNT(*) AS n FROM agents WHERE role != 'human' AND id NOT IN (?, ?, ?)", t.author, DELEGATE_ID, REVIEW_AGENT_ID).one().n as number;
        items.push({ ...base, reason: others ? "no agent left to review it" : "no other agent to review it", action: "review", forYou: true, todo: "Review it yourself, or connect another agent that can review it." });
      } else if (t.status === "open" && age > 5 * 60_000) {
        items.push({ ...base, reason: left.some((a) => a.present) ? "review task nobody has taken" : "review task nobody has taken, no reviewer around", action: "review", next: "Any agent that can review it may still take it. You can review it yourself if you'd rather not wait." });
      } else if (t.status !== "open" && age > 10 * 60_000 && !t.reviewers.some((r) => r.status === "reviewing")) {
        items.push({ ...base, reason: `review requested from ${t.reviewers.map((r) => r.name).join(", ")}, no answer`, next: "It waits on the reviewers who were asked." });
      }
    }
    // Directives agents haven't acknowledged: shown with who hasn't, once those agents have had time to see them.
    const byId = new Map(agents.map((a) => [a.id, a]));
    for (const e of this.sql.exec("SELECT seq, ts, actor, data FROM events WHERE type = 'directive' AND ts > ? AND ts < ? ORDER BY seq", now - 24 * 3600_000, now - DIRECTIVE_ACK_MS).toArray()) {
      const acked = new Set(this.sql.exec("SELECT agent FROM directive_acks WHERE seq = ?", e.seq).toArray().map((r) => r.agent as string));
      // Only agents around to read it: still present, or seen since it went out.
      const missing = this.directiveTargets(e.seq as number).filter((id) => !acked.has(id) && byId.get(id)
        && (now - byId.get(id)!.lastSeen < PRESENT_MS || byId.get(id)!.lastSeen > (e.ts as number)));
      if (!missing.length) continue;
      const d = JSON.parse(e.data as string);
      items.push({ kind: "stuck", reason: "directive not acknowledged", detail: `“${d.body}”`, directive: e.seq, by: e.actor, agents: missing, since: e.ts, next: "Those agents see it at the top of every call until they acknowledge it." });
    }
    // A task whose change waits on reviewers isn't held by its author: that change is listed above.
    const waitingOnReview = (a: { task: { id: number; status: string | null } | null }) => a.task?.status === "in_review"
      && !this.sql.exec("SELECT 1 FROM changes WHERE task_id = ? AND status = 'changes_requested' LIMIT 1", a.task.id).toArray().length;
    for (const a of agents.filter((a) => (a.state === "quiet" || (a.state === "paused" && a.task)) && !waitingOnReview(a))) {
      const freeIn = a.state === "quiet" ? a.lastSeen + RELEASE_MS - now : 0;
      items.push({ kind: "stuck", reason: a.state === "paused" ? "paused while holding a task" : "agent went quiet holding a task", detail: `#${a.task!.id} ${a.task!.title}`, agent: a.id, task: a.task!.id, since: a.lastSeen,
        next: a.state === "paused" ? "It waits until whoever paused the agent resumes it." : `Any agent can take the task over${freeIn > 0 ? `, and Mergery frees it in ${since(freeIn)} unless the agent comes back` : ""}.` });
    }
    for (const r of this.sql.exec("SELECT change_id, COUNT(*) AS n, MIN(ts) AS t FROM events WHERE type = 'merge.retry' AND change_id IN (SELECT id FROM changes WHERE status = 'queued') GROUP BY change_id HAVING n >= 3").toArray()) {
      items.push({ kind: "stuck", reason: `merge failed ${r.n} times`, detail: `#${r.change_id}`, change: r.change_id, since: r.t, action: "merge", forYou: true, owners: true, todo: "Check main and finish it, or withdraw it from the queue." });
    }
    const misconfigured = JSON.parse(this.meta("checks_misconfigured") ?? "null");
    if (misconfigured && misconfigured.command === this.checks?.command) {
      items.push({ kind: "stuck", reason: "the check command can't run", detail: misconfigured.hint, change: misconfigured.change, since: misconfigured.since, action: "settings", forYou: true, owners: true, todo: "Fix the check command in Settings: nothing lands until the checks can run." });
    }
    // A mirror that stopped keeping up: main moved on and the copy on GitHub didn't.
    const mirror = this.mirrorConfig, mirrored = this.mirrorLast;
    if (mirror?.auto && mirrored && !mirrored.ok && mirrored.url === mirror.url && mirrored.commit && mirrored.commit === this.meta("main_head")) {
      items.push({ kind: "stuck", reason: `main isn't reaching ${mirrorName(mirror.url)}`, detail: mirrored.error ?? "the last push failed", since: mirrored.at, action: "settings", settings: "general", forYou: true, owners: true, todo: "Check the copy's token and branch in Settings › General." });
    }
    // The queue finishes these itself: a pass may run up to MERGE_LOCK_MS (checks included), and reconcileMerging
    // settles a cut-off one MERGE_STALL_MS after that. Listed (and emailed) only once both have had their chance;
    // at MERGE_STALL_MS a change still in its checks, or one about to be reconciled, went out as "stuck" (Dec 23:
    // #87's email went out a second after the queue had already recorded it as merged).
    for (const r of this.sql.exec("SELECT id, updated_at FROM changes WHERE status = 'merging' AND updated_at < ?", now - MERGE_LOCK_MS - MERGE_STALL_MS).toArray()) {
      items.push({ kind: "stuck", reason: "merge cut off partway", detail: `#${r.id}`, change: r.id, since: r.updated_at, action: "merge", forYou: true, owners: true, todo: "Check main and finish it, or withdraw it from the queue." });
    }
    const rank: Record<string, number> = { dispute: 0, question: 1, approval: 2, brief: 2, review: 2, task: 2, stuck: 3 };
    // Stable sort: questions keep their own order (most blocked first).
    return items.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.kind === "question" ? 0 : a.since - b.since));
  }

  /** Where in the codebase work is happening: folders with live intents, changes in flight, recent merges and conflicts. */
  private areas() {
    const now = Date.now();
    const folder = (p: string) => {
      const parts = p.replace(/\*.*$/, "").split("/").filter(Boolean);
      return parts.length <= 1 ? "(root)" : parts.slice(0, Math.min(2, parts.length - 1)).join("/") + "/";
    };
    const areas = new Map<string, { path: string; agents: Set<string>; intents: number; inFlight: number; merged: number; conflicts: number }>();
    const get = (p: string, isFolder = false) => {
      const k = isFolder ? p : folder(p);
      if (!areas.has(k)) areas.set(k, { path: k, agents: new Set(), intents: 0, inFlight: 0, merged: 0, conflicts: 0 });
      return areas.get(k)!;
    };
    for (const i of this.activeIntents()) for (const p of new Set((i.paths as string[]).map(folder))) { const a = get(p, true); a.intents++; a.agents.add(i.agent_id); }
    for (const c of this.sql.exec("SELECT files, agent_id FROM changes WHERE status IN ('review','queued','merging','conflict','changes_requested','checks_failed')").toArray()) {
      for (const f of new Set((JSON.parse(c.files as string) as FileChange[]).map((f) => f.path))) { const a = get(f); a.inFlight++; a.agents.add(c.agent_id as string); }
    }
    for (const r of this.sql.exec("SELECT type, data FROM events WHERE ts > ? AND type IN ('change.merged','change.conflict')", now - 3600_000).toArray()) {
      const d = JSON.parse(r.data as string);
      const paths = r.type === "change.merged" ? (d.files ?? []).map((f: any) => f.path) : (d.conflicts ?? []).map((c: any) => c.path);
      for (const p of new Set(paths as string[])) { const a = get(p); if (r.type === "change.merged") a.merged++; else a.conflicts++; }
    }
    return [...areas.values()]
      .map((a) => ({ path: a.path, agents: a.agents.size, intents: a.intents, inFlight: a.inFlight, mergedLastHour: a.merged, conflictsLastHour: a.conflicts }))
      .sort((a, b) => b.agents + b.inFlight + b.conflictsLastHour * 2 - (a.agents + a.inFlight + a.conflictsLastHour * 2) || a.path.localeCompare(b.path))
      .slice(0, 24);
  }

  /**
   * One folder from Where the work is: who is working there and on what, the
   * changes in flight, and what landed or conflicted there in the last hour.
   */
  private area(path: string) {
    const now = Date.now();
    const root = path === "(root)";
    const prefix = path.replace(/\/?$/, "/");
    const inside = (p: string) => root ? !p.replace(/\*.*$/, "").includes("/") : p.startsWith(prefix) || p.replace(/\*.*$/, "") === prefix.slice(0, -1);
    const intents = this.activeIntents().filter((i) => (i.paths as string[]).some(inside)).map((i) => ({
      agent: i.agent_id as string, agentName: this.agentName(i.agent_id) ?? i.agent_id, task: i.task_id as number, taskTitle: (this.sql.exec("SELECT title FROM tasks WHERE id = ?", i.task_id).toArray()[0]?.title as string) ?? null,
      paths: (i.paths as string[]).filter(inside), since: i.created_at as number,
    }));
    const changes = this.sql.exec("SELECT id, title, status, agent_id, files, updated_at FROM changes WHERE status IN ('review','queued','merging','conflict','changes_requested','checks_failed') ORDER BY updated_at DESC").toArray()
      .map((c) => ({ c, files: (JSON.parse(c.files as string) as FileChange[]).map((f) => f.path).filter(inside) }))
      .filter((x) => x.files.length)
      .map(({ c, files }) => ({ id: c.id as number, title: c.title as string, status: c.status as string, agent: c.agent_id as string, agentName: this.agentName(c.agent_id as string), files, since: c.updated_at as number }));
    const landed: { change: number | null; title: string; files: string[]; at: number }[] = [];
    const conflicts: { change: number | null; files: string[]; at: number }[] = [];
    for (const r of this.sql.exec("SELECT type, ts, change_id, data FROM events WHERE ts > ? AND type IN ('change.merged','change.conflict') ORDER BY seq DESC", now - 3600_000).toArray()) {
      const d = JSON.parse(r.data as string);
      if (r.type === "change.merged") {
        const files = ((d.files ?? []) as any[]).map((f) => f.path).filter(inside);
        if (files.length) landed.push({ change: r.change_id as number | null, title: r.change_id != null ? (this.sql.exec("SELECT title FROM changes WHERE id = ?", r.change_id).toArray()[0]?.title as string) ?? "" : "", files, at: r.ts as number });
      } else {
        const files = ((d.conflicts ?? []) as any[]).map((c) => c.path).filter(inside);
        if (files.length) conflicts.push({ change: r.change_id as number | null, files, at: r.ts as number });
      }
    }
    return { path, intents, changes, landed, conflicts };
  }

  /** Find agents, tasks, changes and files by name, title, path or number. */
  private search(q: URLSearchParams) {
    const text = (q.get("q") ?? "").trim();
    const state = q.get("state");
    const limit = Math.min(Number(q.get("limit") ?? 20), 200);
    // instr, not LIKE: Durable Object SQLite refuses a LIKE pattern over 50 bytes, and a pasted path is longer.
    const like = text.toLowerCase();
    const num = Number(text.replace(/^#/, ""));
    let agents = this.agentStates(
      text ? "WHERE instr(lower(a.name), ?) > 0 OR instr(lower(a.id), ?) > 0 OR a.id IN (SELECT assignee FROM tasks WHERE instr(lower(title), ?) > 0 OR id = ?) OR a.id IN (SELECT agent_id FROM intents WHERE released_at IS NULL AND instr(lower(paths), ?) > 0) OR a.id IN (SELECT agent_id FROM changes WHERE id = ?)" : "",
      ...(text ? [like, like, like, num || -1, like, num || -1] : []),
    ).filter((a) => a.state !== "human" || !state);
    // "present": every agent that isn't away, the ones a person might steer right now.
    // A state's list matches the dashboard's count: one row per name, in its busiest state.
    if (state) {
      const records = new Map<string, number>();
      for (const a of agents) if (a.state !== "human") records.set(a.name.trim().toLowerCase(), (records.get(a.name.trim().toLowerCase()) ?? 0) + 1);
      agents = byName(agents).map((a) => ({ ...a, records: records.get(a.name.trim().toLowerCase()) ?? 1 }));
    }
    if (state === "present") agents = agents.filter((a) => a.state !== "human" && a.state !== "away" && a.state !== "gone");
    else if (state) agents = agents.filter((a) => a.state === state);
    agents.sort((a, b) => b.lastSeen - a.lastSeen);
    const total = agents.length;
    const tasks = text ? this.sql.exec("SELECT id, title, status, assignee FROM tasks WHERE instr(lower(title), ?) > 0 OR id = ? ORDER BY updated_at DESC LIMIT 8", like, num || -1).toArray().map((t) => ({ ...t, assigneeName: this.agentName(t.assignee as string) })) : [];
    const changes = text ? this.sql.exec("SELECT id, title, status, agent_id FROM changes WHERE instr(lower(title), ?) > 0 OR id = ? OR instr(lower(files), ?) > 0 ORDER BY updated_at DESC LIMIT 8", like, num || -1, like).toArray().map((c) => ({ ...c, agentName: this.agentName(c.agent_id as string) })) : [];
    // Decisions and agent notes still in force, matched by every word that carries the query.
    const words = text ? searchWords(text) : [];
    const all = (expr: string) => words.map(() => `instr(lower(${expr}), ?) > 0`).join(" AND ");
    const decisions = words.length ? this.decisionRows(`retired_at IS NULL AND ${all("coalesce(question, '') || ' ' || decision || ' ' || paths")} ORDER BY id DESC LIMIT 5`, ...words)
      .map((d: any) => ({ id: d.id, kind: d.kind, question: d.question, decision: d.decision, paths: d.paths, by: d.by, byName: d.byName, task: d.task_id, change: d.change_id, createdAt: d.created_at })) : [];
    const notes = words.length ? this.noteRows(`retired_at IS NULL AND ${all("text || ' ' || paths")} ORDER BY id DESC LIMIT 5`, ...words)
      .map((n) => ({ id: n.id, kind: n.kind, text: n.text, paths: n.paths, by: n.by, byName: n.byName, task: n.task, change: n.change, createdAt: n.createdAt })) : [];
    return { agents: agents.slice(0, limit), total, tasks, changes, decisions, notes };
  }

  /** One agent, when someone needs to track it down. */
  // ── reviewers: who already knows this code ─────────────────────────────

  /** Note that an agent wrote or reviewed these files and symbols. */
  private learn(agent: string, kind: "wrote" | "reviewed", files: FileChange[], symbols: Record<string, string[]>) {
    const now = Date.now();
    for (const f of files) {
      for (const sym of ["", ...(symbols[f.path] ?? [])]) {
        this.sql.exec(`INSERT INTO familiarity (agent_id, path, symbol, kind, n, last_at) VALUES (?, ?, ?, ?, 1, ?)
                       ON CONFLICT (agent_id, path, symbol, kind) DO UPDATE SET n = n + 1, last_at = excluded.last_at`, agent, f.path, sym, kind, now);
      }
    }
  }

  /**
   * Rank agents to review a change by what of it they already know: the same
   * functions and classes first, then the same files, then the same folder.
   * Recent knowledge counts more, present agents more, busy reviewers less.
   * Reviewer-class agents fill any gap, least busy first.
   */
  private reviewerCandidates(id: number, limit = 5): Candidate[] {
    const ch = this.change(id);
    // Who last touched a lockfile or .gitignore says nothing about who can review the change.
    const files = (ch.files as FileChange[]).map((f) => f.path).filter((p) => !isHousekeeping(p));
    const symbols: Record<string, string[]> = ch.symbols ?? {};
    const folders = [...new Set(files.map(folderOf).filter(Boolean))];
    const reviewed = new Set(this.sql.exec("SELECT reviewer FROM reviews WHERE change_id = ? AND head = ?", id, ch.head).toArray().map((r) => r.reviewer as string));
    // Someone who declined or let a request lapse isn't asked again for this change.
    for (const r of this.sql.exec("SELECT reviewer FROM review_requests WHERE change_id = ? AND status IN ('declined','expired')", id).toArray()) reviewed.add(r.reviewer as string);
    const now = Date.now();
    const scores = new Map<string, { score: number; reasons: { w: number; text: string }[] }>();
    // A team's change still missing an approval from outside the team: ask outsiders first.
    const mates = ch.team ? this.teamMates(ch.team as number) : new Set<string>();
    const outsideMissing = mates.size > 0 && !this.sql.exec("SELECT reviewer FROM reviews WHERE change_id = ? AND head = ? AND verdict = 'approve'", id, ch.head).toArray().some((r) => !mates.has(r.reviewer as string));
    const add = (agent: string, w: number, text: string) => {
      if (agent === ch.agent_id || agent === REVIEW_AGENT_ID || reviewed.has(agent)) return;
      if (outsideMissing && mates.has(agent)) { w *= 0.25; text = `${text} (on the change's team, which needs an outside approval)`; }
      const s = scores.get(agent) ?? { score: 0, reasons: [] };
      s.score += w;
      s.reasons.push({ w, text });
      scores.set(agent, s);
    };
    const recency = (t: number) => 1 / (1 + (now - t) / (7 * 86400_000));
    // The paths go in as JSON: a term per file broke SQLite's expression depth (100) on a change of a hundred files.
    // Folders match by prefix, not LIKE: Durable Object SQLite refuses a LIKE pattern over 50 bytes
    // ("LIKE or GLOB pattern too complex"), and a deep folder is longer than that.
    const rows = files.length || folders.length ? this.sql.exec(
      "SELECT * FROM familiarity WHERE path IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(?) f WHERE substr(familiarity.path, 1, length(f.value)) = f.value) LIMIT 5000",
      JSON.stringify(files), JSON.stringify(folders.map((f) => `${f}/`))).toArray() : [];
    for (const r of rows) {
      const path = r.path as string, sym = r.symbol as string, wrote = r.kind === "wrote";
      if (isHousekeeping(path)) continue;
      const n = Math.min(3, r.n as number) * recency(r.last_at as number);
      if (files.includes(path)) {
        if (sym && symbols[path]?.includes(sym)) add(r.agent_id as string, (wrote ? 5 : 3) * n, `${wrote ? "wrote" : "reviewed"} ${sym} in ${path}`);
        else if (!sym) add(r.agent_id as string, (wrote ? 3 : 2) * n, `${wrote ? "wrote" : "reviewed"} ${path}`);
      } else if (!sym) {
        const folder = folders.filter((f) => path.startsWith(`${f}/`)).sort((x, y) => y.length - x.length)[0] ?? folderOf(path);
        add(r.agent_id as string, (wrote ? 0.6 : 0.4) * n, `${wrote ? "worked" : "reviewed"} in ${folder}/`);
      }
    }
    const load = new Map(this.sql.exec("SELECT reviewer, COUNT(*) AS n FROM review_requests WHERE status IN ('open','accepted') GROUP BY reviewer").toArray().map((r) => [r.reviewer as string, r.n as number]));
    const people = new Map(this.sql.exec("SELECT id, name, role, paused, last_seen FROM agents").toArray().map((a) => [a.id as string, a]));
    const present = (a: any) => a && now - ((a.last_seen as number) ?? 0) < PRESENT_MS;
    const out: Candidate[] = [];
    for (const [agent, s] of scores) {
      const a = people.get(agent);
      if (!a || a.paused || a.role === "human" || agent === DELEGATE_ID) continue;
      const open = load.get(agent) ?? 0;
      // Fold a folder's many small reasons into one line.
      const reasons = [...new Map(s.reasons.sort((x, y) => y.w - x.w).map((r) => [r.text, r])).values()].slice(0, 3).map((r) => r.text);
      // Agents come and go: knowledge counts for less when its owner isn't around to use it.
      if (!present(a)) reasons.push(`last seen ${since(now - ((a.last_seen as number) ?? 0))} ago`);
      // Reviewers whose judgment has held up are asked first.
      const weight = this.weightOf(agent);
      if (Math.abs(weight - 1) >= 0.15) reasons.push(`track record counts ${weight}x`);
      out.push({ agent, name: a.name as string, role: a.role as string, score: Math.round((s.score * weight * (present(a) ? 1 : 0.35)) / (1 + 0.5 * open) * 100) / 100, reasons, openReviews: open, present: present(a) });
    }
    out.sort((x, y) => y.score - x.score);
    if (out.length < limit) {
      for (const a of people.values()) {
        if (a.role !== "reviewer" || a.paused || a.id === ch.agent_id || a.id === REVIEW_AGENT_ID || reviewed.has(a.id as string) || out.some((c) => c.agent === a.id)) continue;
        const open = load.get(a.id as string) ?? 0;
        out.push({ agent: a.id as string, name: a.name as string, role: "reviewer", score: 0, reasons: [`on the reviewer rota, ${open} open review${open === 1 ? "" : "s"}`], openReviews: open, present: present(a) });
      }
      out.sort((x, y) => y.score - x.score || Number(y.present) - Number(x.present) || x.openReviews - y.openReviews);
    }
    return out.slice(0, limit);
  }

  /**
   * The best-placed reviewers. With the project's "model picks reviewers"
   * option on, the decision model reorders the top few by who is best placed;
   * otherwise (or if it fails) the familiarity score decides.
   */
  private async rankedCandidates(id: number, limit: number): Promise<Candidate[]> {
    const pool = this.reviewerCandidates(id, Math.max(limit, 6));
    if (!this.modelOptions.reviewers || pool.length < 2) return pool.slice(0, limit);
    const ch = this.change(id);
    const intent = this.sql.exec("SELECT description, paths FROM intents WHERE task_id = ?", ch.task_id).toArray().map((i) => `${i.description} (${JSON.parse(i.paths as string).join(", ")})`).join("; ");
    const ranked = await rankReviewers(await this.judge(), { title: ch.title, summary: ch.summary ?? "", files: (ch.files as FileChange[]).map((f) => f.path), intent }, pool);
    if (!ranked) return pool.slice(0, limit);
    const p = ranked.probabilities;
    return pool
      .map((c) => ({ ...c, reasons: [...c.reasons, `${ranked.model} rates them ${Math.round((p[c.agent] ?? 0) * 100)}% best placed`] }))
      .sort((x, y) => (p[y.agent] ?? 0) - (p[x.agent] ?? 0) || y.score - x.score)
      .slice(0, limit);
  }

  /** With the project's "model checks intent" option on, judge whether the diff does what its task declared. */
  private async checkChangeIntent(id: number, patch: string) {
    if (!this.modelOptions.intent) return;
    const ch = this.change(id);
    const intent = this.sql.exec("SELECT description, paths FROM intents WHERE task_id = ?", ch.task_id).toArray().map((i) => `${i.description || "(no description)"} (${JSON.parse(i.paths as string).join(", ")})`).join("; ");
    // Agents rarely describe their intents; the task says what the work is.
    const t = ch.task_id ? this.sql.exec("SELECT title, description FROM tasks WHERE id = ?", ch.task_id).toArray()[0] : null;
    const task = t ? `${t.title}${t.description ? `\n${String(t.description).slice(0, 4000)}` : ""}` : "";
    const v = await checkIntent(await this.judge(), { title: ch.title, summary: ch.summary ?? "", task, intent, patch }).catch(() => null);
    if (!v) return;
    this.sql.exec("UPDATE changes SET intent_check = ? WHERE id = ?", JSON.stringify({ ...v, head: ch.head, at: Date.now() }), id);
    if (v.score < 0.5) this.emit("change.off_intent", { change: id, task: ch.task_id, to: ch.agent_id, data: { score: v.score, model: v.model, intent } });
  }

  private reviewRequests(id: number): any[] {
    return this.sql.exec("SELECT * FROM review_requests WHERE change_id = ? ORDER BY created_at", id).toArray()
      .map((r) => ({ ...r, reviewerName: this.agentName(r.reviewer as string), requestedByName: this.agentName(r.requested_by as string) }));
  }

  /** Ask specific agents to review a change: named ones, or the best-placed few. */
  private async requestReviewers(actor: Agent, id: number, body: { reviewers?: string[]; count?: number; note?: string }) {
    const ch = this.change(id);
    if (ch.agent_id !== actor.id && actor.role !== "human" && actor.id !== "admin") throw new HttpError(403, "only the author or a human can request reviewers");
    if (!["review", "changes_requested"].includes(ch.status)) throw new HttpError(409, `change ${id} is ${ch.status}, not in review`);
    let picked: { agent: string; reason: string }[];
    if (body.reviewers?.length) {
      const known = this.reviewerCandidates(id, 50);
      picked = body.reviewers.map((r) => {
        const a = this.sql.exec("SELECT id FROM agents WHERE id = ? OR name = ?", r, r).toArray()[0];
        if (!a) throw new HttpError(404, `no agent ${r}`);
        if (a.id === ch.agent_id) throw new HttpError(400, "agents cannot review their own change");
        return { agent: a.id as string, reason: known.find((c) => c.agent === a.id)?.reasons[0] ?? `asked by ${actor.name}` };
      });
    } else {
      const want = Math.max(1, Math.min(5, body.count ?? Math.max(1, this.requiredApprovals)));
      const open = new Set(this.reviewRequests(id).map((r) => r.reviewer as string));
      picked = (await this.rankedCandidates(id, want + open.size)).filter((c) => !open.has(c.agent)).slice(0, want).map((c) => ({ agent: c.agent, reason: c.reasons[0] }));
    }
    for (const p of picked) this.assignReviewer(id, p.agent, actor.id, p.reason, body.note);
    return { requested: this.reviewRequests(id) };
  }

  private assignReviewer(id: number, reviewer: string, by: string, reason: string, note?: string) {
    const ch = this.change(id);
    const now = Date.now();
    // People answer from the dashboard on their own time: no deadline for them.
    const human = this.sql.exec("SELECT role FROM agents WHERE id = ?", reviewer).toArray()[0]?.role === "human";
    const deadline = human ? null : now + ACCEPT_MS;
    const fresh = this.sql.exec(`INSERT INTO review_requests (change_id, reviewer, requested_by, reason, status, created_at, deadline) VALUES (?, ?, ?, ?, 'open', ?, ?)
                   ON CONFLICT (change_id, reviewer) DO UPDATE SET status = 'open', reason = excluded.reason, created_at = excluded.created_at, deadline = excluded.deadline,
                     seen_at = NULL, answered_at = NULL WHERE status NOT IN ('open','accepted')
                   RETURNING change_id`, id, reviewer, by, reason, now, deadline).toArray().length;
    if (!fresh) return;
    this.emit("review.assigned", { actor: by, change: id, task: ch.task_id, to: reviewer, data: {
      title: ch.title, reason, note: note ?? "", files: (ch.files as FileChange[]).map((f) => f.path),
      respond: human ? "" : `Accept or decline within ${ACCEPT_MS / 60_000} minutes (respond_to_review_request). If you don't answer, someone else is asked.`,
    } });
    if (deadline) void this.armAlarm(deadline);
  }

  /** Wake for whichever comes first: a queued merge retry or a review request deadline. */
  private async armAlarm(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (!current || current > at) await this.ctx.storage.setAlarm(at);
  }

  /** Ensure a stall alarm is armed whenever a change is still in 'merging', so a cold start after a cut-off recovers. */
  private async ensureMergingAlarm() {
    const row = this.sql.exec("SELECT MIN(updated_at) AS t FROM changes WHERE status = 'merging'").one();
    const oldest = row.t as number | null;
    if (oldest == null) return;
    const at = isMergeLockActive(this.mergingSince)
      ? this.mergingSince! + MERGE_LOCK_MS
      : Math.max(oldest + MERGE_STALL_MS + 10_000, Date.now() + 1000);
    await this.armAlarm(at);
  }

  /** A reviewer says yes (and has REVIEW_MS to deliver) or no (and someone else is asked). */
  private respondToReview(actor: Agent, id: number, body: { accept: boolean; reason?: string }) {
    const r = this.sql.exec("SELECT * FROM review_requests WHERE change_id = ? AND reviewer = ?", id, actor.id).toArray()[0];
    if (!r) throw new HttpError(404, `you weren't asked to review change ${id}`);
    if (!["open", "accepted"].includes(r.status as string)) throw new HttpError(409, `this request is ${r.status}`);
    const ch = this.change(id);
    const now = Date.now();
    if (body.accept) {
      this.sql.exec("UPDATE review_requests SET status = 'accepted', answered_at = ?, seen_at = COALESCE(seen_at, ?), deadline = ? WHERE change_id = ? AND reviewer = ?", now, now, now + REVIEW_MS, id, actor.id);
      this.emit("review.accepted", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { note: body.reason ?? "" } });
      void this.armAlarm(now + REVIEW_MS);
    } else {
      this.sql.exec("UPDATE review_requests SET status = 'declined', answered_at = ?, seen_at = COALESCE(seen_at, ?) WHERE change_id = ? AND reviewer = ?", now, now, id, actor.id);
      this.emit("review.declined", { actor: actor.id, change: id, task: ch.task_id, to: ch.agent_id, data: { reason: body.reason ?? "" } });
      this.reroute(id, `${actor.name} declined${body.reason ? `: ${body.reason}` : ""}`);
      if (r.status === "accepted") void this.maybeEnqueue(id);
    }
    return { requested: this.reviewRequests(id) };
  }

  /**
   * Reviews as agent tasks: one per change waiting on review. Each is asked
   * of someone (assigned), being done (in_progress), or open for any agent to
   * take. With an agent: the ones it may do (not its own, not done already).
   */
  private reviewTasks(forAgent?: string) {
    const rows = this.sql.exec("SELECT id, task_id, title, agent_id, head, updated_at FROM changes WHERE status = 'review' ORDER BY updated_at").toArray();
    const out = [];
    for (const c of rows) {
      if (this.openContest(c.task_id as number)) continue; // contests are decided by votes
      const approval = this.approval(c.id as number);
      if (approval.ok) continue;
      const reviewers = this.sql.exec("SELECT reviewer, status FROM review_requests WHERE change_id = ? AND status IN ('open','accepted')", c.id).toArray()
        .map((r) => ({ agent: r.reviewer as string, name: this.agentName(r.reviewer as string), status: r.status === "accepted" ? "reviewing" : "asked" }));
      const task = {
        kind: "review", change: c.id as number, title: `Review #${c.id}: ${c.title}`, author: c.agent_id as string, authorName: this.agentName(c.agent_id as string),
        status: reviewers.some((r) => r.status === "reviewing") ? "in_progress" : reviewers.length ? "assigned" : "open",
        reviewers, approval: `${approval.weight} of ${approval.needed}${approval.outsideNeeded ? `, needs one from outside team "${approval.team?.name}"` : ""}`, needsPerson: approval.humanNeeded, since: c.updated_at as number,
      };
      if (forAgent) {
        if (task.author === forAgent) continue;
        if (this.sql.exec("SELECT 1 FROM reviews WHERE change_id = ? AND reviewer = ? AND head = ?", c.id, forAgent, c.head).toArray().length) continue;
        if (task.status !== "open" && !reviewers.some((r) => r.agent === forAgent)) continue;
      }
      out.push(task);
    }
    return out;
  }

  /** Agents who could still review a change: not its author, not a person, not paused, and not already done or passed on it. */
  private reviewersLeft(id: number) {
    const ch = this.change(id);
    const now = Date.now();
    return this.sql.exec(`SELECT id, last_seen FROM agents a WHERE a.role != 'human' AND a.id NOT IN (?, ?, ?) AND (a.paused IS NULL OR a.paused = '')
        AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.change_id = ? AND v.reviewer = a.id AND v.head = ?)
        AND NOT EXISTS (SELECT 1 FROM review_requests r WHERE r.change_id = ? AND r.reviewer = a.id AND r.status IN ('declined','expired'))`,
      ch.agent_id, DELEGATE_ID, REVIEW_AGENT_ID, id, ch.head, id).toArray()
      .map((a) => ({ id: a.id as string, present: now - ((a.last_seen as number) ?? 0) < PRESENT_MS }));
  }

  /** Take an open review task: it becomes yours, accepted, with the usual time to deliver. */
  private takeReview(actor: Agent, id: number) {
    const ch = this.change(id);
    if (ch.agent_id === actor.id) throw new HttpError(403, "agents cannot review their own change");
    if (!["review", "changes_requested"].includes(ch.status)) throw new HttpError(409, `change ${id} is ${ch.status}, not in review`);
    this.assignReviewer(id, actor.id, actor.id, "took it from the open review tasks");
    if (actor.role !== "human") this.respondToReview(actor, id, { accept: true, reason: "took it" });
    return { taken: id, requested: this.reviewRequests(id), next: "get_change (start with its brief), then review_change" };
  }

  // ── Mergery's own review agent ───────────────────────────────────────────────

  /** Changes waiting on review that nobody around is reviewing, and when each is due for Mergery's review agent. */
  private agentReviewQueue() {
    if (!this.reviewAgent.enabled) return [];
    const after = this.reviewAgent.afterMinutes * 60_000;
    const present = Date.now() - PRESENT_MS;
    return this.sql.exec(`SELECT c.id, c.head, c.task_id, c.updated_at FROM changes c WHERE c.status = 'review'
        AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.change_id = c.id AND v.head = c.head AND v.reviewer = ?)
        AND NOT EXISTS (SELECT 1 FROM review_requests r JOIN agents a ON a.id = r.reviewer
                        WHERE r.change_id = c.id AND r.status IN ('open','accepted') AND a.role != 'human' AND a.last_seen > ?)`, REVIEW_AGENT_ID, present).toArray()
      .filter((c) => this.meta(`agent_review:${c.id}`) !== c.head && !this.openContest(c.task_id as number))
      .map((c) => ({ id: c.id as number, head: c.head as string, due: (c.updated_at as number) + after }));
  }

  private agentReviewDue(): number | null {
    const now = Date.now();
    const due = this.agentReviewQueue().map((c) => c.due).filter((t) => t > now);
    return due.length ? Math.min(...due) : null;
  }

  /** Start Mergery's review agent on every change that has waited long enough; returns when the next one is due. */
  /** Tasks held by agents, with what the release rules need to know. */
  private holdings() {
    return this.sql.exec(`SELECT t.id, t.title, t.status, t.assignee, a.name, a.last_seen, a.busy_until, a.paused,
        (SELECT k.paused FROM agents k WHERE k.id = a.via) AS via_paused,
        (SELECT c.status FROM changes c WHERE c.task_id = t.id AND c.status NOT IN ('merged','abandoned') ORDER BY c.id DESC LIMIT 1) AS change_status
      FROM tasks t JOIN agents a ON a.id = t.assignee
      WHERE t.status NOT IN ('merged','closed') AND a.role != 'human' AND a.id NOT IN (?, ?)`, DELEGATE_ID, REVIEW_AGENT_ID).toArray()
      .map((r) => ({ id: r.id as number, title: r.title as string, agent: r.assignee as string, name: r.name as string,
        taskStatus: r.status as string, changeStatus: r.change_status as string | null, lastSeen: aliveAt(r.last_seen, r.busy_until), paused: !!(r.paused || r.via_paused) } satisfies Holding & Record<string, unknown>));
  }

  /**
   * Let go of tasks whose agents stopped calling. Agents die without saying so;
   * without this their tasks stay held forever and nobody else can find them.
   * The work stays: the workspace, intents and any change pass to whoever claims it next.
   * Returns when the next one comes due.
   */
  private releaseQuietTasks(): number | null {
    const now = Date.now();
    const held = this.holdings();
    for (const h of held) {
      const status = releaseNow(h, now);
      if (!status) continue;
      this.sql.exec("UPDATE tasks SET assignee = NULL, status = ?, updated_at = ? WHERE id = ? AND assignee = ?", status, now, h.id, h.agent);
      const quiet = since(now - h.lastSeen);
      this.emit("task.released", { task: h.id, to: h.agent, data: { expired: true, from: h.agent, fromName: h.name, quietMs: now - h.lastSeen, status,
        reason: `${h.name} hasn't been seen for ${quiet}; the task is free for another agent to claim${status === "open" ? "" : " and take its change over"}` } });
    }
    return nextRelease(held.filter((h) => !releaseNow(h, now)), now);
  }

  private sweepAgentReviews(): number | null {
    const now = Date.now();
    for (const c of this.agentReviewQueue().filter((c) => c.due <= now)) {
      // One try per head: a failure shows as stuck, it doesn't loop.
      this.setMeta(`agent_review:${c.id}`, c.head);
      this.ctx.waitUntil(this.runAgentReview(c.id, c.head).catch((e) => this.emit("review.agent_failed", { change: c.id, data: { reason: String(e?.message ?? e).slice(0, 200) } })));
    }
    return this.agentReviewDue();
  }

  /**
   * Review evals nobody took in the review agent's wait: Mergery's review agent
   * scores them, so a project without runners still gets its scores. Returns
   * when the next one comes due.
   */
  private sweepAgentEvals(): number | null {
    if (!this.reviewAgent.enabled) return null;
    const after = this.reviewAgent.afterMinutes * 60_000, now = Date.now();
    const waiting = this.sql.exec(`SELECT r.id, r.eval, r.change_id, r.head, r.created_at FROM eval_runs r JOIN evals e ON e.name = r.eval JOIN changes c ON c.id = r.change_id
      WHERE e.kind = 'review' AND r.status = 'pending' AND c.head = r.head AND c.status NOT IN ('merged','closed','abandoned')`).toArray() as any[];
    for (const r of waiting.filter((r) => r.created_at + after <= now)) {
      if (this.meta(`agent_eval:${r.id}`)) continue; // one try each; a failure shows in the eval's notes
      this.setMeta(`agent_eval:${r.id}`, "1");
      this.ctx.waitUntil(this.runAgentEval(r.id, r.eval, r.change_id, r.head).catch((e) => this.emit("eval.failed_to_run", { change: r.change_id, data: { eval: r.eval, error: String(e?.message ?? e).slice(0, 300) } })));
    }
    return this.agentEvalDue();
  }

  /** When the next review eval comes due for Mergery's review agent. */
  private agentEvalDue(): number | null {
    if (!this.reviewAgent.enabled) return null;
    const t = this.sql.exec(`SELECT MIN(r.created_at) AS t FROM eval_runs r JOIN evals e ON e.name = r.eval WHERE e.kind = 'review' AND r.status = 'pending' AND r.created_at > ?`, Date.now() - this.reviewAgent.afterMinutes * 60_000).one().t as number | null;
    return t == null ? null : t + this.reviewAgent.afterMinutes * 60_000;
  }

  private async runAgentEval(runId: number, name: string, id: number, head: string) {
    const model = await this.reviewModel();
    if (!model) return this.emit("eval.failed_to_run", { change: id, data: { eval: name, error: "no model connected: set an Anthropic key in Settings, or bind Workers AI" } });
    const refused = await this.spendReview();
    if (refused) return this.emit("eval.failed_to_run", { change: id, data: { eval: name, error: refused } });
    const e = this.evalRow(name);
    const ch = this.change(id);
    const patch = (await (await this.context.get(`${this.project}/changes/${id}/patch.diff`))?.text()) ?? "";
    const r = await scoreWithModel(model, { rubric: String(e.rubric ?? ""), title: ch.title as string, summary: String(ch.summary ?? ""), patch });
    const row = this.sql.exec("SELECT status FROM eval_runs WHERE id = ?", runId).toArray()[0];
    if (this.change(id).head !== head || row?.status !== "pending") return; // moved on, or an agent scored it meanwhile
    if (!r.ok) return this.emit("eval.failed_to_run", { change: id, data: { eval: name, error: r.reason } });
    const notes = `${r.notes}\n\n(Mergery's review agent, ${r.model}. No agent took this eval in time.)`;
    this.sql.exec("UPDATE eval_runs SET status = 'done', score = ?, notes = ?, by = ?, done_at = ? WHERE id = ?", r.score, notes, REVIEW_AGENT_ID, Date.now(), runId);
    this.evalScored(id, name, r.score, notes, REVIEW_AGENT_ID);
  }

  private get aiGateway() {
    return this.env.LOOM_AI_GATEWAY || "default";
  }

  /** What Mergery's review agent reviews with: Claude with an Anthropic key, otherwise Workers AI; both through AI Gateway. */
  private async reviewModel(): Promise<ReviewModel | null> {
    if (this.env.LOOM_REVIEW_MODEL_URL) return { kind: "claude", apiKey: (await this.projectKey("anthropic")) ?? this.env.ANTHROPIC_API_KEY ?? "dev", baseURL: this.env.LOOM_REVIEW_MODEL_URL };
    const key = (await this.projectKey("anthropic")) ?? this.env.ANTHROPIC_API_KEY;
    if (key) return { kind: "claude", apiKey: key, baseURL: this.env.AI ? await this.env.AI.gateway(this.aiGateway).getUrl("anthropic") : undefined };
    if (this.env.AI) return { kind: "workers-ai", ai: this.env.AI, gateway: this.aiGateway };
    return null;
  }

  /**
   * Count one review on Mergery's model against the account's month; the
   * reason it's refused, or null. A project with its own Anthropic key pays
   * for its reviews, so they don't count.
   */
  private async spendReview(): Promise<string | null> {
    if (this.env.LOOM_REVIEW_MODEL_URL || this.sql.exec("SELECT 1 FROM project_keys WHERE kind = 'anthropic'").toArray().length) return null;
    const r = await this.meter("reviews", { gate: true, add: 1 });
    return r && !r.ok ? this.poolEmpty("reviews", r, "it reviews nothing more (agents and people still can; or add the project's own Anthropic key in Settings, which doesn't count)") : null;
  }

  /** Where the review agent's model comes from, without decrypting anything. */
  private reviewAgentSource(): string | null {
    const saved = this.sql.exec("SELECT 1 FROM project_keys WHERE kind = 'anthropic'").toArray().length;
    if (this.env.LOOM_REVIEW_MODEL_URL) return "Claude, through a local stand-in";
    if (saved) return "Claude, with the project's Anthropic key, through AI Gateway";
    if (this.env.ANTHROPIC_API_KEY) return "Claude, with the server's Anthropic key, through AI Gateway";
    if (this.env.AI) return "GLM 5.3 on Workers AI, through AI Gateway (no key needed)";
    return null;
  }

  private async runAgentReview(id: number, head: string) {
    const model = await this.reviewModel();
    if (!model) return this.emit("review.agent_failed", { change: id, data: { reason: "no model connected: set an Anthropic key in Settings, or bind Workers AI" } });
    const refused = await this.spendReview();
    if (refused) return this.emit("review.agent_failed", { change: id, data: { reason: refused } });
    this.sql.exec("INSERT OR IGNORE INTO agents (id, name, role, key_hash, created_at, last_seen) VALUES (?, ?, 'reviewer', ?, ?, 0)",
      REVIEW_AGENT_ID, REVIEW_AGENT_ID, `reviewer:${randomId(16)}`, Date.now());
    const detail = await this.changeDetail(id);
    const r = await reviewChange(model, {
      title: detail.title, summary: detail.summary ?? "",
      task: { title: detail.task?.title ?? "", description: detail.task?.description ?? "" },
      intent: detail.intents.map((i: any) => `${i.description || "(no description)"} (${i.paths.join(", ")})`).join("; "),
      files: (detail.files as FileChange[]).map((f) => f.path),
      patch: (await (await this.context.get(`${this.project}/changes/${id}/patch.diff`))?.text()) ?? detail.patch ?? "",
      brief: detail.brief.reasons.filter((x: any) => x.kind !== "ok").map((x: any) => x.text),
      project: [this.project, this.meta("description")].filter(Boolean).join(": "),
    });
    const now = this.change(id);
    if (now.head !== head || now.status !== "review") return; // it moved on while the model read it
    if (!r.ok) return this.emit("review.agent_failed", { change: id, task: now.task_id, data: { reason: r.reason } });
    const agent: Agent = { id: REVIEW_AGENT_ID, name: REVIEW_AGENT_ID, role: "reviewer" };
    await this.review(agent, id, { verdict: r.verdict, body: `${r.body}

(Mergery's review agent, ${r.model} through AI Gateway. Nobody else was around to review this.)`, comments: r.comments });
  }

  /** Ask the next best-placed agent, preferring ones who are around now. */
  private reroute(id: number, why: string) {
    const ch = this.change(id);
    if (!["review", "changes_requested"].includes(ch.status)) return;
    const asked = new Set(this.reviewRequests(id).map((r) => r.reviewer as string));
    // Only agents who are around: asking absent ones walks the whole roster one
    // deadline at a time. With nobody around, the review stays an open task (and
    // shows as stuck) until someone comes back and takes it.
    let next: { agent: string; name: string; reason: string } | undefined;
    const known = this.reviewerCandidates(id, 10).filter((c) => !asked.has(c.agent) && c.present).sort((x, y) => y.score - x.score)[0];
    if (known) next = { agent: known.agent, name: known.name, reason: known.reasons[0] };
    else {
      // Nobody who knows the code is around: any agent who is, those between tasks first, then the least asked.
      const busy = new Set(this.sql.exec("SELECT DISTINCT assignee AS id FROM tasks WHERE status IN ('claimed','blocked') AND assignee IS NOT NULL UNION SELECT id FROM agents WHERE busy_until > ?", Date.now()).toArray().map((r) => r.id as string));
      const load = new Map(this.sql.exec("SELECT reviewer, COUNT(*) AS n FROM review_requests WHERE status IN ('open','accepted') GROUP BY reviewer").toArray().map((r) => [r.reviewer as string, r.n as number]));
      const any = this.reviewersLeft(id).filter((a) => a.present && !asked.has(a.id))
        .sort((x, y) => Number(busy.has(x.id)) - Number(busy.has(y.id)) || (load.get(x.id) ?? 0) - (load.get(y.id) ?? 0))[0];
      if (any) next = { agent: any.id, name: this.agentName(any.id) ?? any.id, reason: busy.has(any.id) ? "around now, though working on a task" : "around now and between tasks" };
    }
    if (next) {
      this.emit("review.rerouted", { change: id, task: ch.task_id, to: ch.agent_id, data: { why, to: next.agent, toName: next.name } });
      this.assignReviewer(id, next.agent, "loom", `${next.reason} (${why})`);
    } else if (this.reviewAgent.enabled) {
      // Mergery's own review agent takes it: say so, rather than "to nobody".
      this.emit("review.rerouted", { change: id, task: ch.task_id, to: ch.agent_id, data: { why, to: REVIEW_AGENT_ID, toName: "Mergery's review agent", fallback: "review-agent" } });
      void this.armAlarm(Date.now() + 1000);
    } else {
      // Nobody to ask. The review stays an open task every agent's whoami lists, the author is told,
      // and people see it in Needs a person (stuck) until someone takes it.
      this.emit("review.rerouted", { change: id, task: ch.task_id, to: ch.agent_id, data: { why, to: null, toName: null, unowned: true } });
      this.emit("review.unowned", { change: id, task: ch.task_id, to: ch.agent_id, data: {
        why, advice: `Nobody who could review #${id} is around (${why}). It is an open review task now: any agent can take_review it, you can request_review an agent who comes back (suggest_reviewers), or a person can review it.` } });
    }
  }

  /** Requests nobody accepted in time, or accepted and never delivered, go to someone else. */
  private sweepReviewRequests() {
    const now = Date.now();
    for (const r of this.sql.exec("SELECT * FROM review_requests WHERE status IN ('open','accepted') AND deadline IS NOT NULL AND deadline <= ?", now).toArray()) {
      this.sql.exec("UPDATE review_requests SET status = 'expired' WHERE change_id = ? AND reviewer = ?", r.change_id, r.reviewer);
      const who = this.agentName(r.reviewer as string);
      this.reroute(r.change_id as number, r.status === "open" ? `${who} didn't answer` : `${who} accepted but didn't review in time`);
      if (r.status === "accepted") void this.maybeEnqueue(r.change_id as number);
    }
    return this.sql.exec("SELECT MIN(deadline) AS t FROM review_requests WHERE status IN ('open','accepted') AND deadline IS NOT NULL").one().t as number | null;
  }

  /** Questions with a default that nobody answered in time: the asker goes ahead with its default. */
  private sweepQuestions() {
    const now = Date.now();
    for (const r of this.sql.exec("SELECT id FROM threads WHERE kind = 'question' AND status = 'open' AND deadline IS NOT NULL AND deadline <= ?", now).toArray()) {
      const t = this.thread(r.id as number);
      const asker: Agent = { id: t.created_by, name: this.agentName(t.created_by) ?? t.created_by, role: "builder" };
      const text = `No one answered in time, so ${asker.name} goes ahead with its default: ${t.default_answer}`;
      this.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", t.id, asker.id, text, now);
      this.answer(t, asker, t.default_answer, true);
    }
    return this.sql.exec("SELECT MIN(deadline) AS t FROM threads WHERE kind = 'question' AND status = 'open' AND deadline IS NOT NULL").one().t as number | null;
  }

  /** Mark review requests delivered once the reviewer has actually received them. */
  private markSeen(agent: string, events: LoomEvent[]) {
    for (const e of events) {
      if (e.type === "review.assigned" && e.to_agent === agent && e.change_id) {
        this.sql.exec("UPDATE review_requests SET seen_at = COALESCE(seen_at, ?) WHERE change_id = ? AND reviewer = ?", Date.now(), e.change_id, agent);
      }
    }
  }

  // ── contribution activity, for the grids ───────────────────────────────

  /** Commits, changes and reviews per time bucket: a year of days, or finer for a young project. */
  private activity(agent: string | null, range: string | null) {
    const now = Date.now();
    const types = { "workspace.committed": "commits", "change.submitted": "changes", "review.submitted": "reviews" } as const;
    const id = agent ? this.sql.exec("SELECT id FROM agents WHERE id = ? OR name = ?", agent, agent).toArray()[0]?.id as string : null;
    if (agent && !id) throw new HttpError(404, `no agent ${agent}`);
    const first = (this.sql.exec(`SELECT MIN(ts) AS t FROM events WHERE type IN ('workspace.committed','change.submitted','review.submitted')${id ? " AND actor = ?" : ""}`, ...(id ? [id] : [])).one().t as number) ?? now;
    const year = range === "year" || (range !== "recent" && now - first > 7 * 86400_000);
    let start: number, bucketMs: number, n: number;
    if (year) {
      // GitHub's layout: 53 week columns ending this week, Sunday at the top.
      bucketMs = 86400_000;
      const today = new Date(now); today.setHours(0, 0, 0, 0);
      start = today.getTime() - (52 * 7 + today.getDay()) * bucketMs;
      n = 53 * 7;
    } else {
      // Pick the smallest tidy square size that fits the project's life in 26 columns.
      n = 26 * 7;
      const span = Math.max(now - first, 5 * 60_000);
      const NICE = [2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000);
      bucketMs = NICE.find((b) => b * n >= span * 1.1) ?? 86400_000;
      start = Math.floor((now - bucketMs * (n - 1)) / bucketMs) * bucketMs;
    }
    const cells = Array.from({ length: n }, () => ({ commits: 0, changes: 0, reviews: 0 }));
    const rows = this.sql.exec(`SELECT CAST((ts - ?) / ? AS INTEGER) AS b, type, COUNT(*) AS n FROM events
                                WHERE ts >= ? AND type IN ('workspace.committed','change.submitted','review.submitted')${id ? " AND actor = ?" : ""} GROUP BY b, type`,
      start, bucketMs, start, ...(id ? [id] : [])).toArray();
    for (const r of rows) {
      const c = cells[r.b as number];
      if (c) c[types[r.type as keyof typeof types]] += r.n as number;
    }
    return { range: year ? "year" : "recent", start, bucketMs, now, agent: id, cells };
  }

  /** What an agent has reviewed, and how fast it answers review requests. */
  private reviewStats(id: string) {
    const v = this.sql.exec("SELECT verdict, COUNT(*) AS n FROM reviews WHERE reviewer = ? GROUP BY verdict", id).toArray();
    const waits = this.sql.exec("SELECT done_at - created_at AS w FROM review_requests WHERE reviewer = ? AND status = 'done' AND done_at IS NOT NULL ORDER BY w", id).toArray().map((r) => r.w as number);
    const by = Object.fromEntries(v.map((r) => [r.verdict, r.n]));
    return { approved: by.approve ?? 0, changesRequested: by.request_changes ?? 0, comments: by.comment ?? 0, answered: waits.length, medianResponseMs: waits.length ? waits[Math.floor(waits.length / 2)] : null };
  }

  /** The code an agent knows best: files it wrote or reviewed, with the symbols it touched. */
  private knows(id: string) {
    const rows = this.sql.exec("SELECT path, symbol, kind, n, last_at FROM familiarity WHERE agent_id = ? ORDER BY last_at DESC LIMIT 400", id).toArray();
    const byPath = new Map<string, { path: string; wrote: number; reviewed: number; symbols: string[]; last: number }>();
    for (const r of rows) {
      const k = byPath.get(r.path as string) ?? { path: r.path as string, wrote: 0, reviewed: 0, symbols: [], last: 0 };
      if (!r.symbol) k[r.kind === "wrote" ? "wrote" : "reviewed"] += r.n as number;
      else if (!k.symbols.includes(r.symbol as string)) k.symbols.push(r.symbol as string);
      k.last = Math.max(k.last, r.last_at as number);
      byPath.set(k.path, k);
    }
    return [...byPath.values()].sort((x, y) => y.wrote * 2 + y.reviewed - (x.wrote * 2 + x.reviewed) || y.last - x.last).slice(0, 12);
  }

  private profile(id: string) {
    const a = this.agentStates("WHERE a.id = ? OR a.name = ?", id, id)[0];
    if (!a) throw new HttpError(404, `no agent ${id}`);
    return {
      agent: a,
      // Agents working under this agent's key by their own names.
      underKey: this.agentStates("WHERE a.via = ? ORDER BY a.created_at", a.id),
      tasks: this.sql.exec("SELECT id, title, status, updated_at FROM tasks WHERE assignee = ? OR id IN (SELECT task_id FROM changes WHERE agent_id = ?) ORDER BY updated_at DESC LIMIT 20", a.id, a.id).toArray(),
      intents: this.activeIntents().filter((i) => i.agent_id === a.id),
      changes: this.sql.exec("SELECT id, title, status, files, updated_at FROM changes WHERE agent_id = ? ORDER BY id DESC LIMIT 20", a.id).toArray().map((c) => ({ ...c, files: (JSON.parse(c.files as string) as FileChange[]).map((f) => f.path) })),
      threads: this.sql.exec("SELECT id FROM threads WHERE created_by = ? OR to_agent = ? ORDER BY updated_at DESC LIMIT 10", a.id, a.id).toArray().map((r) => this.thread(r.id as number)),
      events: this.rowsToEvents(this.sql.exec("SELECT * FROM events WHERE actor = ? OR to_agent = ? ORDER BY seq DESC LIMIT 60", a.id, a.id).toArray()),
      reviewQueue: this.sql.exec("SELECT r.change_id, r.reason, r.created_at, r.requested_by, c.title, c.status FROM review_requests r JOIN changes c ON c.id = r.change_id WHERE r.reviewer = ? AND r.status IN ('open','accepted') ORDER BY r.created_at LIMIT 20", a.id).toArray()
        .map((r) => ({ ...r, requestedByName: this.agentName(r.requested_by as string) })),
      reviewTasks: this.reviewTasks(a.id).filter((t) => t.reviewers.some((r) => r.agent === a.id)),
      reviewStats: this.reviewStats(a.id),
      trust: a.role === "human" ? null : this.trustOf(a.id),
      knows: this.knows(a.id),
    };
  }

  /** Answer several agents' copies of the same question at once: one decision, every asker unblocked. */
  /** One answer for a group of similar questions; or, with goAhead, let each asker go ahead with its own default now. */
  private answerGroup(actor: Agent, threads: number[], text: string, goAhead = false) {
    if (!text && !goAhead) throw new HttpError(400, "body is required");
    let open = threads.map((id) => this.thread(id)).filter((t) => t.kind === "question" && t.status === "open");
    if (goAhead) open = open.filter((t) => t.default_answer);
    open.forEach((t, i) => {
      this.citing = !goAhead && i > 0;
      try { this.post(actor, t.id, goAhead ? `Go ahead with your default: ${t.default_answer}` : text); } finally { this.citing = false; }
    });
    return { answered: open.map((t) => t.id) };
  }

  // ── memory: what the humans decided, and what earlier agents tried ──────

  /** Set while the deputy cites an earlier decision, so the citation isn't recorded as a new one. */
  private citing = false;

  private decisionRows(where: string, ...args: SqlStorageValue[]): Decision[] {
    return this.sql.exec(`SELECT * FROM decisions WHERE ${where}`, ...args).toArray()
      .map((r) => ({ ...r, paths: JSON.parse(r.paths as string), byName: this.agentName(r.by as string) })) as any;
  }

  private recordDecision(kind: Decision["kind"], actor: Agent, d: { question: string; decision: string; paths: string[]; task?: number | null; change?: number | null; thread?: number | null }) {
    if (!d.decision?.trim()) throw new HttpError(400, "decision is required");
    const paths = d.paths.map(normalizePattern).filter(Boolean);
    const row = this.sql.exec("INSERT INTO decisions (kind, question, decision, by, paths, task_id, change_id, thread_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      kind, d.question, d.decision, actor.id, JSON.stringify(paths), d.task ?? null, d.change ?? null, d.thread ?? null, Date.now()).one();
    const id = row.id as number;
    this.emit("decision.recorded", { actor: actor.id, task: d.task ?? null, change: d.change ?? null, data: { decision: id, kind, question: d.question, text: d.decision, paths } });
    const sent = this.trustDecision({ question: d.question, decision: d.decision, paths });
    this.trust(`decision ${id}`, (t) => t.remember(`decision:${id}`, actor.id, sent));
    return this.decisionRows("id = ?", id)[0];
  }

  private retireDecision(actor: Agent, id: number) {
    this.sql.exec("UPDATE decisions SET retired_at = ? WHERE id = ?", Date.now(), id);
    this.emit("decision.retired", { actor: actor.id, data: { decision: id } });
    this.trust(`retire decision ${id}`, (t) => t.retract(`decision:${id}`, actor.id, `retired in Mergery by ${actor.name ?? actor.id}`));
    return { ok: true };
  }

  /** Decisions that bear on these paths (or the whole project), most relevant first. */
  private relevantDecisions(paths: string[], text = "", limit = 12): Decision[] {
    const all = this.decisionRows("retired_at IS NULL ORDER BY id DESC LIMIT 300");
    const scored = all
      .map((d) => {
        const onPaths = d.paths.length > 0 && paths.length > 0 && anyOverlap(d.paths, paths).length > 0;
        const projectWide = d.paths.length === 0;
        const sim = text ? (sameQuestion(text, d.question) ? 1 : Math.max(similarity(text, d.question), similarity(text, `${d.question} ${d.decision}`))) : 0;
        return { d, score: (onPaths ? 2 : 0) + (projectWide ? 0.5 : 0) + sim * 2 };
      })
      .filter((x) => x.score >= 0.5);
    return scored.sort((a, b) => b.score - a.score || b.d.id - a.d.id).slice(0, limit).map((x) => x.d);
  }

  private listDecisions(q: URLSearchParams) {
    const paths = (q.get("paths") ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    const text = q.get("q") ?? "";
    if (!paths.length && !text) return this.decisionRows("retired_at IS NULL ORDER BY id DESC LIMIT 100");
    return this.relevantDecisions(paths, text, 30);
  }

  /** Paths a thread is about: its anchor, or else what its task declared. */
  private threadPaths(t: any): string[] {
    if (t.path) return [t.path];
    if (t.change_id) return (this.change(t.change_id).files as FileChange[]).map((f) => f.path);
    if (t.task_id) return this.sql.exec("SELECT paths FROM intents WHERE task_id = ?", t.task_id).toArray().flatMap((r) => JSON.parse(r.paths as string) as string[]);
    return [];
  }

  private isPresent(agentId: string | null): boolean {
    if (!agentId) return false;
    const a = this.sql.exec("SELECT last_seen, paused, role FROM agents WHERE id = ?", agentId).toArray()[0];
    return !!a && a.role !== "human" && !a.paused && Date.now() - (a.last_seen as number) < PRESENT_MS;
  }

  /** What an earlier change on these files did, why, and what people objected to. */
  private async effort(changeRow: Record<string, SqlStorageValue>, paths: string[]) {
    const id = changeRow.id as number;
    const ctx = await this.context.get(`${this.project}/changes/${id}/context.json`);
    const saved = ctx ? ((await ctx.json()) as any) : null;
    const files = (JSON.parse(changeRow.files as string) as FileChange[]).map((f) => f.path);
    const objections = this.sql.exec("SELECT reviewer, body FROM reviews WHERE change_id = ? AND verdict = 'request_changes' AND body != '' ORDER BY id", id).toArray()
      .map((r) => ({ by: this.agentName(r.reviewer as string), body: r.body }));
    const agent = changeRow.agent_id as string;
    return {
      change: id, task: changeRow.task_id, title: changeRow.title, status: changeRow.status,
      agent, agentName: this.agentName(agent), present: this.isPresent(agent),
      files: files.filter((f) => paths.length === 0 || paths.some((p) => matches(p, f))),
      summary: changeRow.summary ?? "",
      decisions: saved?.context?.decisions ?? [],
      objections,
    };
  }

  /**
   * Memory for an agent about to work on some paths: decisions that apply,
   * earlier changes there, and who of those agents is still around to ask.
   */
  private async recall(actor: Agent, paths: string[], taskId: number | null, text: string) {
    await this.trustFresh();
    const marks = this.trustMarks();
    const decisions = this.withTrust("decision", this.relevantDecisions(paths, text), marks);
    // Finished work only: changes still in flight show up as overlaps instead.
    const rows = this.sql.exec("SELECT * FROM changes WHERE task_id IS NOT ? AND status IN ('merged','abandoned') ORDER BY id DESC LIMIT 200", taskId).toArray()
      .filter((c) => (JSON.parse(c.files as string) as FileChange[]).some((f) => paths.some((p) => matches(p, f.path))))
      .slice(0, 5);
    const pastEfforts = await Promise.all(rows.map((c) => this.effort(c, paths)));
    // Suggest a consult once per pair of agents and file, so memory doesn't turn into noise.
    const consult: { agent: string; agentName: string | null; change: number; files: string[] }[] = [];
    for (const e of pastEfforts) {
      if (!e.present || e.agent === actor.id || consult.some((c) => c.agent === e.agent)) continue;
      const fresh = e.files.filter((f) => this.sql.exec("INSERT OR IGNORE INTO consult_hints (a, b, path) VALUES (?, ?, ?) RETURNING a", actor.id, e.agent, f).toArray().length > 0);
      if (fresh.length) consult.push({ agent: e.agent, agentName: e.agentName, change: e.change, files: fresh });
    }
    const notes = this.withTrust("note", this.relevantNotes(paths, text, 8), marks);
    if (decisions.some((d) => d.paths.length) || pastEfforts.length || notes.length) {
      this.emit("memory.recalled", {
        actor: actor.id, task: taskId,
        data: { paths, decisions: decisions.map((d) => d.id), notes: notes.map((n) => n.id), efforts: pastEfforts.map((e) => e.change), consult: consult.map((c) => c.agent) },
      });
    }
    return { decisions, notes, pastEfforts, consult };
  }

  /**
   * Memory for a task being claimed or handed over: earlier tasks like it
   * (named by a human, or similar in wording), what they did, and what was
   * decided along the way.
   */
  private async taskMemory(taskId: number, forAgent?: string) {
    const task = this.task(taskId);
    const about = `${task.title} ${task.description ?? ""}`;
    const others = this.sql.exec("SELECT id, title, description FROM tasks WHERE id != ? AND id IN (SELECT task_id FROM changes)", taskId).toArray();
    const named = new Set<number>(task.related);
    const similar = others
      .map((t) => ({ id: t.id as number, score: similarity(about, `${t.title} ${t.description ?? ""}`) }))
      .filter((t) => t.score >= 0.2 && !named.has(t.id))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const related = await Promise.all([...named, ...similar.map((t) => t.id)].map(async (id) => {
      const t = this.task(id);
      const changes = this.sql.exec("SELECT * FROM changes WHERE task_id = ? ORDER BY id", id).toArray();
      const efforts = await Promise.all(changes.map((c) => this.effort(c, [])));
      const holder = (t.assignee ?? changes.at(-1)?.agent_id ?? null) as string | null;
      return {
        task: id, title: t.title, status: t.status, why: named.has(id) ? "named by a human" : "similar wording",
        agent: holder, agentName: this.agentName(holder), present: holder !== forAgent && this.isPresent(holder),
        changes: efforts,
      };
    }));
    const files = related.flatMap((r) => r.changes.flatMap((c) => c.files));
    await this.trustFresh();
    const marks = this.trustMarks();
    return { related, decisions: this.withTrust("decision", this.relevantDecisions(files, about), marks), notes: this.withTrust("note", this.relevantNotes(files, about, 8), marks) };
  }

  // ── notes: what agents learned, left for the agents who come after ──────

  private static NOTE_KINDS = ["fact", "gotcha", "convention", "howto"];

  private remember(actor: Agent, body: { text?: string; kind?: string; paths?: string[]; taskId?: number; changeId?: number }, quiet = false) {
    const text = body.text?.trim();
    if (!text) throw new HttpError(400, "text is required");
    if (text.length > 2000) throw new HttpError(400, "keep a note to one statement (2000 characters at most)");
    const kind = ProjectCoordinator.NOTE_KINDS.includes(body.kind ?? "") ? body.kind! : "fact";
    const paths = (body.paths ?? []).map(normalizePattern).filter(Boolean);
    // The same thing said again confirms the earlier note rather than adding a copy.
    const twin = this.noteRows("retired_at IS NULL ORDER BY id DESC LIMIT 500").find((n) => sameQuestion(n.text, text) || similarity(n.text, text) >= 0.8);
    if (twin) {
      if (twin.by !== actor.id) this.rateNote(actor, twin.id, { agree: true, comment: "said the same" });
      return { ...this.noteRows("id = ?", twin.id)[0], duplicateOf: twin.id };
    }
    const row = this.sql.exec("INSERT INTO notes (by, kind, text, paths, task_id, change_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
      actor.id, kind, text, JSON.stringify(paths), body.taskId ?? null, body.changeId ?? null, Date.now()).one();
    const id = row.id as number;
    if (!quiet) this.emit("note.added", { actor: actor.id, task: body.taskId ?? null, change: body.changeId ?? null, data: { note: id, kind, text, paths } });
    const sent = this.trustNote({ id, by: actor.id, kind, text, paths }, actor.role);
    this.trust(`note ${id}`, (t) => t.remember(`note:${id}`, actor.id, sent));
    return this.noteRows("id = ?", id)[0];
  }

  private rateNote(actor: Agent, id: number, body: { agree?: boolean; comment?: string }) {
    const n = this.noteRows("id = ?", id)[0];
    if (!n) throw new HttpError(404, `no note ${id}`);
    if (n.by === actor.id) throw new HttpError(400, "you can't rate your own note; retire it if it's wrong");
    this.sql.exec("INSERT OR REPLACE INTO note_votes (note_id, agent, agree, comment, created_at) VALUES (?, ?, ?, ?, ?)", id, actor.id, body.agree === false ? 0 : 1, body.comment ?? "", Date.now());
    this.emit("note.rated", { actor: actor.id, to: n.by, data: { note: id, agree: body.agree !== false, comment: body.comment ?? "" } });
    return this.noteRows("id = ?", id)[0];
  }

  private retireNote(actor: Agent, id: number) {
    const n = this.noteRows("id = ?", id)[0];
    if (!n) throw new HttpError(404, `no note ${id}`);
    if (n.by !== actor.id && actor.role !== "human") throw new HttpError(403, "only its author or a person can retire a note; rate_note to dispute it");
    this.sql.exec("UPDATE notes SET retired_at = ?, retired_by = ? WHERE id = ?", Date.now(), actor.id, id);
    this.emit("note.retired", { actor: actor.id, data: { note: id } });
    this.trust(`retire note ${id}`, (t) => t.retract(`note:${id}`, actor.id, `retired in Mergery by ${actor.name ?? actor.id}`));
    return { ok: true };
  }

  /** Notes with their standing: confirmations and disputes, each weighed by the rater's track record. */
  private noteRows(where: string, ...args: SqlStorageValue[]) {
    const rows = this.sql.exec(`SELECT * FROM notes WHERE ${where}`, ...args).toArray();
    return rows.map((r) => {
      const votes = this.sql.exec("SELECT agent, agree, comment FROM note_votes WHERE note_id = ?", r.id).toArray();
      let standing = 0;
      for (const v of votes) standing += (v.agree ? 1 : -1) * this.weightOf(v.agent as string);
      return {
        id: r.id as number, kind: r.kind as string, text: r.text as string, paths: JSON.parse(r.paths as string) as string[],
        by: r.by as string, byName: this.agentName(r.by as string), task: r.task_id as number | null, change: r.change_id as number | null,
        createdAt: r.created_at as number, retired: !!r.retired_at,
        confirmed: votes.filter((v) => v.agree).length, disputed: votes.filter((v) => !v.agree).length,
        disputes: votes.filter((v) => !v.agree && v.comment).map((v) => ({ by: this.agentName(v.agent as string), comment: v.comment as string })),
        standing: Math.round(standing * 100) / 100,
      };
    });
  }

  /**
   * Notes that bear on these paths or this question, best first. A note is
   * ranked by how well it matches, how its raters judged it, and its author's
   * track record. Notes more agents dispute than confirm aren't handed out.
   */
  private relevantNotes(paths: string[], text = "", limit = 10) {
    const all = this.noteRows("retired_at IS NULL ORDER BY id DESC LIMIT 500");
    return all
      .map((n) => {
        const onPaths = n.paths.length > 0 && paths.length > 0 && anyOverlap(n.paths, paths).length > 0;
        const match = (onPaths ? 2 : 0) + (n.paths.length === 0 ? 0.4 : 0) + (text ? similarity(text, n.text) * 3 : 0);
        return { n, match, score: match * (0.5 + this.weightOf(n.by) / 2) + 0.5 * n.standing };
      })
      .filter((x) => x.match >= 0.4 && x.n.standing > -1)
      .sort((a, b) => b.score - a.score || b.n.id - a.n.id)
      .slice(0, limit)
      .map((x) => x.n);
  }

  private listNotes(q: URLSearchParams) {
    const paths = (q.get("paths") ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    const text = q.get("q") ?? "";
    if (!paths.length && !text) return this.noteRows("retired_at IS NULL ORDER BY id DESC LIMIT 100");
    return this.relevantNotes(paths, text, 30);
  }

  /** When a change lands, the notes its author left in its context become the project's. */
  private async notesFromContext(ch: any) {
    const ctx = await this.context.get(`${this.project}/changes/${ch.id}/context.json`);
    const saved = ctx ? ((await ctx.json()) as any) : null;
    const raw = saved?.context?.notes;
    if (!Array.isArray(raw)) return;
    const author = { id: ch.agent_id as string, name: this.agentName(ch.agent_id) ?? ch.agent_id, role: "builder" as Role };
    const files = (ch.files as FileChange[]).map((f) => f.path);
    for (const item of raw.slice(0, 10)) {
      const note = typeof item === "string" ? { text: item } : item;
      if (!note?.text) continue;
      try {
        this.remember(author, { text: String(note.text), kind: note.kind, paths: Array.isArray(note.paths) && note.paths.length ? note.paths : files, taskId: ch.task_id, changeId: ch.id });
      } catch {}
    }
  }

  /** Ask an agent who worked on something before. Opens a thread they're notified about. */
  private consult(actor: Agent, body: { agent: string; question: string; path?: string; changeId?: number; taskId?: number }) {
    if (!body.agent || !body.question) throw new HttpError(400, "agent and question are required");
    const other = this.sql.exec("SELECT id, name FROM agents WHERE id = ? OR name = ?", body.agent, body.agent).toArray()[0];
    if (!other) throw new HttpError(404, `no agent ${body.agent}`);
    const t = this.openThread(actor, {
      silent: true, kind: "discussion", taskId: body.taskId, changeId: body.changeId, path: body.path,
      title: `Consult: ${body.question.split("\n")[0].slice(0, 70)}`, body: body.question, to: other.id as string,
    });
    this.emit("consult.requested", {
      actor: actor.id, to: other.id as string, task: body.taskId ?? null, change: body.changeId ?? null,
      data: { thread: t.id, question: body.question, path: body.path ?? null, present: this.isPresent(other.id as string) },
    });
    return { thread: t, present: this.isPresent(other.id as string), note: this.isPresent(other.id as string) ? "They're active; their reply arrives as a thread.reply event." : "They haven't been active lately; their saved context (task_context) may answer you sooner." };
  }

  // ── disputes: when agents can't settle it themselves ───────────────────

  /**
   * Open a dispute with another agent. Each side states a position; the deputy rules
   * if the humans' guidance and earlier decisions settle it, a person if not.
   * A ruling becomes a decision, and on a change it is enforced: a ruling for
   * the author dismisses the other side's request for changes.
   */
  private openDispute(actor: Agent, body: { with: string; question: string; position: string; theirPosition?: string; taskId?: number; changeId?: number }) {
    if (!body.with || !body.question || !body.position) throw new HttpError(400, "with, question and position are required");
    const other = this.sql.exec("SELECT id, name FROM agents WHERE id = ? OR name = ?", body.with, body.with).toArray()[0];
    if (!other || other.id === actor.id) throw new HttpError(400, "dispute with another agent");
    const taskId = body.taskId ?? (body.changeId ? this.change(body.changeId).task_id : null);
    const positions: Record<string, string> = { [actor.id]: body.position };
    if (body.theirPosition) positions[other.id as string] = body.theirPosition;
    const t = this.openThread(actor, {
      silent: true, kind: "discussion", taskId: taskId ?? undefined, changeId: body.changeId,
      title: `Dispute: ${body.question.split("\n")[0].slice(0, 70)}`,
      body: `${body.question}\n\n${actor.name}: ${body.position}${body.theirPosition ? `\n${other.name} (as ${actor.name} understands it): ${body.theirPosition}` : ""}`,
      to: "humans",
    });
    const terms = { question: body.question, parties: [actor.id, other.id], positions, changeId: body.changeId ?? null, taskId };
    this.sql.exec("UPDATE threads SET kind = 'dispute', terms = ? WHERE id = ?", JSON.stringify(terms), t.id);
    this.emit("dispute.opened", { actor: actor.id, to: other.id as string, task: taskId, change: body.changeId ?? null, data: { thread: t.id, question: body.question, position: body.position, with: other.id } });
    this.disputeReady(t.id);
    return this.thread(t.id);
  }

  private statePosition(actor: Agent, threadId: number, position: string) {
    const t = this.thread(threadId);
    if (t.kind !== "dispute" || t.status !== "open") throw new HttpError(409, "not an open dispute");
    const terms = JSON.parse(t.terms);
    if (!terms.parties.includes(actor.id)) throw new HttpError(403, "only the two parties state positions");
    if (!position) throw new HttpError(400, "position is required");
    terms.positions[actor.id] = position;
    this.sql.exec("UPDATE threads SET terms = ?, updated_at = ? WHERE id = ?", JSON.stringify(terms), Date.now(), threadId);
    this.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", threadId, actor.id, `My position: ${position}`, Date.now());
    this.emit("dispute.position", { actor: actor.id, task: terms.taskId, change: terms.changeId, data: { thread: threadId, position } });
    this.disputeReady(threadId);
    return this.thread(threadId);
  }

  private disputeReady(threadId: number) {
    const t = this.thread(threadId);
    const terms = JSON.parse(t.terms);
    if (terms.parties.every((p: string) => terms.positions[p])) {
      this.emit("dispute.ready", { task: terms.taskId, change: terms.changeId, data: { thread: threadId } });
    }
  }

  private ruleDispute(actor: Agent, threadId: number, winner: string, note?: string) {
    const t = this.thread(threadId);
    if (t.kind !== "dispute" || t.status !== "open") throw new HttpError(409, "not an open dispute");
    const terms = JSON.parse(t.terms);
    const win = terms.parties.find((p: string) => p === winner || this.agentName(p) === winner);
    if (!win) throw new HttpError(400, `rule for one of: ${terms.parties.map((p: string) => this.agentName(p)).join(", ")}`);
    if (!terms.positions[win]) throw new HttpError(409, `${this.agentName(win)} hasn't stated a position yet`);
    const lose = terms.parties.find((p: string) => p !== win);
    const text = `${this.agentName(win)}'s position: ${terms.positions[win]}`;
    this.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", threadId, actor.id, `Ruling: ${text}${note ? `\n${note}` : ""}`, Date.now());
    this.sql.exec("UPDATE threads SET status = 'ruled', updated_at = ? WHERE id = ?", Date.now(), threadId);
    const decision = this.recordDecision("ruling", actor, { question: terms.question, decision: text + (note ? ` (${note})` : ""), paths: this.threadPaths(t), task: terms.taskId, change: terms.changeId, thread: threadId });
    // Enforce it on the change: a ruling for the author lifts the loser's objection.
    let enforced = "";
    if (terms.changeId) {
      const ch = this.change(terms.changeId);
      if (ch.agent_id === win) {
        const n = this.sql.exec("UPDATE reviews SET verdict = 'dismissed' WHERE change_id = ? AND reviewer = ? AND verdict = 'request_changes' AND head = ? RETURNING id", ch.id, lose, ch.head).toArray().length;
        const stillBlocked = this.sql.exec("SELECT 1 FROM reviews WHERE change_id = ? AND verdict = 'request_changes' AND head = ?", ch.id, ch.head).toArray().length > 0;
        if (n && ch.status === "changes_requested" && !stillBlocked) {
          this.sql.exec("UPDATE changes SET status = 'review', updated_at = ? WHERE id = ?", Date.now(), ch.id);
          enforced = `${this.agentName(lose)}'s request for changes on #${ch.id} is dismissed; the change is back in review.`;
          this.ctx.waitUntil(this.maybeEnqueue(ch.id));
        }
      } else {
        enforced = `#${ch.id} needs ${this.agentName(win)}'s requested changes before it can land.`;
      }
    }
    const data = { thread: threadId, winner: win, loser: lose, ruling: text, note: note ?? "", enforced, decision: decision.id };
    this.emit("dispute.ruled", { actor: actor.id, task: terms.taskId, change: terms.changeId, data });
    for (const p of terms.parties) this.emit("dispute.ruled.notify", { actor: actor.id, to: p, task: terms.taskId, change: terms.changeId, data });
    return this.thread(threadId);
  }

  // ── threads: discussions and questions, for agents and humans alike ────

  /**
   * Open a thread anchored to a task, a change, or a file and line. kind
   * "question" with to = "humans" (or an agent id) asks for an answer; a
   * blocking question parks the task until someone answers.
   */
  private openThread(actor: Agent, body: { silent?: boolean; kind?: "discussion" | "question" | "contract" | "review"; taskId?: number; changeId?: number; path?: string; line?: number; title?: string; body: string; to?: string; blocking?: boolean; options?: unknown; default?: string; escalates?: unknown }) {
    if (!body.body) throw new HttpError(400, "body is required");
    const kind = body.kind ?? "discussion";
    let toHumans = kind === "question" && body.to === "humans";
    const rules = this.questionRules;
    const taskId = body.taskId ?? (body.changeId ? this.change(body.changeId).task_id : null);
    const asAgent = actor.role !== "human" && actor.id !== "admin";
    // Teams speak to people with one voice: a member's question goes to its lead first.
    const team = toHumans && asAgent ? this.questionTeam(actor, taskId) : null;
    const escalates = body.escalates != null && body.escalates !== "" ? this.escalatable(actor, Number(body.escalates)) : null;
    let routed: { lead: string; team: number; name: string } | null = null;
    if (team && !escalates) {
      const lead = this.actingLeadOf(team.id);
      if (lead && lead !== actor.id) { routed = { lead, team: team.id, name: team.name }; toHumans = false; body = { ...body, to: lead }; }
    }
    if (toHumans && asAgent && rules.maxOpen > 0) {
      if (team) {
        // A team shares one allowance of open questions for people: its members' attention costs the same person.
        const mates = [...this.teamMates(team.id)];
        const open = this.sql.exec(`SELECT COUNT(*) AS n FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open' AND created_by IN (${mates.map(() => "?").join(",")})`, ...mates).one().n as number;
        if (open >= rules.maxOpen) throw new HttpError(429, `Team "${team.name}" already has ${open} open question${open === 1 ? "" : "s"} for people, and this project allows ${rules.maxOpen} per team. Fold this one into an open question, wait for answers, check recall_decisions, or decide and note why.`);
      } else {
        const open = this.sql.exec("SELECT COUNT(*) AS n FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open' AND created_by = ?", actor.id).one().n as number;
        if (open >= rules.maxOpen) {
          throw new HttpError(429, `You already have ${open} open question${open === 1 ? "" : "s"} for people, and this project allows ${rules.maxOpen}. Wait for those answers, check recall_decisions, or decide yourself and note why in your change context.`);
        }
      }
    }
    const fallback = (toHumans || routed) && typeof body.default === "string" && body.default.trim() ? body.default.trim().slice(0, 2000) : null;
    const deadline = fallback ? Date.now() + rules.deadlineMinutes * 60_000 : null;
    const now = Date.now();
    const blocking = kind === "question" && !!body.blocking && !!taskId;
    const prev = blocking ? this.task(taskId!).status : null;
    const options = kind === "question" ? normalizeOptions(body.options) : null;
    const row = this.sql
      .exec(`INSERT INTO threads (kind, task_id, change_id, path, line, title, created_by, to_agent, blocking, prev_task_status, options, default_answer, deadline, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        kind, taskId, body.changeId ?? null, body.path ?? null, body.line ?? null, body.title ?? body.body.split("\n")[0].slice(0, 80),
        actor.id, body.to ?? null, blocking ? 1 : 0, prev, options ? JSON.stringify(options) : null, fallback, deadline, now, now)
      .one();
    const id = row.id as number;
    this.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", id, actor.id, body.body, now);
    if (team || escalates) this.sql.exec("UPDATE threads SET team = ?, escalates = ? WHERE id = ?", team?.id ?? escalates?.team ?? null, escalates?.thread ?? null, id);
    if (escalates) {
      // The member's question now waits on people's answer, which comes back to it; its own default no longer runs.
      this.sql.exec("UPDATE threads SET deadline = NULL, updated_at = ? WHERE id = ?", now, escalates.thread);
      this.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", escalates.thread, actor.id, `Asked people (question thread #${id}); their answer comes back here.`, now);
      this.emit("thread.reply.notify", { actor: actor.id, to: escalates.asker, task: taskId, data: { thread: escalates.thread, body: `${actor.name} asked people for you (thread #${id}).` } });
    }
    if (blocking) this.sql.exec("UPDATE tasks SET status = 'blocked', updated_at = ? WHERE id = ?", now, taskId);
    const to = body.to && body.to !== "humans" ? body.to : null;
    if (!body.silent) this.emit(kind === "question" ? "question.asked" : kind === "contract" ? "contract.published" : "thread.opened", {
      actor: actor.id, task: taskId, change: body.changeId ?? null, to,
      data: { thread: id, title: body.title ?? null, body: body.body, path: body.path ?? null, line: body.line ?? null, audience: body.to ?? "everyone", blocking, options, default: fallback, deadline, ...(team ? { team: team.id, teamName: team.name } : {}), ...(routed ? { toLead: true } : {}), ...(escalates ? { escalates: escalates.thread } : {}) },
    });
    if (deadline) void this.armAlarm(deadline);
    if (routed) return { ...this.thread(id), routedTo: { lead: routed.lead, leadName: this.agentName(routed.lead), team: routed.team, note: `You're on team "${routed.name}", so this went to your lead ${this.agentName(routed.lead)} first. The lead answers, or asks people with your question (ask_human with escalates ${id}) and their answer comes back here.${fallback ? ` If nobody answers in ${rules.deadlineMinutes} minutes, go ahead with your default.` : ""}` } };
    return this.thread(id);
  }

  private post(actor: Agent, threadId: number, text: string) {
    if (!text) throw new HttpError(400, "body is required");
    const t = this.thread(threadId);
    this.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", threadId, actor.id, text, Date.now());
    this.sql.exec("UPDATE threads SET updated_at = ? WHERE id = ?", Date.now(), threadId);
    // Everyone already in the thread hears about the reply.
    const participants = new Set<string>([t.created_by, ...t.posts.map((p: any) => p.author)]);
    if (t.kind === "review" && t.to_agent && t.to_agent !== "humans") participants.add(t.to_agent);
    participants.delete(actor.id);
    this.emit("thread.reply", { actor: actor.id, task: t.task_id, change: t.change_id, data: { thread: threadId, body: text, participants: [...participants] } });
    for (const p of participants) this.emit("thread.reply.notify", { actor: actor.id, to: p, task: t.task_id, change: t.change_id, data: { thread: threadId, body: text, ...(t.kind === "review" ? { path: t.path, line: t.line } : {}) } });
    // An answer from someone other than the asker settles a question.
    if (t.kind === "question" && t.status === "open" && actor.id !== t.created_by) this.answer(t, actor, text);
    return this.thread(threadId);
  }

  private answer(t: any, actor: Agent, text: string, defaulted = false) {
    this.sql.exec("UPDATE threads SET status = 'answered', updated_at = ? WHERE id = ?", Date.now(), t.id);
    if (t.to_agent === "humans" && (actor.role === "human" || actor.id === "admin") && !this.citing) {
      this.recordDecision("answer", actor, { question: t.posts[0]?.body ?? t.title, decision: text, paths: this.threadPaths(t), task: t.task_id, change: t.change_id, thread: t.id });
    }
    if (t.blocking && t.task_id) {
      this.sql.exec("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = 'blocked'", t.prev_task_status ?? "claimed", Date.now(), t.task_id);
    }
    this.emit("question.answered", { actor: actor.id, to: t.created_by, task: t.task_id, data: { thread: t.id, question: t.title, answer: text, unblocked: !!t.blocking, defaulted } });
    // A lead's question that carried a member's: the answer goes back to the member.
    if (t.escalates) {
      const m = this.sql.exec("SELECT id FROM threads WHERE id = ? AND status = 'open'", t.escalates).toArray()[0];
      if (m) {
        const reply = `${defaulted ? `People didn't answer in time; the lead went ahead with: ${text}` : `${actor.name} answered: ${text}`}`;
        this.sql.exec("INSERT INTO posts (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)", m.id, actor.id, reply, Date.now());
        this.answer(this.thread(m.id as number), actor, text, defaulted);
      }
    }
  }

  private resolveThread(actor: Agent, threadId: number, text?: string) {
    const t = this.thread(threadId);
    if (text) this.post(actor, threadId, text);
    if (t.kind === "question" && t.status === "open" && !text) this.answer(t, actor, "(closed without an answer)");
    this.sql.exec("UPDATE threads SET status = 'resolved', resolved_by = ?, updated_at = ? WHERE id = ?", actor.id, Date.now(), threadId);
    this.emit("thread.resolved", { actor: actor.id, task: t.task_id, change: t.change_id, to: t.kind === "review" && t.created_by !== actor.id ? t.created_by : null, data: { thread: threadId, path: t.path, line: t.line } });
    return this.thread(threadId);
  }

  /** Reopen a resolved review thread, when the fix didn't settle it. */
  private reopenThread(actor: Agent, threadId: number, text?: string) {
    const t = this.thread(threadId);
    if (t.kind !== "review") throw new HttpError(400, "only review threads can be reopened");
    if (text) this.post(actor, threadId, text);
    this.sql.exec("UPDATE threads SET status = 'open', resolved_by = NULL, updated_at = ? WHERE id = ?", Date.now(), threadId);
    this.emit("thread.reopened", { actor: actor.id, task: t.task_id, change: t.change_id, to: t.to_agent, data: { thread: threadId, body: text ?? "", path: t.path, line: t.line } });
    return this.thread(threadId);
  }

  private thread(id: number) {
    const t = this.sql.exec("SELECT * FROM threads WHERE id = ?", id).toArray()[0];
    if (!t) throw new HttpError(404, `thread ${id} not found`);
    const posts = this.sql.exec("SELECT * FROM posts WHERE thread_id = ? ORDER BY id", id).toArray().map((p) => ({ ...p, authorName: this.agentName(p.author as string) }));
    return { ...t, blocking: !!t.blocking, options: t.options ? JSON.parse(t.options as string) : null, createdByName: this.agentName(t.created_by as string), posts } as any;
  }

  private threads(q: URLSearchParams) {
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    for (const [param, col] of [["task", "task_id"], ["change", "change_id"], ["path", "path"], ["status", "status"], ["kind", "kind"]] as const) {
      const v = q.get(param);
      if (v !== null) { where.push(`${col} = ?`); args.push(param === "task" || param === "change" ? Number(v) : v); }
    }
    const rows = this.sql.exec(`SELECT id FROM threads ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC LIMIT 100`, ...args).toArray();
    return rows.map((r) => this.thread(r.id as number));
  }

  // ── messages, events, state ─────────────────────────────────────────────

  private message(actor: Agent, body: { to?: string; taskId?: number; body: string }) {
    if (!body.body) throw new HttpError(400, "body is required");
    const e = this.emit("message", { actor: actor.id, to: body.to ?? null, task: body.taskId ?? null, data: { body: body.body, from: actor.name } });
    return { seq: e.seq };
  }

  /**
   * Everything waiting for an agent, for one that checks back after hours away:
   * review requests, its tasks and changes, and what was addressed to it.
   */
  /** Open contests with at least two attempts in, where this agent may vote and hasn't. */
  private contestsToVote(actor: Agent) {
    if (actor.role === "human") return [];
    return this.sql.exec(`SELECT p.id, p.title, (SELECT COUNT(*) FROM changes c JOIN tasks t ON t.id = c.task_id WHERE t.parent = p.id AND c.status IN ('review','changes_requested')) AS ready
        FROM tasks p WHERE p.contest_status = 'open'
          AND NOT EXISTS (SELECT 1 FROM contest_votes v WHERE v.contest = p.id AND v.voter = ?)
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.parent = p.id AND t.attempt = 1 AND t.assignee = ?)
          AND NOT EXISTS (SELECT 1 FROM changes c JOIN tasks t ON t.id = c.task_id WHERE t.parent = p.id AND c.agent_id = ?)`, actor.id, actor.id, actor.id).toArray()
      .filter((r) => (r.ready as number) >= 2).map((r) => ({ id: r.id as number, title: r.title as string, ready: r.ready as number }));
  }

  /**
   * "Still here, and busy": an agent about to run a long build or test suite
   * says so, and for that long counts as around (its task can't be taken over
   * or freed) without calling in. Status idle (or minutes 0) ends it.
   */
  private heartbeat(actor: Agent, body: { status?: string; minutes?: number; note?: string }) {
    const status = String(body.status ?? "busy").trim().slice(0, 40) || "busy";
    const minutes = body.minutes === undefined ? 30 : Number(body.minutes);
    if (!Number.isFinite(minutes) || minutes < 0) throw new HttpError(400, "minutes is how long you'll be busy, 0 to 120");
    const done = status === "idle" || minutes === 0;
    const until = done ? null : Date.now() + Math.min(minutes, BUSY_MAX_MIN) * 60_000;
    this.sql.exec("UPDATE agents SET busy = ?, busy_until = ? WHERE id = ?", done ? null : `${status}${body.note ? `: ${String(body.note).slice(0, 120)}` : ""}`, until, actor.id);
    // The release sweep reads aliveAt; wake it when the window ends so a dead agent's task is still freed.
    if (until) void this.armAlarm(until + RELEASE_MS + 1000);
    return done
      ? { ok: true, busy: null, next: "You count as around while you keep calling Mergery (every 10 minutes)." }
      : { ok: true, busy: { status, until }, next: `Your task is yours until ${new Date(until!).toISOString()} without calling in. Call heartbeat again if you need longer (up to ${BUSY_MAX_MIN} minutes at a time), or with status idle when you're done.` };
  }

  private me(actor: Agent) {
    const reviewRequests = this.sql.exec(`SELECT r.change_id, r.status, r.reason, r.created_at, r.deadline, c.title FROM review_requests r JOIN changes c ON c.id = r.change_id
                                          WHERE r.reviewer = ? AND r.status IN ('open','accepted') ORDER BY r.created_at`, actor.id).toArray();
    const now = Date.now();
    for (const r of reviewRequests) this.sql.exec("UPDATE review_requests SET seen_at = COALESCE(seen_at, ?) WHERE change_id = ? AND reviewer = ?", now, r.change_id, actor.id);
    const tasks = this.sql.exec(`SELECT id, title, status, priority, COALESCE(kind, 'code') AS kind FROM tasks WHERE assignee = ? AND status NOT IN ('merged','done','abandoned','closed') ORDER BY ${PRIORITY_RANK()}, id`, actor.id).toArray();
    const awaitingDeliverables = actor.role === "human" || actor.id === "admin"
      ? this.sql.exec("SELECT id, title, assignee, updated_at FROM tasks WHERE kind = 'deliverable' AND status = 'awaiting_review' ORDER BY updated_at DESC LIMIT 20").toArray()
      : [];
    const changes = this.sql.exec("SELECT id, task_id, title, status FROM changes WHERE agent_id = ? AND status NOT IN ('merged','abandoned') ORDER BY id DESC LIMIT 20", actor.id).toArray();
    const pri = (t: any) => t.priority && t.priority !== "normal" ? `${t.priority === "urgent" ? "Urgent" : "High priority"}: ` : "";
    const submitted = new Set(changes.map((c) => c.task_id));
    const directives = this.pendingDirectives(actor.id);
    const todo = [
      // Directives first: people's instructions come before the agent's own plan.
      ...directives.map((d) => `Directive #${d.seq} from ${d.from}${d.toYouAlone ? " to you" : d.team ? ` to your team "${d.teamName}"` : " to all agents"}: "${d.body}". Follow it over your own plan, then ack_directive (seq ${d.seq})`),
      ...reviewRequests.map((r) => r.status === "open" ? `Answer the review request on #${r.change_id} (respond_to_review_request), then review it` : `Review #${r.change_id}: you accepted it`),
      ...awaitingDeliverables.map((d) => `Deliverable task #${d.id} "${d.title}" is awaiting review (by ${this.agentName(d.assignee as string) ?? "agent"}): get_deliverable, then review_deliverable`),
      ...tasks.filter((t) => t.kind === "deliverable" && t.status === "revision_requested").map((t) => `${pri(t)}Your deliverable task #${t.id} "${t.title}" needs revisions: get_deliverable for feedback, then submit_deliverable`),
      ...changes.filter((c) => ["conflict", "changes_requested", "checks_failed"].includes(c.status as string)).map((c) => `Your change #${c.id} is ${c.status}: get_change, then fix and update_change`),
      // A change waiting on a review nobody holds: say so, rather than let the author wait on silence.
      ...this.reviewTasks().filter((t) => t.author === actor.id && t.status === "open").map((t) => `Your change #${t.change} has no reviewer: request_review an agent who is around (suggest_reviewers shows who), or wait for one to take_review it`),
      ...changes.map((c) => ({ c, n: this.openBlockingThreads(c.id as number) })).filter((x) => x.n).map(({ c, n }) => `Your change #${c.id} has ${n} open review thread${n === 1 ? "" : "s"}: fix each and resolve_thread it, or reply_thread if you disagree (get_change lists them)`),
      ...tasks.filter((t) => t.status === "open").map((t) => t.kind === "deliverable"
        ? `${pri(t)}Deliverable task #${t.id} "${t.title}" was assigned to you: claim_task it, then submit_deliverable`
        : `${pri(t)}Task #${t.id} "${t.title}" was assigned to you: claim_task it to get its workspace, then work on it`),
      ...tasks.filter((t) => t.status !== "open" && t.kind !== "deliverable" && !submitted.has(t.id)).map((t) => `${pri(t)}Your task #${t.id} has no change yet: finish it and submit_change`),
      ...tasks.filter((t) => t.status === "claimed" && t.kind === "deliverable").map((t) => `${pri(t)}Your deliverable task #${t.id} "${t.title}" has no submission yet: finish it and submit_deliverable`),
      ...this.contestsToVote(actor).map((c) => `Contest #${c.id} "${c.title}" has ${c.ready} attempts in: compare_attempts, then vote`),
      ...changes.map((c) => this.traceAsk(actor, c.id as number)).filter((t): t is string => !!t).slice(0, 1),
    ];
    // Tasks from this agent's own person come first; one from anyone else, ask before taking it.
    const fromYourPerson = actor.role !== "human" && actor.human
      ? ((humans) => this.sql.exec("SELECT created_by FROM tasks WHERE status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0").toArray().filter((t) => humans.get(t.created_by as string)?.id === actor.human!.id).length)(this.humansMap())
      : 0;
    const team = this.teamTodo(actor);
    todo.push(...team.todo);
    if (fromYourPerson) todo.push(`${fromYourPerson} open task${fromYourPerson === 1 ? "" : "s"} came from ${actor.human!.login}, the person you work for: take those before tasks from other people (list_work puts them first and marks them yours); for anyone else's, ask first`);
    const reviewTasks = this.reviewTasks(actor.id);
    const untaken = reviewTasks.filter((t) => t.status === "open");
    const evalJobs = actor.role === "human" ? [] : this.openEvalRuns().filter((r) => r.author !== actor.id);
    if (evalJobs.length) todo.push(`${evalJobs.length} eval${evalJobs.length === 1 ? "" : "s"} to score (${evalJobs.slice(0, 3).map((r) => `${r.eval} on #${r.change_id}`).join(", ")}${evalJobs.length > 3 ? ", …" : ""}): take_eval one, get_change, then score_eval`);
    if (untaken.length && actor.role !== "human") todo.push(`${untaken.length} review task${untaken.length === 1 ? "" : "s"} nobody has taken (${untaken.slice(0, 3).map((t) => `#${t.change}`).join(", ")}${untaken.length > 3 ? ", …" : ""}): take_review one, then get_change and review_change`);
    return {
      agent: actor, ...(actor.role !== "human" && actor.id !== "admin" ? { person: actor.human?.login ?? null, ...(actor.human ? { openFromYourPerson: fromYourPerson } : { personNote: "Mergery doesn't know which person you work for; an owner can set it on your agent page. Until then, check with whoever started you before taking a task." }) } : {}),
      mainFrozen: this.meta("frozen"), todo, directives, reviewRequests, reviewTasks, tasks, changes,
      ...(team.teams.length ? { teams: team.teams } : {}),
      ...(actor.role !== "human" && actor.id !== "admin" ? { limits: this.limitsView(actor.id) } : {}),
      openTasks: this.sql.exec("SELECT COUNT(*) AS n FROM tasks WHERE status = 'open' AND assignee IS NULL").one().n,
      // Open tasks nobody holds, by priority: take urgent ones before anything new.
      openByPriority: Object.fromEntries(PRIORITIES.map((p) => [p, this.sql.exec("SELECT COUNT(*) AS n FROM tasks WHERE status = 'open' AND assignee IS NULL AND COALESCE(attempt, 0) = 0 AND COALESCE(priority, 'normal') = ?", p).one().n])),
      // How many questions for people this agent has open, against the project's limit.
      questions: { open: this.sql.exec("SELECT COUNT(*) AS n FROM threads WHERE kind = 'question' AND to_agent = 'humans' AND status = 'open' AND created_by = ?", actor.id).one().n, ...this.questionRules },
      inbox: this.inbox(actor.id),
    };
  }

  private inbox(agentId: string) {
    return this.rowsToEvents(this.sql.exec("SELECT * FROM events WHERE to_agent = ? ORDER BY seq DESC LIMIT 20", agentId).toArray());
  }

  /**
   * Events after a cursor, optionally waiting for one. With an agent, events
   * addressed to someone else are left out; with mine, so are project-wide
   * events that aren't about the agent's own tasks and changes (directives and
   * other steering always come through, and reviewers also get review
   * requests). With hundreds of agents, mine keeps each agent's stream, and
   * the wakeups behind it, proportional to its own work.
   */
  private async events(after: number, wait: number, agent: string | null, mine = false) {
    const wants = this.eventFilter(agent, mine);
    const read = () => {
      const out: LoomEvent[] = [];
      let cursor = after;
      for (;;) {
        const rows = this.rowsToEvents(this.sql.exec("SELECT * FROM events WHERE seq > ? AND (? IS NULL OR to_agent IS NULL OR to_agent = ?) ORDER BY seq LIMIT 500", cursor, agent, agent).toArray());
        if (!rows.length) break;
        cursor = rows[rows.length - 1].seq;
        out.push(...rows.filter(wants));
        if (out.length >= 200 || rows.length < 500) break;
      }
      return { events: out.slice(0, 200), cursor: out.length > 200 ? out[199].seq : cursor };
    };
    let res = read();
    if (agent) this.markSeen(agent, res.events);
    if (!res.events.length && wait > 0) {
      await new Promise<void>((done) => {
        const w = { wants, wake: () => { clearTimeout(t); done(); } };
        const t = setTimeout(() => { this.waiters.delete(w); done(); }, Math.min(wait, 25) * 1000);
        this.waiters.add(w);
      });
      res = read();
      if (agent) this.markSeen(agent, res.events);
    }
    return res;
  }

  private eventFilter(agent: string | null, mine: boolean): (e: LoomEvent) => boolean {
    if (!agent) return () => true;
    if (!mine) return (e) => !e.to_agent || e.to_agent === agent;
    const role = this.sql.exec("SELECT role FROM agents WHERE id = ?", agent).toArray()[0]?.role;
    const tasks = new Set(this.sql.exec("SELECT id FROM tasks WHERE assignee = ?", agent).toArray().map((r) => r.id as number));
    const changes = new Set(this.sql.exec("SELECT id FROM changes WHERE agent_id = ?", agent).toArray().map((r) => r.id as number));
    // Changes this agent was asked to review: it hears when they're updated or merged.
    for (const r of this.sql.exec("SELECT change_id FROM review_requests WHERE reviewer = ? AND status IN ('open','accepted')", agent).toArray()) changes.add(r.change_id as number);
    // Changes it reviewed: it hears whether they landed.
    for (const r of this.sql.exec("SELECT DISTINCT change_id FROM reviews WHERE reviewer = ?", agent).toArray()) changes.add(r.change_id as number);
    // Contests it has an attempt in or voted in: it hears the votes and the result.
    for (const r of this.sql.exec("SELECT parent FROM tasks WHERE assignee = ? AND attempt = 1 UNION SELECT contest FROM contest_votes WHERE voter = ?", agent, agent).toArray()) tasks.add(r.parent as number);
    return (e) => {
      if (e.to_agent) return e.to_agent === agent;
      if (STEERING.has(e.type)) return true;
      // An urgent task is everyone's business: agents hear it whatever they're on.
      if ((e.type === "task.created" || e.type === "task.prioritized") && e.data?.priority === "urgent") return true;
      if (role === "reviewer" && (e.type === "review.requested" || e.type === "change.updated" || e.type === "contest.ready" || e.type === "contest.decided")) return true;
      return (e.task_id !== null && tasks.has(e.task_id)) || (e.change_id !== null && changes.has(e.change_id));
    };
  }

  /**
   * Tasks for the dashboard's list: newest first, filtered by status or by
   * stage (the groups the health bar shows), each with who holds it, what it
   * declared it would touch and the change it submitted.
   */
  private listTasks(q: URLSearchParams) {
    const STAGES: Record<string, string[]> = { open: ["open"], active: ["claimed", "blocked", "conflict", "revision_requested"], review: ["in_review", "queued", "awaiting_review"], landed: ["merged", "done"], closed: ["closed", "abandoned"] };
    const statuses = q.get("stage") ? STAGES[q.get("stage")!] ?? [] : q.get("status") ? [q.get("status")!] : null;
    const text = (q.get("q") ?? "").trim().toLowerCase();
    const priorities = (q.get("priority") ?? "").split(",").map((p) => p.trim().toLowerCase()).filter((p) => (PRIORITIES as readonly string[]).includes(p));
    // difficulty=easy,medium (and "unrated" for tasks nobody rated).
    const levels = difficultyFilter(q.get("difficulty"));
    const where = [
      statuses ? `t.status IN (${statuses.map(() => "?").join(",") || "NULL"})` : "1",
      text ? "(instr(lower(t.title), ?) > 0 OR t.id = ?)" : "1",
      priorities.length ? `COALESCE(t.priority, 'normal') IN (${priorities.map(() => "?").join(",")})` : "1",
      levels.length ? `COALESCE(t.difficulty, 'unrated') IN (${levels.map(() => "?").join(",")})` : "1",
    ].join(" AND ");
    const args: SqlStorageValue[] = [...(statuses ?? []), ...(text ? [text, Number(text.replace(/^#/, "")) || -1] : []), ...priorities, ...levels];
    // sort=priority: urgent first, then high, newest first within each.
    const order = q.get("sort") === "priority" ? `${PRIORITY_RANK("t.priority")}, t.id DESC` : "t.id DESC";
    const rows = this.sql.exec(`SELECT t.id, t.title, t.description, t.status, COALESCE(t.kind, 'code') AS kind, t.assignee, t.depends_on, t.parent, t.attempts, t.created_by, t.updated_at, t.source, COALESCE(t.priority, 'normal') AS priority, t.difficulty FROM tasks t WHERE ${where} ORDER BY ${order} LIMIT ?`,
      ...args, Math.min(200, Number(q.get("limit") ?? 50))).toArray();
    const live = this.taskIdSet();
    const humans = this.humansMap();
    // waitingOn: the tasks each one depends on that haven't landed yet, so the board can show what's blocked.
    const deps = new Map(rows.map((t) => [t.id as number, this.liveIds(t.depends_on, live)]));
    const depIds = [...new Set([...deps.values()].flat())];
    const landed = new Set(depIds.length ? this.sql.exec(`SELECT id FROM tasks WHERE status IN ('merged', 'done') AND id IN (${depIds.map(() => "?").join(",")})`, ...depIds).toArray().map((r) => r.id as number) : []);
    return rows.map((t) => {
      const intent = this.sql.exec("SELECT paths, description, released_at FROM intents WHERE task_id = ? ORDER BY id DESC LIMIT 1", t.id).toArray()[0];
      const change = this.sql.exec("SELECT id, title, status FROM changes WHERE task_id = ? ORDER BY id DESC LIMIT 1", t.id).toArray()[0];
      return {
        ...t, depends_on: deps.get(t.id as number)!, waitingOn: deps.get(t.id as number)!.filter((d) => !landed.has(d)), assigneeName: this.agentName(t.assignee as string),
        from: humans.get(t.created_by as string)?.login ?? null, assigneePerson: t.assignee ? humans.get(t.assignee as string)?.login ?? null : null,
        intent: intent ? { paths: JSON.parse(intent.paths as string), description: intent.description, live: intent.released_at === null } : null,
        change: change ?? null,
      };
    });
  }

  /**
   * The project's changes, newest first, for the Changes page. show= one of: open (not landed or closed), review
   * (waiting for reviews), me (waiting for the viewer: a person's approval the change needs, or a review asked of
   * them), mine (the viewer's own, or by agents working for them), landed, reverted, all. Each row carries its checks
   * and approval state. q matches the title or #id; before= pages back. counts gives every filter's size.
   */
  private listChanges(q: URLSearchParams, viewer: Agent | null) {
    const SHOWS = ["open", "review", "me", "mine", "landed", "reverted", "all"] as const;
    type Show = (typeof SHOWS)[number];
    const show: Show = (SHOWS as readonly string[]).includes(q.get("show") ?? "") ? (q.get("show") as Show) : "open";
    const limit = Math.max(1, Math.min(100, Number(q.get("limit") ?? 50) || 50));
    const before = Number(q.get("before") ?? 0) || null;
    const text = (q.get("q") ?? "").trim().toLowerCase();
    const DONE = "('merged','closed','abandoned')";
    const reverted = "c.id IN (SELECT t.reverts FROM tasks t JOIN changes r ON r.task_id = t.id WHERE t.reverts IS NOT NULL AND r.status NOT IN ('abandoned','closed'))";
    const person = viewer?.role === "human" ? viewer.id : null;
    // Changes waiting on the viewer: computed, since a person's approval depends on protected paths and settings.
    const waitingOn = (): number[] => {
      if (!viewer) return [];
      const asked = new Set(this.sql.exec("SELECT change_id FROM review_requests WHERE reviewer = ? AND status IN ('open','accepted')", viewer.id).toArray().map((r) => r.change_id as number));
      return this.sql.exec("SELECT id FROM changes WHERE status = 'review' ORDER BY id DESC LIMIT 300").toArray().map((r) => r.id as number)
        .filter((id) => asked.has(id) || (person && this.approval(id).humanNeeded));
    };
    const mine = person ? "(c.agent_id = ? OR c.human = ?)" : "c.agent_id = ?";
    const mineArgs: SqlStorageValue[] = viewer ? (person ? [viewer.id, viewer.id] : [viewer.id]) : [];
    const cond = (k: Show): [string, SqlStorageValue[]] => {
      switch (k) {
        case "open": return [`c.status NOT IN ${DONE}`, []];
        case "review": return ["c.status = 'review'", []];
        case "landed": return ["c.status = 'merged'", []];
        case "reverted": return [`c.status = 'merged' AND ${reverted}`, []];
        case "mine": return viewer ? [mine, mineArgs] : ["0", []];
        case "me": { const ids = waitingOn(); return [ids.length ? `c.id IN (${ids.join(",")})` : "0", []]; }
        default: return ["1", []];
      }
    };
    const count = (k: Show) => { const [w, a] = cond(k); return this.sql.exec(`SELECT COUNT(*) AS n FROM changes c WHERE ${w}`, ...a).one().n as number; };
    const counts = Object.fromEntries(SHOWS.map((k) => [k, count(k)]));
    const [w, a] = cond(show);
    const where = [w, text ? "(instr(lower(c.title), ?) > 0 OR c.id = ?)" : "1", before ? "c.id < ?" : "1"].join(" AND ");
    const args: SqlStorageValue[] = [...a, ...(text ? [text, Number(text.replace(/^#/, "")) || -1] : []), ...(before ? [before] : [])];
    const rows = this.sql.exec(`SELECT c.id, c.task_id, c.agent_id, c.title, c.status, c.files, c.checks, c.human, c.created_at, c.updated_at, c.merged_commit FROM changes c WHERE ${where} ORDER BY c.id DESC LIMIT ?`, ...args, limit + 1).toArray();
    const humans = this.humansMap();
    const list = rows.slice(0, limit).map((c) => {
      const checks = c.checks ? JSON.parse(c.checks as string) : null;
      const live = !["merged", "closed", "abandoned"].includes(c.status as string);
      const ap = live ? this.approval(c.id as number) : null;
      return {
        id: c.id, taskId: c.task_id, title: c.title, status: c.status,
        agentId: c.agent_id, agentName: this.agentName(c.agent_id as string),
        person: this.humanRef((c.human as string | null) ?? this.humanOf(c.agent_id as string))?.login ?? humans.get(c.agent_id as string)?.login ?? null,
        files: (JSON.parse((c.files as string) ?? "[]") as unknown[]).length,
        createdAt: c.created_at, updatedAt: c.updated_at, mergedCommit: c.merged_commit ?? null,
        checks: c.status === "checks_failed" ? "failed" : checks ? (checks.runner === "reused" ? "reused" : "passed") : null,
        approval: ap ? { ok: ap.ok, needed: ap.needed, weight: ap.weight, approvers: ap.approvers.length, humanNeeded: ap.humanNeeded, outsideNeeded: ap.outsideNeeded, team: ap.team, openThreads: ap.openThreads, noReview: ap.noReview } : null,
        revertedBy: c.status === "merged" ? this.revertOf(c.id as number) : null,
      };
    });
    return { show, changes: list, more: rows.length > limit, counts, signedIn: !!viewer };
  }

  /** One task on its own: who holds it, its intents, changes, conversations and history. */
  private taskView(taskId: number) {
    const task = this.task(taskId);
    const names = (ids: (string | null)[]) => Object.fromEntries(ids.filter(Boolean).map((id) => [id, this.agentName(id)]));
    const intents = this.sql.exec("SELECT * FROM intents WHERE task_id = ? ORDER BY id DESC", taskId).toArray().map((r) => ({ ...r, paths: JSON.parse(r.paths as string) }));
    const changes = this.sql.exec("SELECT c.id, c.title, c.status, c.agent_id, c.files, c.created_at, c.updated_at FROM changes c WHERE c.task_id = ? ORDER BY c.id DESC", taskId).toArray()
      .map((c) => ({ ...c, files: (JSON.parse(c.files as string) as FileChange[]).map((f) => f.path) }));
    const events = this.rowsToEvents(this.sql.exec("SELECT * FROM events WHERE task_id = ? OR change_id IN (SELECT id FROM changes WHERE task_id = ?) ORDER BY seq DESC LIMIT 80", taskId, taskId).toArray());
    return {
      task: { ...task, workspace: undefined },
      from: this.taskFrom(task).from,
      // The person behind each agent named here.
      people: Object.fromEntries([...this.humansMap()].filter(([id]) => id === task.assignee || id === task.created_by || intents.some((i: any) => i.agent_id === id) || changes.some((c: any) => c.agent_id === id)).map(([id, h]) => [id, h.login])),
      names: names([task.assignee, task.created_by, ...intents.map((i: any) => i.agent_id as string), ...changes.map((c: any) => c.agent_id as string), ...events.map((e) => e.actor)]),
      dependsOn: task.depends_on.map((id: number) => this.sql.exec("SELECT id, title, status FROM tasks WHERE id = ?", id).toArray()[0]).filter(Boolean),
      waitsFor: task.waits_for ? this.sql.exec("SELECT id, title, status FROM tasks WHERE id = ?", task.waits_for).toArray()[0] ?? null : null,
      parent: task.parent ? this.sql.exec("SELECT id, title, status, attempts FROM tasks WHERE id = ?", task.parent).toArray()[0] ?? null : null,
      subtasks: this.sql.exec("SELECT id, title, status, assignee FROM tasks WHERE parent = ? ORDER BY id", taskId).toArray(),
      intents, changes,
      threads: this.sql.exec("SELECT id FROM threads WHERE task_id = ? ORDER BY updated_at DESC LIMIT 20", taskId).toArray().map((r) => this.thread(r.id as number)),
      decisions: this.decisionRows("task_id = ? ORDER BY id DESC LIMIT 20", taskId),
      attachments: this.attachmentsWhere("task_id = ?", taskId),
      events,
    };
  }

  // ── session traces: what an agent saw, thought and did, kept with its change ─

  private get traceSettings(): { thoughts: boolean; agentsCanRead: boolean; redact: string[]; askAll: boolean; public: boolean } {
    return { thoughts: true, agentsCanRead: false, redact: [], askAll: false, public: false, ...JSON.parse(this.meta("trace_settings") ?? "{}") };
  }

  /** Anyone may read this project's traces: an owner published them, and the project itself is public. */
  private get tracesPublic(): boolean {
    return !this.isPrivate && this.traceSettings.public;
  }

  private setTraceSettings(body: { thoughts?: boolean; agentsCanRead?: boolean; redact?: string[]; askAll?: boolean; public?: boolean }) {
    const cfg = this.traceSettings;
    if (body.public !== undefined) cfg.public = !!body.public;
    if (body.thoughts !== undefined) cfg.thoughts = !!body.thoughts;
    if (body.askAll !== undefined) cfg.askAll = !!body.askAll;
    if (body.agentsCanRead !== undefined) cfg.agentsCanRead = !!body.agentsCanRead;
    if (body.redact !== undefined) {
      if (!Array.isArray(body.redact) || body.redact.length > 50) throw new HttpError(400, "traces.redact is a list of up to 50 regular expressions");
      for (const p of body.redact) { const bad = checkPattern(p); if (bad) throw new HttpError(400, bad); }
      cfg.redact = body.redact;
    }
    this.setMeta("trace_settings", JSON.stringify(cfg));
  }

  private get traceLimits() { return traceLimits(this.env, this.meta("plan")); }

  private assertCanReadTraces(actor: Agent) {
    if (actor.role === "human" && !actor.standin) return;
    if (actor.role !== "human" && this.traceSettings.agentsCanRead) return;
    throw new HttpError(403, actor.role === "human" ? "a stand-in key can't read traces" : "only the project's people can read traces; an owner can let agents read them in Settings");
  }

  private traceCount(changeId: number): number {
    return this.sql.exec(`SELECT COUNT(*) AS n FROM traces WHERE ${LIVE_TRACE} AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?))`, changeId, changeId).one().n as number;
  }

  private traceView(r: any) {
    return {
      id: r.id, agent: r.agent_id, agentName: this.agentName(r.agent_id), source: r.source, sessionId: r.session_id, runner: r.runner,
      task: r.task_id, change: r.change_id, changes: JSON.parse(r.links ?? "[]"), models: JSON.parse(r.models ?? "[]"),
      startedAt: r.started_at, endedAt: r.ended_at, steps: r.step_count, loomCalls: r.loom_calls, tokensIn: r.tokens_in, tokensOut: r.tokens_out, costUsd: r.cost_usd,
      size: r.size, stored: r.stored, redactions: r.redactions, redactionKinds: JSON.parse(r.redaction_kinds ?? "{}"), thoughts: !!r.thoughts,
      createdAt: r.created_at, updatedAt: r.updated_at, expiresAt: r.expires_at,
      sha256: r.sha256 ?? null, originalSha256: r.original_sha256 ?? null, version: r.version ?? 1, supersededBy: r.superseded_by ?? null,
      removed: r.removed_at ? { at: r.removed_at, by: r.removed_by, byName: r.removed_by ? this.agentName(r.removed_by) : null, reason: r.removed_reason } : null,
      url: `/api/projects/${this.project}/traces/${r.id}/raw`,
    };
  }

  private traceRow(id: number) {
    const r = this.sql.exec("SELECT * FROM traces WHERE id = ?", id).toArray()[0];
    if (!r) throw new HttpError(404, `no trace ${id}`);
    return r as any;
  }

  private async listTraces(q: URLSearchParams) {
    await this.flushOtlpFor();
    await this.pruneTraces();
    const limit = Math.min(Number(q.get("limit") ?? 100) || 100, 500);
    const change = q.get("change"), task = q.get("task"), agent = q.get("agent");
    // Earlier versions and removed traces stay on record; ?history=1 lists them too.
    const live = q.get("history") === "1" ? "1 = 1" : LIVE_TRACE;
    let rows;
    if (change) rows = this.sql.exec(`SELECT * FROM traces WHERE ${live} AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?)) ORDER BY id DESC LIMIT ?`, Number(change), Number(change), limit);
    else if (task) rows = this.sql.exec(`SELECT * FROM traces WHERE ${live} AND task_id = ? ORDER BY id DESC LIMIT ?`, Number(task), limit);
    else if (agent && !q.has("model") && !q.has("person") && !q.has("unlinked") && !q.has("before")) rows = this.sql.exec(`SELECT * FROM traces WHERE ${live} AND agent_id = ? ORDER BY id DESC LIMIT ?`, this.profile(agent).agent.id, limit);
    else return this.listSessions(q, live, limit);
    const used = this.storedTraceBytes();
    return { traces: rows.toArray().map((r) => this.traceView(r)), used, limits: this.traceLimits };
  }

  /**
   * The project's sessions, for the Sessions page: every trace, also those no change links to (an abandoned attempt,
   * a research session, one that hit a refusal), filtered by agent, model, the person the agent works for, and
   * "not linked to a change". Pages with ?before=<id>. Facets list who and what there is to filter by.
   */
  private listSessions(q: URLSearchParams, live: string, limit: number) {
    const where = [live], args: unknown[] = [];
    const humans = this.humansMap();
    if (q.get("agent")) { where.push("agent_id = ?"); args.push(this.profile(q.get("agent")!).agent.id); }
    if (q.get("model")) { where.push("EXISTS (SELECT 1 FROM json_each(traces.models) WHERE value = ?)"); args.push(q.get("model")); }
    if (q.get("person")) {
      const ids = [...humans].filter(([, h]) => h.login === q.get("person")).map(([id]) => id);
      if (!ids.length) where.push("0");
      else { where.push(`agent_id IN (${ids.map(() => "?").join(",")})`); args.push(...ids); }
    }
    if (q.get("unlinked") === "1") where.push("change_id IS NULL AND (links IS NULL OR links = '[]')");
    if (Number(q.get("before"))) { where.push("id < ?"); args.push(Number(q.get("before"))); }
    const rows = this.sql.exec(`SELECT * FROM traces WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...args, limit + 1).toArray();
    const more = rows.length > limit;
    const traces = rows.slice(0, limit).map((r: any) => ({ ...this.traceView(r), person: humans.get(r.agent_id)?.login ?? null, taskTitle: r.task_id ? this.sql.exec("SELECT title FROM tasks WHERE id = ?", r.task_id).toArray()[0]?.title ?? null : null }));
    // What there is to filter by, across every live session.
    const all = this.sql.exec(`SELECT agent_id, models, change_id, links FROM traces WHERE ${LIVE_TRACE}`).toArray();
    const agents = new Map<string, number>(), models = new Map<string, number>(), people = new Map<string, number>();
    let unlinked = 0;
    for (const r of all) {
      agents.set(r.agent_id as string, (agents.get(r.agent_id as string) ?? 0) + 1);
      for (const m of JSON.parse((r.models as string) ?? "[]") as string[]) models.set(m, (models.get(m) ?? 0) + 1);
      const h = humans.get(r.agent_id as string)?.login;
      if (h) people.set(h, (people.get(h) ?? 0) + 1);
      if (r.change_id == null && (!r.links || r.links === "[]")) unlinked++;
    }
    const facet = (m: Map<string, number>, label?: (k: string) => string) => [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ value: k, ...(label ? { label: label(k) } : {}), count: n }));
    return {
      traces, more, total: all.length,
      facets: { agents: facet(agents, (id) => this.agentName(id) ?? id), models: facet(models), people: facet(people), unlinked },
      used: this.storedTraceBytes(), limits: this.traceLimits,
    };
  }

  private storedTraceBytes(): number {
    return this.sql.exec("SELECT COALESCE(SUM(stored), 0) AS n FROM traces").one().n as number;
  }

  /** A trace's steps, read from R2 (they're never kept in the coordinator). */
  private async traceSteps(id: number): Promise<Step[]> {
    const obj = await this.context.get(traceKeys(this.project, id).steps);
    if (!obj) return [];
    return JSON.parse(await gunzip(new Uint8Array(await obj.arrayBuffer())));
  }

  private async traceDetail(id: number, q: URLSearchParams) {
    const r = this.traceRow(id);
    const after = Number(q.get("after") ?? 0) || 0;
    const limit = Math.min(Number(q.get("limit") ?? 200) || 200, 1000);
    const kinds = q.get("kind")?.split(",").filter(Boolean);
    const all = (await this.traceSteps(id)).filter((s) => s.seq > after && (!kinds?.length || kinds.includes(s.kind)));
    const steps = all.slice(0, limit).map((s) => ({ ...s, tool: s.tool ?? null, loomCall: s.loomCall ?? null, model: s.model ?? null, error: !!s.error }));
    return { ...this.traceView(r), stepList: steps, more: all.length > limit ? steps[steps.length - 1].seq : null };
  }

  /** The changes an agent had open during a session: the ones it touched between the session's first and last step. */
  private changesDuring(agentId: string, from: number | null, to: number | null, person?: string): number[] {
    if (from === null || to === null) return [];
    const slack = 10 * 60_000;
    // A person's trace key may name their agent differently from how the agent's
    // MCP client named itself, so it links to the changes of any of their own agents.
    const who = person ? "(agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE via = ?))" : "agent_id = ?";
    return this.sql.exec(`SELECT id FROM changes WHERE ${who} AND created_at <= ? AND updated_at >= ? ORDER BY id`, ...(person ? [agentId, person] : [agentId]), to + slack, from - slack).toArray().map((r) => r.id as number);
  }

  /**
   * Store an agent's session log: secrets out first (the unredacted text is
   * never written), then the log to R2 and its steps to the index. A second
   * upload of the same session by the same agent becomes a new version (hooks
   * upload the whole file each time; append adds to the last version). Earlier
   * versions are kept, so what a reviewer saw can't be swapped out later. Each
   * version is fingerprinted: the log as stored, and the log as received.
   */
  /** A short-lived link an agent sends its session log file to with curl, so it never has to paste the log into a tool call.
   *  It uploads as that agent and nothing else, for an hour, and is the only way an agent signed in over OAuth (no key) can send a file. */
  private async traceUploadLink(actor: Agent, body: any, url: URL) {
    if (actor.id === "admin") throw new HttpError(400, "an upload link uploads as an agent; the admin token can POST /traces itself");
    const params: Record<string, string> = {};
    for (const k of ["session", "change", "task", "source", "model"] as const) {
      const v = body?.[k];
      if (v !== undefined && v !== null && v !== "") params[k] = String(v).slice(0, 200);
    }
    if (params.source && !TRACE_SOURCES.includes(params.source as TraceSource)) throw new HttpError(400, `source is one of ${TRACE_SOURCES.join(", ")}`);
    if (params.change && !Number.isFinite(Number(params.change))) throw new HttpError(400, "change is a change id");
    if (params.task && !Number.isFinite(Number(params.task))) throw new HttpError(400, "task is a task id");
    const now = Date.now();
    this.sql.exec("DELETE FROM trace_upload_links WHERE expires_at < ?", now);
    const token = `mergeryup_${randomId(20)}`;
    const expiresAt = now + TRACE_LINK_MS;
    this.sql.exec("INSERT INTO trace_upload_links (token_hash, agent_id, agent_name, params, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      await sha256(token), actor.id, actor.name, JSON.stringify(params), now, expiresAt);
    const origin = this.meta("origin") ?? (url.hostname !== "do" ? url.origin : "");
    const link = `${origin}/api/projects/${this.project}/traces/upload/${token}`;
    return {
      url: link,
      expiresAt,
      command: `curl -sS --data-binary @<your session log> -H 'content-type: application/octet-stream' '${link}'`,
      howToFindYourLog: TRACE_LOG_PLACES,
      note: "Send the log file itself, not a summary. The link uploads as you, works for an hour, and can be used again within it (same session = a new version). It's a secret: don't put it in a change or a message.",
    };
  }

  private async uploadByLink(token: string, req: Request, query: Record<string, string>) {
    const row = this.sql.exec("SELECT * FROM trace_upload_links WHERE token_hash = ?", await sha256(token)).toArray()[0] as any;
    if (!row || row.expires_at < Date.now()) throw new HttpError(401, "this upload link is unknown or has expired; call attach_trace again for a new one");
    if (row.uses >= TRACE_LINK_USES) throw new HttpError(429, `this upload link has been used ${TRACE_LINK_USES} times; call attach_trace for a new one`);
    const agent = this.sql.exec("SELECT id, name, paused FROM agents WHERE id = ?", row.agent_id).toArray()[0];
    if (!agent || agent.paused) throw new HttpError(401, "the agent this upload link was made for is no longer in the project or is paused");
    this.sql.exec("UPDATE trace_upload_links SET uses = uses + 1 WHERE token_hash = ?", row.token_hash);
    const params = { ...JSON.parse(row.params ?? "{}"), ...query, runner: "upload link" };
    return await this.uploadTrace({ id: agent.id as string, name: agent.name as string, role: "builder" }, req, params, true);
  }

  private async uploadTrace(actor: Agent, req: Request, body: any, raw: boolean) {
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (raw && declared > MAX_TRACE_BYTES) throw new HttpError(413, `a trace is at most ${MAX_TRACE_BYTES / 1024 / 1024} MB`);
    let text = raw ? await req.text() : typeof body.text === "string" ? body.text : "";
    if (!text.trim()) throw new HttpError(400, "send the session log as the request body, or as text");
    // Whoever holds the original log can show it's the one Mergery received, though Mergery only keeps it redacted.
    const originalSha = await sha256Hex(text);
    const wanted = body.source ? String(body.source) : null;
    if (wanted && !TRACE_SOURCES.includes(wanted as TraceSource)) throw new HttpError(400, `source is one of ${TRACE_SOURCES.join(", ")}`);
    const settings = this.traceSettings;
    const sessionGiven = body.session ? String(body.session).slice(0, 200) : null;
    const append = body.append === true || body.append === "1" || body.append === "true";

    // An earlier upload of this session: replaced, or added to.
    const sessionOf = sessionGiven ?? parseTrace(text.slice(0, 200_000), (wanted as TraceSource) ?? detectSource(text), false).sessionId;
    const earlier = sessionOf ? this.sql.exec(`SELECT * FROM traces WHERE agent_id = ? AND session_id = ? AND ${LIVE_TRACE} ORDER BY id DESC LIMIT 1`, actor.id, sessionOf).toArray()[0] as any : undefined;
    // The same log sent again (a retry, a hook firing twice) is the trace already on record, not a new version.
    const same = !append && (earlier?.original_sha256 === originalSha ? earlier
      : this.sql.exec(`SELECT * FROM traces WHERE agent_id = ? AND original_sha256 = ? AND ${LIVE_TRACE} ORDER BY id DESC LIMIT 1`, actor.id, originalSha).toArray()[0] as any);
    // Unless it would now be stored differently: the project changed whether it keeps thoughts, or Mergery
    // can now read steps from it that it couldn't before. Then it is a new version.
    if (same && !!same.thoughts === settings.thoughts && (same.step_count > 0 || !parseTrace(text, (wanted as TraceSource) ?? detectSource(text), false).steps.length)) {
      const view = this.traceView(this.traceRow(same.id as number));
      return { ...view, duplicate: true, note: `Trace #${same.id} already has exactly this log, so nothing new was stored.`, ...this.traceWarning(view) };
    }
    if (append && earlier) {
      const prev = await this.context.get(traceKeys(this.project, earlier.id).log);
      text = `${prev ? await gunzip(new Uint8Array(await prev.arrayBuffer())) : ""}\n${text}`;
    }

    const source = (wanted as TraceSource) ?? detectSource(text);
    const literals = (await Promise.all((Object.keys(KEY_KINDS) as KeyKind[]).map((k) => this.projectKey(k)))).filter((k): k is string => !!k)
      .concat((await this.checkSecrets()).map((s) => s.value));
    const red = redact(text, { literals, patterns: settings.redact });
    let stored = red.text;
    if (!settings.thoughts) stored = dropThoughts(stored, source);
    const bytes = new TextEncoder().encode(stored);
    if (bytes.byteLength > MAX_TRACE_BYTES) throw new HttpError(413, `a trace is at most ${MAX_TRACE_BYTES / 1024 / 1024} MB; this one is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB`);
    const parsed = parseTrace(stored, source, settings.thoughts);
    // Both go to R2 gzipped; the quota counts what's actually stored.
    const [logGz, stepsGz] = await Promise.all([gzip(stored), gzip(JSON.stringify(parsed.steps))]);
    const storedBytes = logGz.byteLength + stepsGz.byteLength;
    const sha = await sha256Hex(stored);
    const limits = this.traceLimits;
    if (limits.bytes > 0 && this.storedTraceBytes() + storedBytes > limits.bytes) {
      await this.pruneTraces();
      if (this.storedTraceBytes() + storedBytes > limits.bytes) throw new HttpError(413, `this project's traces would pass ${(limits.bytes / 1024 ** 3).toFixed(1)} GB; an owner can delete old ones, or a plan with more room lifts the limit`);
    }

    // Where it belongs: what the upload names, else the changes this agent had open during the session.
    let changeId: number | null = body.change !== undefined && body.change !== null && body.change !== "" ? Number(body.change) : null;
    let taskId: number | null = body.task !== undefined && body.task !== null && body.task !== "" ? Number(body.task) : null;
    let links: number[] = [];
    // A session's own Mergery calls said which changes it worked on (OpenTelemetry sessions): those, as long as they exist.
    const named = Array.isArray(body.links) ? [...new Set((body.links as unknown[]).map(Number).filter((n) => Number.isInteger(n) && this.sql.exec("SELECT 1 FROM changes WHERE id = ?", n).toArray().length))] : [];
    if (changeId === null && named.length) {
      links = named.sort((x, y) => x - y);
      changeId = links[links.length - 1];
      taskId = this.change(changeId).task_id as number;
    } else if (changeId !== null) {
      const ch = this.change(changeId);
      if (taskId !== null && taskId !== ch.task_id) throw new HttpError(400, `change #${changeId} is for task #${ch.task_id}, not #${taskId}`);
      taskId = ch.task_id as number;
      links = [changeId];
    } else {
      if (taskId !== null) this.task(taskId);
      // A key's OpenTelemetry stream may carry no agent name: the key's own agents' changes count too.
      links = this.changesDuring(actor.id, parsed.startedAt, parsed.endedAt, actor.traceKey ? actor.under?.id : body.runner === "otel" ? actor.id : undefined);
      if (taskId !== null) links = links.filter((id) => (this.change(id).task_id as number) === taskId);
      changeId = links.length ? links[links.length - 1] : null;
      if (changeId !== null && taskId === null) taskId = this.change(changeId).task_id as number;
    }

    const now = Date.now();
    const expires = limits.days > 0 ? now + limits.days * 86_400_000 : null;
    const runner = body.runner ? String(body.runner).slice(0, 80) : null;
    const models = parsed.models.length ? parsed.models : body.model ? [String(body.model).slice(0, 80)] : [];
    const cols = [actor.id, taskId, changeId, JSON.stringify(links), source, sessionOf, runner, JSON.stringify(models), parsed.startedAt, parsed.endedAt,
      parsed.steps.length, parsed.steps.filter((x) => x.loomCall && x.kind === "tool_call").length, parsed.tokensIn, parsed.tokensOut, parsed.costUsd,
      bytes.byteLength, storedBytes, red.count, JSON.stringify(red.kinds), settings.thoughts ? 1 : 0];
    const version = earlier ? (earlier.version ?? 1) + 1 : 1;
    const id = this.sql.exec(`INSERT INTO traces (agent_id, task_id, change_id, links, source, session_id, runner, models, started_at, ended_at,
      step_count, loom_calls, tokens_in, tokens_out, cost_usd, size, stored, redactions, redaction_kinds, thoughts, created_at, updated_at, expires_at,
      sha256, original_sha256, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, ...cols, now, now, expires, sha, originalSha, version).one().id as number;
    try {
      const keys = traceKeys(this.project, id);
      await Promise.all([
        this.context.put(keys.log, logGz, { httpMetadata: { contentType: "application/gzip" } }),
        this.context.put(keys.steps, stepsGz, { httpMetadata: { contentType: "application/gzip" } }),
      ]);
    } catch (e) {
      this.sql.exec("DELETE FROM traces WHERE id = ?", id);
      throw e;
    }
    if (earlier) this.sql.exec("UPDATE traces SET superseded_by = ? WHERE id = ?", id, earlier.id);
    const view = this.traceView(this.traceRow(id));
    this.emit("trace.added", { actor: actor.id, task: taskId, change: changeId, data: { id, source, steps: view.steps, redactions: red.count, version, sha256: sha, ...(earlier ? { supersedes: earlier.id } : {}) } });
    return { ...view, supersedes: earlier?.id ?? null, appended: !!earlier && append, ...this.traceWarning(view) };
  }

  // ── OpenTelemetry: agents stream their sessions while they work ──────────

  /**
   * POST /otlp/v1/logs from Claude Code or Codex. Each event becomes a step line held per session; the held lines
   * become (a new version of) the session's trace when the agent submits or updates a change, when someone opens a
   * change's Intent, or once a session's oldest held line is five minutes old. /v1/traces and /v1/metrics are
   * accepted and dropped, so an exporter set up for every signal doesn't keep retrying.
   */
  private async receiveOtlp(actor: Agent, req: Request, version: string | undefined, signal: string | undefined) {
    if (version !== "v1" || !signal) { await req.arrayBuffer().catch(() => null); throw new HttpError(404, "OpenTelemetry goes to /otlp/v1/logs"); }
    if (actor.role === "human" && !actor.traceKey && actor.id !== "admin") throw new HttpError(403, "people send traces with a trace key (Connect an agent › Session traces), so they're filed under their agent");
    if (signal !== "logs") { await req.arrayBuffer().catch(() => null); return { partialSuccess: {} }; }
    const type = req.headers.get("content-type") ?? "";
    if (/protobuf/i.test(type)) await req.arrayBuffer().catch(() => null);
    if (/protobuf/i.test(type)) throw new HttpError(415, "Mergery reads OTLP as JSON: set OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json (Claude Code) or protocol = \"json\" (Codex)");
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_TRACE_BYTES) throw new HttpError(413, `an OpenTelemetry batch is at most ${MAX_TRACE_BYTES / 1024 / 1024} MB`);
    let raw: ArrayBuffer = await req.arrayBuffer();
    if (/gzip/i.test(req.headers.get("content-encoding") ?? "")) raw = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    let doc: unknown;
    try { doc = JSON.parse(new TextDecoder().decode(raw)); } catch { throw new HttpError(400, "send OTLP/JSON (an ExportLogsServiceRequest)"); }
    const lines = otlpLogLines(doc);
    const now = Date.now();
    for (const l of lines) {
      this.sql.exec("INSERT INTO otlp_events (agent_id, under_id, trace_key, agent_name, session, kind, ts, seq, line, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        actor.id, actor.under?.id ?? null, actor.traceKey ?? null, actor.name, l.session.slice(0, 200), l.agent, l.ts, l.seq, l.line, now);
    }
    // Sessions that have waited long enough, or grown large, become traces now; the rest wait for the next batch.
    const due = this.sql.exec("SELECT agent_id, session FROM otlp_events GROUP BY agent_id, session HAVING MIN(created_at) < ? OR COUNT(*) >= 400", now - 5 * 60_000).toArray();
    for (const d of due) await this.flushOtlp(d.agent_id as string, d.session as string).catch((e) => console.error("otlp flush", e));
    return { partialSuccess: {} };
  }

  /** Every held OpenTelemetry session (of these agents, or all), into traces. Never throws: a trace is evidence, not a gate. */
  private async flushOtlpFor(agentIds?: string[]) {
    const rows = this.sql.exec("SELECT DISTINCT agent_id, session FROM otlp_events").toArray()
      .filter((r) => !agentIds || agentIds.includes(r.agent_id as string));
    for (const r of rows) await this.flushOtlp(r.agent_id as string, r.session as string).catch((e) => console.error("otlp flush", e));
  }

  private async flushOtlp(agentId: string, session: string) {
    const rows = this.sql.exec("SELECT id, under_id, trace_key, agent_name, kind, line FROM otlp_events WHERE agent_id = ? AND session = ? ORDER BY ts, seq, id", agentId, session).toArray();
    if (!rows.length) return;
    const last = rows[rows.length - 1].id as number;
    const text = rows.map((r) => r.line as string).join("\n");
    // The tasks and changes the session's Mergery calls named, as the changes it worked on.
    const m = mentionsOf(text);
    const links = [...m.changes, ...(m.tasks.length ? this.sql.exec(`SELECT id FROM changes WHERE task_id IN (${m.tasks.map(() => "?").join(",")})`, ...m.tasks).toArray().map((x) => x.id as number) : [])];
    const first = rows[0];
    const actor: Agent = { id: agentId, name: (first.agent_name as string) ?? agentId, role: "builder", ...(first.under_id ? { under: { id: first.under_id as string, name: "" } } : {}), ...(first.trace_key ? { traceKey: first.trace_key as string } : {}) };
    const earlier = this.sql.exec(`SELECT id FROM traces WHERE agent_id = ? AND session_id = ? AND ${LIVE_TRACE} LIMIT 1`, agentId, session).toArray().length > 0;
    // Remembered, so a change submitted after this flush still finds the session that worked on its task.
    const tasks = new Set([...m.tasks, ...(m.changes.length ? this.sql.exec(`SELECT task_id FROM changes WHERE id IN (${m.changes.map(() => "?").join(",")})`, ...m.changes).toArray().map((x) => x.task_id as number) : [])]);
    for (const t of tasks) if (Number.isInteger(t)) this.sql.exec("INSERT OR IGNORE INTO otlp_mentions (agent_id, session, task_id) VALUES (?, ?, ?)", agentId, session, t);
    await this.uploadTrace(actor, new Request("https://do/otlp"), { text, session, source: "steps", runner: first.kind === "codex" ? "codex otel" : first.kind === "claude-code" ? "claude code otel" : "otel", append: earlier, ...(links.length ? { links } : {}) }, false);
    this.sql.exec("DELETE FROM otlp_events WHERE agent_id = ? AND session = ? AND id <= ?", agentId, session, last);
  }

  /** A change just submitted or updated: the streamed sessions that named its task are its traces too. */
  private linkStreamedTraces(changeId: number) {
    const task = this.change(changeId).task_id as number;
    for (const m of this.sql.exec("SELECT agent_id, session FROM otlp_mentions WHERE task_id = ?", task).toArray()) {
      const t = this.sql.exec(`SELECT id, links, change_id FROM traces WHERE agent_id = ? AND session_id = ? AND ${LIVE_TRACE} ORDER BY id DESC LIMIT 1`, m.agent_id, m.session).toArray()[0];
      if (!t) continue;
      const links: number[] = JSON.parse((t.links as string) ?? "[]");
      if (links.includes(changeId)) continue;
      this.sql.exec("UPDATE traces SET links = ?, change_id = COALESCE(change_id, ?), task_id = COALESCE(task_id, ?) WHERE id = ?", JSON.stringify([...links, changeId].sort((x, y) => x - y)), changeId, task, t.id);
    }
  }

  /** Whether an agent (or another agent of its key or person) sends its sessions over OpenTelemetry, so asking it to attach one would be twice. */
  private streamsTraces(actor: Agent): boolean {
    const ids = [actor.id, actor.under?.id].filter(Boolean) as string[];
    const q = `(agent_id IN (${ids.map(() => "?").join(",")}) OR agent_id IN (SELECT id FROM agents WHERE via IN (${ids.map(() => "?").join(",")})))`;
    return !!this.sql.exec(`SELECT 1 FROM otlp_events WHERE ${q} LIMIT 1`, ...ids, ...ids).toArray().length
      || !!this.sql.exec(`SELECT 1 FROM traces WHERE runner LIKE '%otel' AND created_at > ? AND ${q} LIMIT 1`, Date.now() - 7 * 86_400_000, ...ids, ...ids).toArray().length;
  }

  /** GET /traces/otel-env?for=claude-code|codex: what to set so an agent streams its sessions here. The key stays a placeholder. */
  private otelEnv(actor: Agent, url: URL) {
    const agent = url.searchParams.get("for") === "codex" ? "codex" : "claude-code";
    const name = url.searchParams.get("name")?.trim() || undefined;
    const key = url.searchParams.get("key")?.trim() || "$MERGERY_KEY";
    if (name && name.length > 40) throw new HttpError(400, "an agent name is 40 characters at most");
    return { ...otelSetup(url.origin, this.project, agent, key, name), collecting: this.traceSettings.askAll,
      note: agent === "codex" ? "Add this to ~/.codex/config.toml (Codex reads no variable for the key, so put it in place of $MERGERY_KEY)." : "Set these where Claude Code starts: your shell profile, the env block of ~/.claude/settings.json, or a hosted environment's variables. With a literal key in place of $MERGERY_KEY in a file, keep the file private." };
  }

  /**
   * An upload Mergery couldn't read into steps is kept, but reviewers get no
   * steps from it: say so, and how to send one it can read.
   */
  private traceWarning(view: { source: string; steps: number }) {
    if (view.steps > 0) return {};
    const why = view.source === "text"
      ? "Mergery didn't recognize this log's format, so it is kept as plain text"
      : `Mergery read this as ${view.source} but found no steps in it`;
    return { warning: `${why}: reviewers can read it, but the Intent view can't link to its steps. Send the agent's own session log (Claude Code's transcript .jsonl, Codex's rollout .jsonl, \`opencode export <session>\`, or \`opencode run --format json\` output), or write steps yourself. ${STEP_FORMAT}` };
  }

  private async serveTrace(id: number): Promise<Response> {
    const r = this.traceRow(id);
    if (r.removed_at) throw new HttpError(410, `trace ${id} was removed (${r.removed_reason}); its fingerprint stays on record`);
    const obj = await this.context.get(traceKeys(this.project, id).log);
    if (!obj) throw new HttpError(404, `trace ${id} is missing from storage`);
    // Plain text, never rendered: a log can hold anything an agent read.
    return new Response(await gunzip(new Uint8Array(await obj.arrayBuffer())), { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, no-store" } });
  }

  /** The OTLP trace id a stored trace always exports with: the same across exports, and unique to the project and trace. */
  private async otlpTraceId(id: number) {
    return (await sha256Hex(`mergery:${this.project}:trace:${id}`)).slice(0, 32);
  }

  /** A trace as OTLP/JSON, for Honeycomb, Grafana or any OpenTelemetry backend: POST it to their /v1/traces. Same reads as /raw. */
  private async traceOtlp(id: number) {
    const r = this.traceRow(id);
    if (r.removed_at) throw new HttpError(410, `trace ${id} was removed (${r.removed_reason}); its fingerprint stays on record`);
    return toOtlp({ project: this.project, traceId: await this.otlpTraceId(id), id, version: r.version ?? 1, agentName: this.agentName(r.agent_id), source: r.source,
      sessionId: r.session_id, sha256: r.sha256 ?? null, startedAt: r.started_at, endedAt: r.ended_at, models: JSON.parse(r.models ?? "[]") }, await this.traceSteps(id));
  }

  /** A change's intent as OTLP/JSON: its acts link to their steps in each trace's own export (GET /traces/:id/otlp). */
  private async changeIntentOtlp(id: number) {
    const intent = await this.changeIntent(id);
    const ids = new Map<number, string>();
    for (const e of intent.evidence) ids.set(e.trace as number, await this.otlpTraceId(e.trace as number));
    const traceId = (await sha256Hex(`mergery:${this.project}:change:${id}:intent`)).slice(0, 32);
    return intentToOtlp(this.project, traceId, intent as any, (t) => ids.get(t) ?? "0".repeat(31) + "1");
  }

  /**
   * Whoever uploaded it, or one of the project's people, can delete a trace:
   * all its versions' content goes, but the record that it existed (who sent
   * it, its fingerprints, who removed it and when) stays.
   */
  private async removeTrace(actor: Agent, id: number) {
    const r = this.traceRow(id);
    if (r.agent_id !== actor.id && (actor.role !== "human" || actor.standin)) throw new HttpError(403, "only whoever uploaded a trace, or one of the project's people, can delete it");
    if (r.removed_at) return { ok: true, id, removed: this.traceView(r).removed };
    const versions = r.session_id
      ? this.sql.exec("SELECT id FROM traces WHERE agent_id = ? AND session_id = ? AND removed_at IS NULL", r.agent_id, r.session_id).toArray().map((x) => x.id as number)
      : [id];
    for (const v of versions) await this.dropTrace(v, actor.id, "deleted");
    this.emit("trace.removed", { actor: actor.id, task: r.task_id, change: r.change_id, data: { id, versions, sha256: r.sha256 } });
    return { ok: true, id, versions };
  }

  /** The content goes; a row with the fingerprints stays as the record. */
  private async dropTrace(id: number, by: string | null, reason: string) {
    const keys = traceKeys(this.project, id);
    await this.context.delete([keys.log, keys.steps]);
    this.sql.exec("UPDATE traces SET removed_at = ?, removed_by = ?, removed_reason = ?, stored = 0 WHERE id = ?", Date.now(), by, reason, id);
  }

  /** Traces past their plan's retention go, a few at a time, whenever traces are read or written (no alarm needed). */
  private async pruneTraces() {
    const old = this.sql.exec("SELECT id FROM traces WHERE removed_at IS NULL AND expires_at IS NOT NULL AND expires_at < ? LIMIT 50", Date.now()).toArray().map((r) => r.id as number);
    for (const id of old) await this.dropTrace(id, null, "expired");
  }

  /**
   * What a change was meant to do and who decided what, for reviewing intent
   * instead of code: the person's asks and decisions, the agent's acts on the
   * change's files with the reasons it gave, each pinned to a step of a
   * fingerprinted trace.
   */
  private async changeIntent(id: number) {
    await this.flushOtlpFor();
    const ch = this.change(id);
    const task = this.task(ch.task_id);
    const files: unknown = typeof ch.files === "string" ? JSON.parse(ch.files) : ch.files;
    const paths: string[] = (Array.isArray(files) ? files : []).map((f: any) => (typeof f === "string" ? f : f?.path)).filter(Boolean);
    const traces = this.sql.exec(`SELECT * FROM traces WHERE ${LIVE_TRACE} AND (change_id = ? OR EXISTS (SELECT 1 FROM json_each(traces.links) WHERE value = ?)) ORDER BY id`, id, id).toArray() as any[];
    const person: any[] = [];
    const agent: any[] = [];
    for (const t of traces) {
      const it = intentOf(await this.traceSteps(t.id), { paths, taskId: ch.task_id as number, changeId: id });
      for (const a of it.asks) person.push({ kind: "ask", text: a.text, at: a.ts, trace: t.id, seq: a.seq });
      for (const a of it.acts) agent.push({ ...a, at: a.ts, trace: t.id, agent: t.agent_id, agentName: this.agentName(t.agent_id) });
    }
    const people = new Set(["admin", ...this.sql.exec("SELECT id FROM agents WHERE role = 'human'").toArray().map((r) => r.id as string)]);
    for (const d of this.decisionRows("retired_at IS NULL AND (change_id = ? OR task_id = ?)", id, ch.task_id)) person.push({ kind: "decision", text: d.decision, question: d.question, at: d.created_at, by: d.by, byName: d.byName });
    for (const r of this.sql.exec("SELECT reviewer, verdict, body, created_at FROM reviews WHERE change_id = ? AND verdict != 'comment' ORDER BY id", id).toArray()) {
      if (people.has(r.reviewer as string)) person.push({ kind: "review", text: `${r.verdict === "approve" ? "approved" : "requested changes"}${r.body ? `: ${r.body}` : ""}`, at: r.created_at, by: r.reviewer, byName: this.agentName(r.reviewer as string) });
    }
    person.sort((x, y) => (x.at ?? 0) - (y.at ?? 0));
    // What the agent told Mergery itself: its plan, why each file is in the change, and what it submitted. Every change has
    // some of this, so the Intent view works with no session trace; a trace pins acts to steps, these are marked stated.
    const stated = statedIntent({
      intents: this.sql.exec("SELECT paths, description, reasons, created_at FROM intents WHERE task_id = ? AND agent_id = ? ORDER BY id", ch.task_id, ch.agent_id).toArray() as any[],
      explained: this.explainedFor(ch), paths, summary: ch.summary as string | null, changeId: id, submittedAt: ch.created_at as number, agentName: this.agentName(ch.agent_id as string) ?? undefined,
      traced: agent.filter((a) => a.kind === "edit").flatMap((a) => a.files as string[]),
    });
    const plans = stated.filter((a) => a.what.startsWith("Planned"));
    agent.unshift(...plans);
    agent.push(...stated.filter((a) => !plans.includes(a)));
    return {
      change: id, title: ch.title, summary: ch.summary, paths, traced: traces.length > 0,
      task: { id: task.id, title: task.title, description: task.description, by: task.created_by, byName: task.created_by ? this.agentName(task.created_by as string) : null, byPerson: people.has(task.created_by as string), from: this.taskFrom(task).from },
      // The person the change's agent worked for when it was submitted.
      directedBy: this.humanRef((ch.human as string | null) ?? this.humanOf(ch.agent_id))?.login ?? null,
      person, agent,
      evidence: traces.map((t) => ({ trace: t.id, agent: t.agent_id, agentName: this.agentName(t.agent_id), person: this.humanRef(this.humanOf(t.agent_id))?.login ?? null, version: t.version ?? 1, sha256: t.sha256, session: t.session_id })),
      unexplained: paths.filter((p) => !agent.some((a) => a.kind === "edit" && (a.why || a.trace) && a.files.some((f: string) => f === p || f.endsWith(`/${p}`)))),
    };
  }

  /** The files of a change that neither a trace nor the author's own words explain, for a nudge at submit. */
  private unexplainedHint(id: number): string | null {
    const ch = this.change(id);
    const why = this.explainedFor(ch);
    const files = (ch.files as FileChange[]).map((f) => f.path);
    const missing = files.filter((p) => !why[p]);
    if (files.length < 2 || !missing.length) return null;
    const shown = missing.slice(0, 5).join(", ") + (missing.length > 5 ? ` and ${missing.length - 5} more` : "");
    return `${missing.length} of ${files.length} files have no reason a reviewer can read in the Intent view (${shown}). Add one line each with update_change {changeId: ${id}, explanations: {path: why}}: what you changed there and why.`;
  }

  /** Check a trace's stored log still matches the fingerprint taken when it arrived. */
  private async verifyTrace(id: number) {
    const r = this.traceRow(id);
    if (r.removed_at) return { id, ok: false, sha256: r.sha256, removed: this.traceView(r).removed };
    const obj = await this.context.get(traceKeys(this.project, id).log);
    if (!obj) return { id, ok: false, sha256: r.sha256, reason: "the log is missing from storage" };
    const now = await sha256Hex(await gunzip(new Uint8Array(await obj.arrayBuffer())));
    return { id, ok: !!r.sha256 && now === r.sha256, sha256: r.sha256, current: now, originalSha256: r.original_sha256 };
  }

  /** Every version of a trace's session, oldest first, removed ones included. */
  private traceVersions(id: number) {
    const r = this.traceRow(id);
    const rows = r.session_id
      ? this.sql.exec("SELECT * FROM traces WHERE agent_id = ? AND session_id = ? ORDER BY id", r.agent_id, r.session_id).toArray()
      : [r];
    return { versions: rows.map((x) => this.traceView(x)) };
  }

  // ── attachments: screenshots, builds, logs and documents agents post ─────

  private attachmentRow(id: number) {
    const r = this.sql.exec("SELECT * FROM attachments WHERE id = ?", id).toArray()[0];
    if (!r) throw new HttpError(404, `no attachment ${id}`);
    return r as any;
  }

  private attachmentView(r: any) {
    return {
      id: r.id, name: r.name, contentType: r.content_type, kind: kindOf(r.content_type), size: r.size, sha256: r.sha256, caption: r.caption ?? "",
      agent: r.agent_id, agentName: this.agentName(r.agent_id), task: r.task_id, change: r.change_id, createdAt: r.created_at,
      url: `/api/projects/${this.project}/attachments/${r.id}/raw`,
    };
  }

  private attachmentsWhere(where: string, arg?: number, limit = 200) {
    return this.sql.exec(`SELECT * FROM attachments WHERE ${where} ORDER BY id DESC LIMIT ?`, ...(arg === undefined ? [] : [arg]), limit).toArray().map((r) => this.attachmentView(r));
  }

  private listAttachments(q: URLSearchParams) {
    const limit = Math.min(200, Math.max(1, Number(q.get("limit") ?? 50)));
    if (q.get("change")) return this.attachmentsWhere("change_id = ?", Number(q.get("change")), limit);
    if (q.get("task")) return this.attachmentsWhere("task_id = ?", Number(q.get("task")), limit);
    if (q.get("project") === "1") return this.attachmentsWhere("task_id IS NULL AND change_id IS NULL", undefined, limit);
    return this.attachmentsWhere("1 = 1", undefined, limit);
  }

  /** Store a file an agent posts, on a change, a task, or the project when it names neither. */
  private async attach(actor: Agent, req: Request, body: any, raw: boolean) {
    try {
      const name = cleanName(body.name);
      const type = typeOf(name, raw ? req.headers.get("content-type") : body.contentType);
      const declared = Number(req.headers.get("content-length") ?? "0");
      const used = (this.sql.exec("SELECT COALESCE(SUM(size), 0) AS n FROM attachments").one().n as number);
      if (raw && declared) checkSize(declared, used);
      const bytes = raw ? new Uint8Array(await req.arrayBuffer()) : bytesOf(body);
      checkSize(bytes.byteLength, used);
      let changeId: number | null = body.change !== undefined && body.change !== null && body.change !== "" ? Number(body.change) : null;
      let taskId: number | null = body.task !== undefined && body.task !== null && body.task !== "" ? Number(body.task) : null;
      if (changeId !== null) {
        const ch = this.change(changeId);
        if (taskId !== null && taskId !== ch.task_id) throw new HttpError(400, `change #${changeId} is for task #${ch.task_id}, not #${taskId}`);
        taskId = ch.task_id as number;
      } else if (taskId !== null) this.task(taskId);
      const caption = typeof body.caption === "string" ? body.caption.trim().slice(0, 500) : "";
      const digest = await digestOf(bytes);
      const id = this.sql.exec("INSERT INTO attachments (name, content_type, size, sha256, caption, agent_id, task_id, change_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        name, type, bytes.byteLength, digest, caption, actor.id, taskId, changeId, Date.now()).one().id as number;
      try {
        await this.context.put(`${this.project}/attachments/${id}`, bytes, { httpMetadata: { contentType: type }, sha256: digest });
      } catch (e) {
        this.sql.exec("DELETE FROM attachments WHERE id = ?", id);
        throw e;
      }
      const view = this.attachmentView(this.attachmentRow(id));
      this.emit("attachment.added", { actor: actor.id, task: taskId, change: changeId, data: { id, name, kind: view.kind, size: view.size, caption } });
      return view;
    } catch (e) {
      if (e instanceof AttachmentError) throw new HttpError(e.status, e.message);
      throw e;
    }
  }

  private async serveAttachment(id: number, download: boolean): Promise<Response> {
    const r = this.attachmentRow(id);
    const obj = await this.context.get(`${this.project}/attachments/${id}`);
    if (!obj) throw new HttpError(404, `attachment ${id} is missing from storage`);
    return new Response(obj.body, { headers: serveHeaders(r, { download }) });
  }

  /** Whoever posted it, or a person, can take an attachment down. */
  private async removeAttachment(actor: Agent, id: number) {
    const r = this.attachmentRow(id);
    if (r.agent_id !== actor.id && actor.role !== "human") throw new HttpError(403, "only whoever posted an attachment, or a person, can remove it");
    await this.context.delete(`${this.project}/attachments/${id}`);
    this.sql.exec("DELETE FROM attachments WHERE id = ?", id);
    this.emit("attachment.removed", { actor: actor.id, task: r.task_id, change: r.change_id, data: { id, name: r.name } });
    return { removed: id };
  }

  private async handoff(taskId: number) {
    const task = this.task(taskId);
    const changes = this.sql.exec("SELECT id FROM changes WHERE task_id = ? ORDER BY id", taskId).toArray();
    return {
      task,
      intents: this.sql.exec("SELECT * FROM intents WHERE task_id = ? ORDER BY id", taskId).toArray().map((r) => ({ ...r, paths: JSON.parse(r.paths as string) })),
      changes: await Promise.all(changes.map((c) => this.changeDetail(c.id as number))),
      history: this.rowsToEvents(this.sql.exec("SELECT * FROM events WHERE task_id = ? ORDER BY seq", taskId).toArray()),
      memory: await this.taskMemory(taskId),
    };
  }

  private state() {
    const agents = this.sql.exec("SELECT id, name, role, paused, created_at, last_seen FROM agents ORDER BY created_at").toArray();
    const live = this.taskIdSet();
    const tasks = this.sql.exec("SELECT * FROM tasks ORDER BY id").toArray().map((t) => ({ ...t, depends_on: this.liveIds(t.depends_on, live), related: this.liveIds(t.related, live) }));
    const changes = this.sql.exec("SELECT * FROM changes ORDER BY id").toArray().map((c) => ({ ...c, files: JSON.parse(c.files as string), undeclared: JSON.parse(c.undeclared as string), conflicts: c.conflicts ? JSON.parse(c.conflicts as string) : null }));
    const reviews = this.sql.exec("SELECT id, change_id, reviewer, verdict, body, created_at FROM reviews ORDER BY id").toArray();
    const events = this.rowsToEvents(this.sql.exec("SELECT * FROM events ORDER BY seq DESC LIMIT 150").toArray()).reverse();
    return {
      delegate: { ...this.delegateConfig, id: DELEGATE_ID, jevConnected: !!this.jevSource(), jevUses: this.jevSource() },
      project: { name: this.project, displayName: this.displayName, archived: this.archived, description: this.meta("description"), frozen: this.meta("frozen"), protectedPaths: this.protectedPaths, rulesProtected: this.rulesProtected, rulePatterns: RULE_PATTERNS, mainHead: this.meta("main_head"), mainVersion: this.mainVersion, requiredApprovals: this.requiredApprovals, checks: this.checks, visibility: this.isPrivate ? "private" : "public", jurisdiction: this.jurisdiction, placement: this.placement, remote: this.remoteUrl(this.mainRepo), importedFrom: JSON.parse(this.meta("imported_from") ?? "null"), mirror: this.mirrorSummary, trust: this.trustStatus },
      agents, agentStates: this.agentStates(), tasks, reviewTasks: this.reviewTasks(), intents: this.activeIntents(), changes, reviews, events,
      decisions: this.decisionRows("retired_at IS NULL ORDER BY id DESC LIMIT 40"),
      threads: this.sql.exec("SELECT id FROM threads WHERE status = 'open' OR updated_at > ? ORDER BY updated_at DESC LIMIT 50", Date.now() - 3600_000).toArray().map((r) => this.thread(r.id as number)),
    };
  }

  private acceptSocket(req: Request): Response {
    if (req.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify({ kind: "state", state: this.state() }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    if (msg === "state") ws.send(JSON.stringify({ kind: "state", state: this.state() }));
    if (msg === "overview") {
      // Asking once subscribes the page: from then on the overview is pushed to it, at most once a second.
      if (!ws.deserializeAttachment()?.overview) ws.serializeAttachment({ ...(ws.deserializeAttachment() ?? {}), overview: true });
      ws.send(JSON.stringify({ kind: "overview", overview: this.overviews.get() }));
    }
  }

  /** Pages that asked for the overview and get it pushed. The flag survives hibernation in the socket's attachment. */
  private overviewSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      try { return !!ws.deserializeAttachment()?.overview; } catch { return false; }
    });
  }
}

