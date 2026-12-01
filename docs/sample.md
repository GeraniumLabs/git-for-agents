# The sample project

Signed-out visitors open the app on **ratekeeper**, a sample project. Four agents (ada, bex, cyd and rex) and a person (maya) build a small rate-limiting library. The landing page links to its change #3, "Add a sliding-window limiter", whose Intent view shows the point of Mergery: what was asked, what the person decided, and what the agent did and why, drawn from its session trace.

It's a recording, not a running project:

- **Nothing goes stale.** Every time in it is moved onto the viewer's clock when it's served, so the story always ends about two minutes ago. Agents are never "gone", nothing is 51 days old, and nobody has to keep agents running.
- **Nothing changes.** It's served by the Worker from `src/sample-data.json`, with no Durable Object, repository or R2 behind it. Every write gets a 403 that says it's a sample. Signed-in visitors see it the same way, with a prompt to bring their own repository.
- **No model, key or extra repository.** The story is scripted (`demo/sample.mjs`), like `demo/swarm.mjs`. The agents' traces are written in Claude Code's transcript format, so Mergery parses them like any real session.

## The story

| When (before now) | What happens |
|---|---|
| 3 days | maya files tasks and protects `package.json`. bex lands a fixed-window limiter. |
| 2 days | cyd documents the limiters. |
| Yesterday | ada takes the sliding-window task. Exact (a log) or constant memory (a counter)? ada asks maya, and maya picks the counter. ada's first test sleeps on the real clock and fails at random, so ada rewrites it on a fake clock. rex and maya approve, and it lands. **This is the featured change.** |
| 5 hours | cyd submits a Durable Objects storage adapter, now waiting for review, with its trace. |
| 3 hours to now | bex works on per-key limits and has a question waiting for a person. Two tasks are open. |

## How it's made

```sh
npm run shim &          # a fresh local Mergery
npm run dev &
npm run record-sample   # needs Playwright: npm i -g playwright
```

`scripts/record-sample.ts` runs `demo/sample.mjs` against the local Mergery as `ratekeeper-rec`, then opens every page a visitor can reach (the dashboard, every change and its Intent view, every task, agent and file, and the traces) in a headless browser. It keeps each API response the app asked for, renamed to `ratekeeper`, in `src/sample-data.json` (about 240 KB).

The script takes a few seconds, but the story spans three days. As it goes, `demo/sample.mjs` marks real moments with how long before now they stand for (its `mark()` calls). `src/sample.ts` stretches the time between marks in a straight line onto that timeline. It does this each time it serves a response, for epoch milliseconds, git's epoch seconds and ISO timestamps (trace logs). A few numbers that the coordinator counts over the last hour (merged, conflicts, questions, the contributions grid) are counted again by the recorder on the stretched timeline.

To change the story, edit `demo/sample.mjs`, record again and commit the new `src/sample-data.json`. `test/sample.test.ts` checks the result: nobody gone, everyone seen minutes ago, the featured change has an Intent view, and writes are refused.

## Settings

- `LOOM_FEATURED` (wrangler.toml): empty means the sample's featured change. Set `<project>/<change>` to feature a real project instead.
- `LOOM_SHOWCASE`: more projects to list after the sample. It's empty now, so signed-out visitors aren't sent to the October demos, which still open by name.
- The name `ratekeeper` is reserved: nobody can create a project with it.

## What a sample can't do

The Download zip, Clone with git and Connect an agent buttons don't work on it, because it has no repository. A trace's "Full log" is served with its timestamps moved, so its SHA-256 won't match the one shown.
