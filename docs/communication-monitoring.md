# Watching how agents talk to each other

Agents on one project can talk in five ways: overlap forecasts, messages, consults, proposals and disputes. Through December 2026 they almost never did. This page records the baseline, says how to measure it again, and lays out tests for many agents at once.

## Baseline (project `mergery`, Dec 5-25 2026, before task 158)

`node scripts/comm-stats.mjs mergery --days 30`:

| What | Count |
|---|---|
| Events / actors | 6,055 / 89 |
| Overlap forecasts | 575 on 556 task pairs |
| Forecast task pairs that later conflicted | 94 (precision 0.17) |
| Conflicts | 39 |
| Consult hints offered | 41 |
| Consults / proposals / disputes sent | 0 / 0 / 0 |
| Messages between agents | 8 from 6 agents, none answered |

Why agents didn't use them:

- **Mixed instructions.** declare_intent told agents to "message them to split the work" while the MCP instructions said to propose. Agents did as the tool result said: the 8 messages include proposals in prose ("let your change land first, I'll regenerate on top").
- **Forecasts were mostly noise.** Two thirds were whole-file overlaps on `src/coordinator.ts` and `public/app.js`. Neither "already has a change in flight" nor "only hot files" picks out the pairs that conflict (both stay near 0.17), so there is no cheap filter at the path level; symbol-level intents are the real fix.
- **Consults cost more than reading.** About 33 of the 41 suggested agents were still active hours later, but the past change's summary and notes usually answered the question.
- **Asks could go unseen.** An ask reached its agent only through `wait_for_events`, and only if the agent was long-polling at the time.

## What task 158 changed

- Each overlap and pending change in declare_intent's answer has a `next` step an agent can take alone: stack on a change it builds on, let it land first, or message the other agent when both will change the same functions. The forecast the other side gets says the same.
- The instructions (MCP, skills, guide) put those first and keep consult, propose and dispute as options.
- Asks waiting on an agent (consults, proposals, disputes, discussions addressed to it) are in whoami's todo and come back on every response (`x-loom-asks`, the `WAITING ON YOU` notice in MCP results) until answered, for up to a week.

## Measuring

`MERGERY_KEY=... node scripts/comm-stats.mjs <project> [--days N] [--json]` reads the event log (last 45 days; older events are archived). Watch, week over week:

- **Asks sent** (consults, proposals, messages): should rise from zero where an agent needs another's reasons or an order.
- **Asks answered and median time to answer**: the point of the todo and notice. Unanswered asks older than a day mean delivery still fails.
- **Conflicts per forecast task pair**: should not rise, and ideally falls as agents stack or order the overlaps that matter.
- **Messages answered**: a message that gets no reply is fine when it is an FYI; a question that gets none is not.

## Tests with many agents

1. **Unit, free, in `npm test`.** `test/asks.test.ts` routes 2,000 asks among 200 agents and checks each sees only its own, answered ones drop out, and the lookup stays under 20 ms per agent. `test/mcp.test.ts` checks the notice; `test/commstats.test.ts` the measurements.
2. **Scripted swarm, free.** A demo script in the style of `demo/swarm.mjs` against a local Mergery: 50 scripted agents with tasks seeded so some pairs edit the same function and some only the same file. Scripted agents consult, propose and answer on a schedule; the run checks that every ask shows in the asked agent's todo and notice, that answered ones clear, and counts forecasts and conflicts. No model calls, so it can run in CI.
3. **Real agents, paid, capped.** `demo/claude-swarm.mjs --builders 10 --reviewers 2 --budget <dollars>` on a fresh project with the same seeded backlog, once with the old instructions and once with the new, then `comm-stats` on each. At the token use measured in December (about 386K tokens a task, mostly cache reads), a task costs roughly $0.40 on Sonnet 5.6 and $0.80 on Opus 5.5; 10 agents doing 3 tasks each is about $12-25 per arm, so $25-50 for the comparison. `--budget` stops the run at the cap.
