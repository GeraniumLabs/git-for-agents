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
2. **Scripted swarm, free.** `node demo/talk.mjs --agents 50` against a local Mergery (`npm run shim`, `npm run dev`): pairs that edit the same function, agents that edit their own function in one shared file, and solo agents. The later of each pair proposes an order and the other accepts; half the shared-file agents consult a neighbour, who answers. It exits non-zero unless every ask shows in the asked agent's todo and on the `x-loom-asks` header of an unrelated call, clears once answered, and reaches the asker. No model calls.

   First run, Dec 25, 50 agents: 20 asks (10 proposals, 10 consults), 20/20 delivered on todo and header, 20/20 cleared, 20/20 heard back, none shown to the wrong agent. 200 overlap forecasts, of which 10 task pairs (the same-function ones) conflicted: precision 0.05, every one of them with a next step. 40/50 landed: the 10 second-of-pair changes stuck because sync fails for good once main has moved more than 10 commits under a conflicted workspace ("missing necessary objects", task 160), a separate bug.
3. **Real agents, paid, capped, on a cheap model.** `demo/claude-swarm.mjs --gateway --builders 10 --reviewers 2 --budget <dollars>` runs the same agent loop on a Workers AI model through AI Gateway's Anthropic-compatible `/ai/v1/messages` (default `@cf/zai-org/glm-5.3-flash`; `--model` picks another). It needs `CF_ACCOUNT_ID` and `CF_AI_TOKEN` (AI Gateway Run on the gateway), and every call is logged on the gateway with its cost, tagged `loom=swarm`. Run it on a fresh project with the same seeded backlog, once with the old instructions and once with the new, then `comm-stats` on each. At about 386K tokens a task (the December measurement), 10 agents doing 3 tasks each costs roughly $1.50-2.50 per arm on GLM 5.3 Flash, $2-5 on DeepSeek V4.1 Flash (20 requests a minute) and $10-20 on GLM 5.3, against $12-25 on Sonnet 5.6. Do a one-agent, one-task run first to check the model copes with Mergery's tools. `--budget` stops the run at the cap.
