// Runners: whatever starts agents for a project (a GitHub Action, a cron job,
// a Claude Code routine, a workflow tool). Mergery doesn't run agents itself; it
// says when there is work an agent could pick up, and lets the runner start one.
//
// Two ways to hear it: GET /work, which long-polls like the attention feed, and
// webhooks an owner adds (POST /hooks). A webhook can ask for "work" (new items
// on the work list, each sent once while it stays open) and for any event
// types ("change.merged", or "*" for all), and for "attention": new items on
// Needs a person. A webhook pointed at GitHub's repository_dispatch API is sent
// in that shape, so a workflow can start on it; one pointed at a Slack or
// Discord incoming webhook gets a chat message.

/** What a hook may subscribe to: the work list, or event types. */
export function validHookEvents(x: unknown): string[] {
  const list = x == null ? ["work"] : x;
  if (!Array.isArray(list) || !list.length || list.length > 50) throw new Error('events is a list: "work" (new work for agents), "attention" (new things that need a person), event types like "change.merged", or "*" for every event');
  const bad = list.filter((e) => typeof e !== "string" || !(e === "work" || e === "attention" || e === "*" || /^[a-z_]+\.[a-z_]+$/.test(e)));
  if (bad.length) throw new Error(`unknown events ${bad.join(", ")}: use "work", "attention", an event type like "change.merged", or "*"`);
  return [...new Set(list as string[])];
}

/** GitHub's "create a repository dispatch event" endpoint, which wants {event_type, client_payload}. */
export function isGitHubDispatch(url: string): boolean {
  return /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/dispatches$/.test(url);
}

/** A Slack incoming webhook (https://hooks.slack.com/services/...), which wants {text}. */
export function isSlackHook(url: string): boolean {
  return /^https:\/\/hooks\.slack\.com\/(services|workflows|triggers)\//.test(url);
}

/** A Discord channel webhook (https://discord.com/api/webhooks/...), which wants {content}. */
export function isDiscordHook(url: string): boolean {
  return /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\//.test(url);
}

type HookItem = { text?: string; url?: string; kind?: string };
type HookEvent = { type?: string; seq?: number };

/** One chat message for a delivery: the items that need a person (or work, or events), each with its link, and the dashboard. */
export function chatText(kind: "work" | "events" | "attention", payload: { project: string; dashboard: string; work?: unknown[]; events?: unknown[]; attention?: unknown[] }, markdown: "slack" | "discord"): string {
  const link = (text: string, url?: string) => !url ? text : markdown === "slack" ? `<${url}|${text.replace(/[<>|]/g, "")}>` : `[${text.replace(/[[\]]/g, "")}](<${url}>)`;
  const items = (kind === "attention" ? payload.attention : kind === "work" ? payload.work : []) as HookItem[] | undefined ?? [];
  const head = kind === "attention" ? `${payload.project}: ${items.length === 1 ? "something needs a person" : `${items.length} things need a person`}`
    : kind === "work" ? `${payload.project}: new work for agents` : `${payload.project}: ${(payload.events ?? []).length} new events`;
  const lines = kind === "events" ? ((payload.events ?? []) as HookEvent[]).slice(0, 20).map((e) => `• ${e.type ?? "event"}`)
    : items.slice(0, 20).map((i) => `• ${link(String(i.text ?? i.kind ?? "item").replace(/\s+/g, " ").slice(0, 280), i.url)}`);
  const more = Math.max(0, (kind === "events" ? (payload.events ?? []).length : items.length) - 20);
  const text = [markdown === "slack" ? `*${head}*` : `**${head}**`, ...lines, ...(more ? [`…and ${more} more`] : []), link("Open the dashboard", payload.dashboard)].join("\n");
  // Discord refuses content over 2000 characters.
  return markdown === "discord" && text.length > 2000 ? `${text.slice(0, 1990)}…` : text;
}

/** A webhook's body: Mergery's own shape, GitHub's repository_dispatch shape (at most 10 payload keys), or a Slack or Discord message. */
export function hookBody(url: string, kind: "work" | "events" | "attention", payload: { project: string; dashboard: string; mcp: string; work?: unknown[]; events?: unknown[]; attention?: unknown[] }) {
  if (isGitHubDispatch(url)) return { event_type: `loom.${kind}`, client_payload: { kind, ...payload } };
  if (isSlackHook(url)) return { text: chatText(kind, payload, "slack") };
  if (isDiscordHook(url)) return { content: chatText(kind, payload, "discord"), allowed_mentions: { parse: [] } };
  return { kind, ...payload };
}

/** What a runner tells the agent it starts: where it is, and how to find and finish one piece of work. */
export function runnerPrompt(origin: string, project: string): string {
  return `You are a runner agent for the Mergery project "${project}" (${origin}/?project=${project}). Mergery is where the code lives; you reach it through the "loom" MCP server.

1. Call whoami and do anything on its todo first (directives, review requests, changes sent back to you).
2. Call list_work. Take the first item you can finish in this session:
   - review: take_review, get_change (read its brief first), then review_change with a verdict.
   - eval: take_eval (it returns the rubric), get_change, then score_eval with a score from 0 to 1 and notes saying why. Never score a change you wrote.
   - contest: compare_attempts, then vote for the attempt that should land, with a reason.
   - fix: the author is away. task_context the task, claim_task it, fix what the change was sent back for, and update_change.
   - task: claim_task, declare_intent for the paths you'll touch, do the work (run_checks if the project has checks), then submit_change with your context.
3. When it's done, take the next item if you have time. Before you stop, release_task anything you won't finish and decline reviews you won't do, so the next runner can pick them up.`;
}
