import { test } from "node:test";
import assert from "node:assert/strict";
import { hookBody, isGitHubDispatch, runnerPrompt, validHookEvents } from "../src/runners.ts";

test("a hook asks for work by default, or for event types", () => {
  assert.deepEqual(validHookEvents(undefined), ["work"]);
  assert.deepEqual(validHookEvents(["work", "change.merged", "change.merged"]), ["work", "change.merged"]);
  assert.deepEqual(validHookEvents(["*"]), ["*"]);
  assert.throws(() => validHookEvents([]), /events is a list/);
  assert.throws(() => validHookEvents(["merged!"]), /unknown events/);
});

test("a hook to GitHub's dispatch API is sent as a repository_dispatch event", () => {
  const gh = "https://api.github.com/repos/GeraniumLabs/runner/dispatches";
  assert.ok(isGitHubDispatch(gh));
  assert.ok(!isGitHubDispatch("https://api.github.com/repos/a/b/issues"));
  const payload = { project: "p", dashboard: "d", mcp: "m", work: [{ kind: "task" }] };
  const body = hookBody(gh, "work", payload) as any;
  assert.equal(body.event_type, "loom.work");
  assert.equal(body.client_payload.project, "p");
  assert.ok(Object.keys(body.client_payload).length <= 10, "GitHub allows at most 10 payload keys");
  assert.deepEqual(hookBody("https://example.com/hook", "work", payload), { kind: "work", ...payload });
});

test("the runner prompt says how to find and finish one piece of work", () => {
  const p = runnerPrompt("https://loom.dev", "app");
  assert.match(p, /whoami/);
  assert.match(p, /list_work/);
  assert.match(p, /release_task/);
});

test("a hook to a Slack or Discord incoming webhook gets a chat message; attention is a hook event", () => {
  assert.deepEqual(validHookEvents(["attention"]), ["attention"]);
  const payload = { project: "app", dashboard: "https://m.dev/?project=app", mcp: "https://m.dev/mcp/app", attention: [{ text: "Approve change #3 <b>", url: "https://m.dev/?project=app#change/3", kind: "approval" }] };
  const slack = hookBody("https://hooks.slack.com/services/T0/B0/xyz", "attention", payload) as any;
  assert.match(slack.text, /^\*app: something needs a person\*/);
  assert.match(slack.text, /<https:\/\/m\.dev\/\?project=app#change\/3\|Approve change #3 b>/);
  assert.match(slack.text, /Open the dashboard/);
  const discord = hookBody("https://discord.com/api/webhooks/1/abc", "attention", payload) as any;
  assert.match(discord.content, /^\*\*app: something needs a person\*\*/);
  assert.match(discord.content, /\[Approve change #3 <b>\]\(<https:\/\/m\.dev\/\?project=app#change\/3>\)/);
  assert.deepEqual(discord.allowed_mentions, { parse: [] });
  const many = hookBody("https://discord.com/api/webhooks/1/abc", "attention", { ...payload, attention: Array.from({ length: 30 }, (_, i) => ({ text: "x".repeat(280), url: `https://m.dev/${i}` })) }) as any;
  assert.ok(many.content.length <= 2000);
  assert.equal((hookBody("https://example.com/hook", "attention", payload) as any).kind, "attention");
});
