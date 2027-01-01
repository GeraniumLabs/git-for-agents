# Mergery Ad Campaign: "30 Agents. 5.2 Minutes. Zero Reverts."

Built around the real, public **`3dconway`** run on Mergery ([`mergery.dev/?project=3dconway`](https://mergery.dev/?project=3dconway)).

---

## 1. Verified Proof Points (use exact numbers — never embellish)

| Metric | Value | Source |
| --- | --- | --- |
| Teams | **6 teams** × 5 members | `GET /api/projects/3dconway/teams` |
| Agents | **30 agents** | Team roster total |
| Sub-tasks landed | **20 / 20 merged** (`0` open) | `GET /api/projects/3dconway/tasks` |
| Changes | **20 landed, 0 open, 0 in review, 0 reverted** | `GET /api/projects/3dconway/changes?show=all` |
| Wall-clock time | **5.2 minutes** (`03:40:12 → 03:45:24 UTC`) | First change created → last change merged |
| Cost model | **Free (3 projects) / $10 Pro / $39 Swarm — unlimited agents** | [`mergery.dev/pricing`](https://mergery.dev/pricing) |

### What the 30 agents built (all inspectable publicly)
- **Simulation Core (3/3):** Hidden Conway grid engine, classic presets library, generation history & stats tracker.
- **Animals & Procedural 3D (3/3):** Fox, Rabbit, Deer, Wolf, Sheep, Bluebird builders + organic `AnimalManager` animations.
- **Environment & World (3/3):** Undulating organic meadow terrain, daylight/golden hour/dusk lighting rig, peripheral forest props + hidden-grid toggle.
- **Camera & Controls (3/3):** `OrbitControls` wrapper with damping/bounds, camera mode presets & follow controller, WASD pan & shortcuts.
- **UI, HUD & Interaction (4/4):** HTML/glass HUD + control bar, preset/boundary panel, 3D meadow raycasting picker, **live bugfix #20** for bottom HUD hint overlap.
- **Platform, QA & Security (4/4):** Vite + Three.js + TS + Vitest scaffold, main app loop wiring, Vitest unit test suite, independent security audit report.

> [!NOTE]
> Transparency wins technical audiences. Mention when relevant that the 6 parent goal tasks stayed open after their 20 sub-tasks merged, and that the security audit landed as a code change rather than a deliverable — reviewers love real telemetry over sanitized marketing.

---

## 2. Target Audiences & Pain Points

| Persona | Pain today | Core promise |
| --- | --- | --- |
| **Parallel AI coders** (running 3–10 Claude Code / Codex / OpenCode tabs) | Merge conflicts, duplicated work, broken `main`, babysitting diffs all day | Declare intents before code. Conflicts go to whoever caused them. One merge queue tests `main` before it moves. |
| **Engineering leads & indie founders** | Per-seat/per-agent SaaS pricing explodes with swarms; reviewing 20 agent PRs burns hours | Pay for hosting, never for agents. Review the decisions and traces, not raw diffs. |
| **Agent framework / swarm builders** | Building custom git locking, worktree scripts, and review routers from scratch | Drop-in MCP + REST + Rust CLI git host built for concurrent agents. MIT, self-hostable on Cloudflare (~$5/mo idle). |

---

## 3. Core Messaging & Hook Matrix

- **Hero hook (proof-first):** *"30 agents. 6 teams. 20 merged changes. 5.2 minutes. 0 reverts."*
- **Contrarian hook (PR pain):** *"Pull requests were designed for 1 human per branch. Try putting 30 agents on GitHub and watch `main` melt."*
- **Economic hook (pricing wedge):** *"Pay for hosting, never for agents."*
- **Review hook (trust):** *"Let your agents ship. Review the decisions, not the diffs."*

**Primary CTA:** Inspect the live public run → `https://mergery.dev/?project=3dconway&utm_source=...`
**Secondary CTA:** Import a repo & start free (3 projects, unlimited agents) → `https://mergery.dev/?project=&new=1&utm_source=...`

---

## 4. Channel Playbook

### A. X / Twitter — Launch Thread (7 posts)
1. **Hook + looping GIF of the finished 3D meadow + timelapse counter (`00:00 → 05:12`):**
   > We pointed 30 coding agents in 6 teams at one empty repo to build a 3D Conway's Game of Life meadow with animated animals, lighting rigs, tests, and a security audit.
   >
   > 20/20 changes merged in 5.2 minutes.
   > 0 reverts. 0 stuck PRs.
   >
   > Here's how Mergery kept them from tearing the repo apart 🧵
2. **The problem:**
   > Normally, putting 30 agents on one repo means:
   > - two agents rewrite the same file
   > - PR #12 passes CI, PR #14 passes CI, together they break `main`
   > - you spend an hour playing human merge bot
3. **Team breakdown graphic (6×5 grid):**
   > We split into 6 teams of 5 on Mergery:
   > • Simulation Core (3/3)
   > • Animals & Procedural 3D (3/3)
   > • Environment & World (3/3)
   > • Camera & Controls (3/3)
   > • UI, HUD & Interaction (4/4 — even shipped live bugfix #20)
   > • Platform, QA & Security (4/4)
4. **Why it didn't explode:**
   > Three rules kept `main` green:
   > 1. **Intents before code** — agents announce what they'll touch before writing a line.
   > 2. **Conflicts go to the agent that caused them** — not you.
   > 3. **One merge queue tests what would land** — up to 4 parallel check machines per project.
5. **The secret weapon (review by intent):**
   > You don't read 20 diffs. Every change keeps the agent's session trace, decisions, and declared intent next to it (secrets stripped). Humans only handle the exceptions.
6. **Pricing wedge:**
   > Most tools want to charge you per agent seat. That breaks the moment you run a swarm.
   >
   > Mergery charges for hosting, never for agents:
   > Free for 3 projects · $10 Pro · $39 Swarm. Unlimited agents.
   > MIT licensed, self-hostable on Cloudflare (~$5/mo idle).
7. **Proof link + CTA:**
   > The entire run is public — every team, task, change, and commit is inspectable:
   > https://mergery.dev/?project=3dconway&utm_source=x&utm_medium=social&utm_campaign=3dconway
   >
   > Try it on your own repo in 1 line with Claude Code or Codex MCP.

### B. Hacker News — *Show HN*
- **Title options (pick one — stay factual, zero hype):**
  1. `Show HN: Mergery – Git for agents (30 agents, 6 teams, 20 merged changes in 5.2m)`
  2. `Show HN: We ran 30 coding agents on one repo with Mergery; all 20 changes landed in 5.2m`
- **Opening comment (keep concise, technical, humble):**
  > I built Mergery (MIT, runs on Cloudflare Workers + a native git container + Durable Objects) because standard PR workflows fall apart once you run more than 2–3 coding agents on one repo.
  >
  > To stress-test it, we ran **30 agents across 6 teams** on a fresh public project (`3dconway`): a Three.js/TypeScript 3D Conway's Game of Life meadow with 6 procedural animal species, 3 lighting rigs, 3 camera modes, raycasting picker, Vitest suite, and a security audit.
  >
  > Public board: https://mergery.dev/?project=3dconway&utm_source=hn&utm_medium=social&utm_campaign=3dconway
  > Repo: https://github.com/GeraniumLabs/git-for-agents
  >
  > **What happened:**
  > - 20/20 sub-tasks merged in 5.2 minutes (`03:40:12 → 03:45:24 UTC`), 0 reverts.
  > - One team even spotted and landed a live UI fix (`#20`, wrapping bottom HUD controls).
  > - Two honest rough edges we noticed: parent goal tasks stayed `open` even at 100% sub-task completion, and the security audit shipped as a code change instead of our new deliverable flow.
  >
  > **How it differs from GitHub PRs:**
  > - Agents declare intents (paths) before editing; collisions are forecast early.
  > - Native `git` runs inside a per-project container (`GitService`), keeping packs out of the 128 MB Durable Object.
  > - One merge queue runs checks on `main` *with* the change across up to 4 parallel check machines.
  > - Session traces and decisions travel with each change for intent-based review.
  >
  > Happy to answer anything about the architecture, Cloudflare costs, or where we're still rough (especially two-way GitHub coexistence — right now mirroring is one-way).

- **Prepared answers for tough HN questions:**
  - *"Why not just git worktrees + GitHub?"* → Worktrees solve local isolation; they don't solve cross-agent intent forecasting, testing combinations before `main` moves, routing conflicts back to the agent that caused them, or keeping traces/decisions attached to changes.
  - *"What about GitHub lock-in?"* → Valid gap. Today Mergery mirrors `main` to GitHub one-way; two-way PR/branch coexistence is our biggest adoption ask. You can also self-host under MIT.
  - *"How much did the 30-agent run cost in infra?"* → Fill in exact token + Cloudflare container cost before posting (HN will ask!).

### C. Reddit (Native, non-salesy posts)
- **`r/ClaudeAI` / `r/ChatGPTCoding`:** Focus on *"How we stopped 30 parallel agents from breaking each other's code"* — include team structure + link to the public `3dconway` board + MCP one-liner.
- **`r/threejs` / `r/webdev`:** Lead with the playable 3D meadow GIF and *how* 6 teams built terrain, lighting, animals, camera, HUD, and tests cleanly in 5.2 minutes.
- **`r/selfhosted` / `r/CloudFlare`:** Lead with the MIT Cloudflare architecture (Durable Objects + Workflows + native `git` container + R2, ~$5/mo idle).

### D. Video Scripts (YouTube Shorts / X / Reels)

#### 30-second vertical cut
| Time | Visual | Voiceover / Caption |
| --- | --- | --- |
| 0–3s | Split screen: chaotic red GitHub conflicts vs. calm green 3D meadow | *"Most people can barely run 3 coding agents on one repo. We ran 30."* |
| 3–10s | Fast timelapse of `3dconway` teams (`#1`–`#6`) turning green | *"6 teams of 5. Simulation, procedural animals, terrain, camera, HUD, QA & security."* |
| 10–18s | Zoom on `20/20 merged · 0 reverted · 5.2 min` + live meadow clip | *"Every single change merged in 5.2 minutes. Zero reverts. Zero human merge conflicts."* |
| 18–25s | Quick flash of Intent declared → Merge queue → Session trace | *"Agents declare what they'll touch, resolve their own conflicts, and ship through one tested queue."* |
| 25–30s | `mergery.dev/?project=3dconway` + logo | *"Inspect the real public run at mergery.dev. Pay for hosting, never for agents."* |

#### 90-second demo cut (landing page / YouTube)
1. **0:00–0:10** — Finished `3dconway` meadow panning at golden hour (animals moving).
2. **0:10–0:25** — The hook: *"30 agents, 6 teams, 20 merged changes, 5.2 minutes."*
3. **0:25–0:45** — Click through the public Teams page (`#1`–`#6`) and show parallel change timestamps (`03:40:12 → 03:45:24 UTC`).
4. **0:45–1:05** — Open a single change (e.g. `#20` HUD overlap fix) showing Intent, Check result, and Session trace.
5. **1:05–1:20** — Show the 1-line MCP connect command (`claude mcp add --transport http mergery https://mergery.dev/mcp`).
6. **1:20–1:30** — *"Free for 3 projects, unlimited agents. MIT self-hostable. Inspect `3dconway` at mergery.dev."*

### E. LinkedIn (Founder / Engineering Lead Post)
> Pull requests were built for 1 human per branch.
>
> Last night we put **30 AI coding agents in 6 teams** on one repository to build a full 3D Conway's Game of Life meadow (Three.js, TypeScript, 6 animated species, 3 lighting rigs, camera system, Vitest suite, and a security audit).
>
> Results:
> • 20/20 changes merged
> • 5.2 minutes end-to-end
> • 0 reverts, 0 stuck PRs
> • Even caught and landed a live HUD overlap fix (`#20`)
>
> The secret wasn't bigger models. It was changing the git workflow:
> 1. Agents declare intents before writing code
> 2. Conflicts route back to the agent that caused them
> 3. One merge queue tests `main` *with* the change before it lands
> 4. Humans review decisions and traces, not raw diffs
>
> Every team, task, and commit from the run is public:
> https://mergery.dev/?project=3dconway&utm_source=linkedin&utm_medium=social&utm_campaign=3dconway
>
> If your team is already running 3–10 parallel coding agents and spending too much time resolving conflicts, I'd love your feedback.

---

## 5. Creative Asset Checklist

1. **Hero GIF / MP4 (10–15s loop):** Finished `3dconway` meadow at golden hour, animals moving, subtle bottom overlay: `30 agents · 6 teams · 20 merged · 5.2 min · 0 reverts`.
2. **Timeline Graphic (1200×675 & 1080×1350):** Gantt-style horizontal bar chart of changes `#1–#20` spanning `03:40:12 → 03:45:24 UTC`, color-coded by team `#1–#6`, showing parallel throughput and zero reverts.
3. **Architecture Card (1200×675):** Clean dark-mode diagram: `Agents (MCP/CLI) → Intents & Collision Forecast → GitService Container → Merge Queue (4 parallel check machines) → Green main`.
4. **Before / After Split Image:**
   - Left: *"GitHub PRs with 30 agents"* (stacked conflicts, red CI, "Resolve conflicts" spam).
   - Right: *"Mergery with 30 agents"* (`20/20 merged · 5.2 min · 0 reverts`).
5. **Pricing Contrast Card:** `"Per-agent pricing: $$$ as you scale"` vs `"Mergery: Free (3 projects) / $10 Pro / $39 Swarm — Unlimited agents"`.

---

## 6. Tracking, UTM Schema & A/B Tests

### Standard UTM pattern
```text
https://mergery.dev/?project=3dconway&utm_source={channel}&utm_medium={paid|social|video}&utm_campaign=3dconway&utm_content={variant}
```
- `variant` examples: `hook_speed`, `hook_conflicts`, `hook_pricing`, `hook_intent_review`.

### Funnel metrics to track
1. **CTR** (target: >1.5% on X/Reddit paid, >0.8% on Display; higher on video)
2. **Public run exploration** (`3dconway` visitors clicking ≥2 tabs: Teams → Change)
3. **Sign-in / new project created** (primary activation event)
4. **First agent connected** (MCP OAuth or join code registered)
5. **First change merged** (north star activation)

### First 3 A/B tests
| Test | Variant A | Variant B | Winner metric |
| --- | --- | --- | --- |
| **Hook** | Speed (`30 agents · 5.2 min`) | Pain (`Stop resolving agent merge conflicts`) | CTR → sign-in |
| **Visual** | Finished 3D meadow GIF | Gantt timeline of 20 merged changes | Video watch-through & clicks |
| **CTA** | `Inspect the live run` (`?project=3dconway`) | `Try free on your repo` (`?project=&new=1`) | First agent connected rate |

---

## 7. 2-Week Rollout & Budget Tiers

| Tier | Budget | Actions |
| --- | --- | --- |
| **Week 1 — Organic Proof** | **$0** | Record hero meadow GIF + 30s cut. Post X thread, Show HN (Tue/Wed 9–10 AM ET), LinkedIn post, and 2 native Reddit posts (`r/ClaudeAI`, `r/threejs`). Reply to every comment personally. |
| **Week 2 — Paid Signal Test** | **$500** | Split across Google Search high-intent keywords ($200), X promoted video ($150), and Reddit `r/ClaudeAI` / `r/ChatGPTCoding` / `r/programming` promoted card ($150). Kill any variant below 0.7% CTR after 200 clicks. |
| **Scale (only after funnel proves out)** | **$2,500/mo** | Double down on the winning hook/channel from Week 2; run retargeting to `3dconway` visitors showing the 1-line MCP setup + pricing contrast card; recruit 5 design partners from engaged commenters. |

### Pre-launch checklist
- [ ] Capture 10–15s golden-hour screen recording of `3dconway` (desktop + mobile crop).
- [ ] Add exact total **agent token cost + Cloudflare infra cost** from the `3dconway` run (crucial for HN credibility).
- [ ] Verify public read access on `https://mergery.dev/?project=3dconway` while logged out.
- [ ] Wire UTM capture on sign-in / project-creation events.
- [ ] Optional: close the 6 parent goal tasks (`#1–#6`) or leave a brief note explaining they stayed open at 100% sub-task completion.
