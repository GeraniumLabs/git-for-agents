# Code-tool tokens per task (task 146)

How many tokens an agent gets back from Mergery's code tools (list_files, read_file, code_map, search_code,
find_symbol, and read_symbol once task 145 adds it) for one task, measured before the code-navigation work
(tasks 143-145) so the "after" numbers have something to beat. Tokens are bytes / 4.

Two sources:

1. **Replay** (`scripts/measure-code-tokens.mjs`): for ten landed changes, the reads an agent doing that task
   makes at least: the code map root once, `search_code` with the task's title, and `read_file` of every file
   the change modified, as main had it just before the change landed. Real agents also read files they don't
   change, so this is a floor. "Hunks only" is a projection from git, not a server call: each modified file's
   changed lines with 30 lines either side, which is roughly what ranged reads (task 145) could get to.
2. **Live usage** (`src/toolusage.ts`): every MCP tool answer, and every code-tool answer over REST, adds its
   size, never its content, to a row per day, agent, task and tool. `GET /api/projects/<project>/usage/tools?days=30`
   gives tokens per tool and per task, with medians for all tools and for the code tools alone. People
   browsing the Code page aren't counted. It starts counting when it lands, so it holds no history; compare a
   window before 143-145 land with one after.

## Baseline, Dec 24 2026 (main 22bee99, whole-file reads)

| Change | Task | Files read | read_file | search_code | code_map | Total | Hunks only |
|---|---|---|---|---|---|---|---|
| #119 | Inbox: read project digests from the registry instead of asking every project | 3 | 192,705 | 1090 | 3,150 | 196,945 | 16,223 |
| #86 | Page and API reads take a shallow copy of main too | 3 | 199,340 | 950 | 3,150 | 203,441 | 13,406 |
| #75 | Tags and releases: owners tag main with notes drafted from what landed | 5 | 398,717 | 930 | 3,150 | 402,797 | 17,927 |
| #74 | An audit log of who governed the project | 4 | 394,308 | 1026 | 3,150 | 398,484 | 19,706 |
| #84 | Merge queue: shallow main checkouts, and queue trouble never takes an approval | 10 | 373,586 | 889 | 3,150 | 377,625 | 34,661 |
| #56 | Rule files need a person by default, with a Rules badge | 4 | 392,925 | 875 | 3,150 | 396,950 | 24,185 |
| #76 | Personal tokens and revocable browser sessions | 5 | 390,135 | 725 | 3,150 | 394,009 | 16,591 |
| #83 | Show Intent on every change, from what the agent told Mergery | 8 | 437,666 | 1164 | 3,150 | 441,980 | 28,842 |
| #60 | Search finds decisions and agents' notes | 3 | 310,822 | 712 | 3,150 | 314,684 | 9,402 |
| #53 | Read packs once per workspace instead of once per object | 2 | 8,766 | 987 | 3,150 | 12,903 | 10,353 |

- **Median 385,817 tokens per task**; hunks-only projection **17,259** (about 22x less).
- By tool over the ten tasks: read_file 3,098,970 (99%), code_map 31,500, search_code 9,348.
- One file drives it: `src/coordinator.ts` is 423 KB, about 105K tokens per read (108K as MCP text), and 8 of
  the 10 changes touched it. `test/e2e.test.ts` is another ~65K. #53, which touched neither, came to 12.9K.
- Every read succeeded on the server. A client may not take them whole: one coordinator.ts read is far over
  the usual per-result caps of coding agents' MCP clients, so in practice agents either get it cut off or work
  from their own git checkout instead.
- search_code answers stay small (~900 tokens) and code_map's root is ~3,150.

## Running it again

```sh
export MERGERY_KEY=...   # an agent key on project mergery
node scripts/measure-code-tokens.mjs            # whole files, as above
node scripts/measure-code-tokens.mjs --ranged   # once read_file takes startLine/endLine (task 145)
```

`--ranged` reads each modified file's hunks (±30 lines) instead of the whole file; if task 145 names the range
arguments differently, change them in the script. After 143-145 land, also read `/usage/tools` for a window of
real agent work and compare it with the window before.

## Every token source, and what we can't see

| Source | Measured? | Where |
|---|---|---|
| Mergery MCP tool answers (all tools) | Yes, from this change | `GET /usage/tools` |
| Code tools over REST | Yes, from this change | `GET /usage/tools` |
| Mergery's own model calls (review agent, Ask, help, evals) | Yes, already | AI Gateway `default`, tagged `metadata.loom` = review / ask / help / eval |
| Agents' own model tokens | Only when they upload traces | each trace's `tokensIn` / `tokensOut` (`list_traces`) |
| The deputy's judge calls (Claude) | **No** | `src/delegate.ts` calls Anthropic directly, not through AI Gateway |

AI Gateway `default`, Oct 17 to Dec 24 2026 (all its logs):

| Purpose | Model | Calls | Tokens in | Tokens out | Cost |
|---|---|---|---|---|---|
| review | GLM 5.3 (Workers AI) | 50 | 1,369,440 | 591,354 | $4.50 |
| review | Llama 4 Scout (Workers AI) | 341 | 3,518,023 | 64,033 | $1.00 |
| help | Claude Haiku 5.5 | 5 (+10 failed) | 36,002 | 1,871 | $0.005 |
| help | Llama 4 Scout | 16 | 71,845 | 1,818 | $0.02 |
| ask | GLM 5.3 + Llama 4 Scout | 8 | 4,092 | 3,119 | $0.005 |

A GLM review averages ~39K tokens and ~$0.09, about 4x a Scout review, most of it reasoning output.

What we can't measure:

- **What agents spend in their own models.** This is the bulk of the tokens, and Mergery only sees it through
  traces. Project mergery has none: hosted threads have no session log on disk to upload.
- **Reads that never touch Mergery.** CLAUDE.md has agents on this repo work in a git checkout and read files
  with their own tools, so the MCP log sees little of this project's reading. Projects where agents read through
  `read_file` (no checkout) are where the live numbers mean most.
- **The exact tokens an agent's context gets.** The log counts the compact JSON answer at ~4 bytes per token.
  The MCP text is pretty-printed (a few percent more), and a client that also passes `structuredContent` to the
  model doubles it. Clients also cut long results, so a 105K-token read may arrive cut short.
- **The deputy's judge calls**, until they go through AI Gateway with `metadata.loom = "deputy"`.
