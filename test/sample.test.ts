import { test } from "node:test";
import assert from "node:assert/strict";
import { SAMPLE_PROJECT, ago, handleSample, retime, sampleFeatured, type Anchor } from "../src/sample.ts";

const H = 3_600_000;
const anchors: Anchor[] = [{ at: 1_000_000_000_000, ago: 72 * H }, { at: 1_000_000_001_000, ago: 24 * H }, { at: 1_000_000_002_000, ago: 2 * 60_000 }];

test("recorded moments are stretched between anchors and run at real pace outside them", () => {
  assert.equal(ago(anchors[0].at, anchors), 72 * H);
  assert.equal(ago(anchors[0].at + 500, anchors), 48 * H);
  assert.equal(ago(anchors[2].at, anchors), 120_000);
  assert.equal(ago(anchors[2].at + 30_000, anchors), 90_000);
  assert.equal(ago(anchors[2].at + 10 * 60_000, anchors), 0, "never in the future");
  assert.equal(ago(anchors[0].at - 1000, anchors), 72 * H + 1000);
});

test("retime moves milliseconds, git's seconds and ISO strings, and leaves other numbers alone", () => {
  const a: Anchor[] = [{ at: 1_796_000_000_000, ago: 48 * H }, { at: 1_796_000_010_000, ago: 60_000 }];
  const now = 1_900_000_000_000;
  const v = retime({ ts: 1_796_000_010_000, at: 1_796_000_010, id: 3, size: 4096, when: "2026-11-30T00:53:30.000Z and more", far: 1_827_536_010_000 }, now, a);
  assert.equal(v.ts, now - 60_000);
  assert.equal(v.at, Math.round((now - 60_000) / 1000));
  assert.equal(v.id, 3);
  assert.equal(v.size, 4096);
  // 1_796_000_010_000 is 2026-11-30T00:53:30Z: the end of the recording, a minute before now.
  assert.equal(v.when, `${new Date(now - 60_000).toISOString()} and more`);
  // A time far outside the recording (a trace's expiry, a year on) keeps its distance from the end.
  assert.equal(v.far, now - 60_000 + (1_827_536_010_000 - 1_796_000_010_000));
});

const call = async (path: string, init?: RequestInit) => {
  const [rest] = path.split("?");
  const res = handleSample(new Request(`https://mergery.test/api/projects/${SAMPLE_PROJECT}/${path}`, init), rest);
  return { status: res.status, body: await res.json() as any };
};

test("the sample never looks stale: everyone was seen minutes ago, and nobody is gone", async () => {
  const { status, body } = await call("search?state=present&limit=200");
  assert.equal(status, 200);
  assert.ok(body.agents.length >= 4);
  for (const a of body.agents) {
    assert.notEqual(a.state, "gone");
    assert.ok(Date.now() - a.lastSeen < 15 * 60_000, `${a.name} was seen ${Math.round((Date.now() - a.lastSeen) / 60_000)} minutes ago`);
    assert.ok(a.lastSeen <= Date.now());
  }
  const o = (await call("overview")).body;
  assert.ok(o.project.traces.public, "the sample's traces are published");
  assert.ok(o.recentlyMerged.length >= 3);
  for (const c of o.recentlyMerged) assert.ok(Date.now() - c.at < 4 * 24 * H && c.at <= Date.now());
});

test("the featured change has an Intent view anyone can read", async () => {
  const id = Number(sampleFeatured().split("/")[1]);
  const c = await call(`changes/${id}`);
  assert.equal(c.status, 200);
  assert.equal(c.body.status, "merged");
  const intent = await call(`changes/${id}/intent`);
  assert.equal(intent.status, 200);
  assert.ok(JSON.stringify(intent.body).includes("Counter"), "the person's decision is in the Intent view");
});

test("nothing in the sample can change", async () => {
  for (const [path, method] of [["tasks", "POST"], ["changes/3/reviews", "POST"], ["questions/answer", "POST"], ["settings", "POST"]]) {
    const r = await call(path, { method, body: "{}" });
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.match(r.body.error, /sample project/);
  }
  assert.equal((await call("me")).status, 403);
  assert.equal((await call("nothing-like-this")).status, 404);
});

test("the search box finds the sample's agents and tasks", async () => {
  const r = await call("search?q=slid&limit=8");
  assert.ok(r.body.tasks.some((t: any) => /sliding/i.test(t.title)));
  assert.ok((await call("search?q=ada&limit=8")).body.agents.some((a: any) => a.name === "ada"));
});
