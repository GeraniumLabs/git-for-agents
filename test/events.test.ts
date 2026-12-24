import { test } from "node:test";
import assert from "node:assert/strict";
import { alreadyGone, projectOfWorkspace, pushOf, SubscriptionError, unsubscribe } from "../src/events";

test("a push event names the workspace repo, the ref and the new head", () => {
  const p = pushOf({ type: "cf.artifacts.repo.pushed", source: { type: "artifacts.repo", namespace: "loom", repoName: "todo-swarm-t12-a1b2c3" }, payload: { ref: "refs/heads/main", before: "aaa", after: "bbb", commits: [{}, {}] } });
  assert.deepEqual(p, { repo: "todo-swarm-t12-a1b2c3", ref: "refs/heads/main", before: "aaa", after: "bbb", commits: 2 });
});

test("other Artifacts events are not pushes", () => {
  assert.equal(pushOf({ type: "cf.artifacts.repo.cloned", source: { repoName: "x-t1-ab" } }), null);
  assert.equal(pushOf({ type: "cf.artifacts.repo.forked", payload: {} }), null);
  assert.equal(pushOf("nope"), null);
});

test("the project is read off a workspace name, dashes and all", () => {
  assert.equal(projectOfWorkspace("todo-swarm-t12-a1b2c3"), "todo-swarm");
  assert.equal(projectOfWorkspace("a-t2-team-t7-0f0f0f"), "a-t2-team");
  assert.equal(projectOfWorkspace("todo-swarm"), null, "main is not a workspace");
});

test("a subscription that is already gone counts as deleted", async () => {
  assert.equal(alreadyGone(new SubscriptionError("event subscription DELETE: 404 []", 404)), true);
  assert.equal(alreadyGone(new SubscriptionError("event subscription DELETE: 500 []", 500)), false);
  assert.equal(alreadyGone(new Error("network")), false);
  const env = { CF_ACCOUNT_ID: "acct", CF_EVENTS_TOKEN: "tok", ARTIFACTS_EVENTS_QUEUE_ID: "q" } as any;
  const real = globalThis.fetch;
  try {
    globalThis.fetch = (async () => Response.json({ success: false, errors: [{ code: 404, message: "not found" }] }, { status: 404 })) as any;
    await unsubscribe(env, "gone");
    globalThis.fetch = (async () => Response.json({ success: false, errors: [] }, { status: 500 })) as any;
    await assert.rejects(unsubscribe(env, "broken"), /500/);
  } finally {
    globalThis.fetch = real;
  }
});
