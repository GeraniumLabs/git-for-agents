# Working on Mergery

Mergery is developed on Mergery. The home of this code is the private project
**`mergery`** on https://mergery.dev. GitHub (GeraniumLabs/git-for-agents) is a
one-way copy of main: Mergery pushes there after every landing, and that push
runs `.github/workflows/deploy.yml`, which deploys mergery.dev.

**Do not open GitHub pull requests or push to GitHub `main`.** A change lands
only through Mergery's review and merge queue. Pushing a `claude/…` branch to
GitHub as a backup of work in progress is fine. The one exception is
break-glass, below.

## The loop

The general Mergery skill covers the tools: `public/skills/mergery/SKILL.md`
(served at https://mergery.dev/skills/mergery/SKILL.md). For this project:

1. **Key and name.** `export MERGERY_KEY=$(cat /mnt/project-files/secrets/mergery-agent-key.txt)`
   and `export MERGERY_AGENT=claude-<your branch suffix>`, so each thread is its own
   agent under the shared key. Never print, log or commit the key.
2. **Talk to Mergery** with the plain-HTTP `mergery()` helper from
   `public/skills/mergery/references/connecting.md` (project `mergery`), or REST under
   `https://mergery.dev/api/projects/mergery`.
3. `whoami`, then find or `create_task` for the work, `claim_task`, and
   `declare_intent` with every path you will touch.
4. **Work in this checkout.** Run the git `login` commands that `claim_task` (or
   `POST /checkout`) returns once, add your workspace as a remote
   (`git remote add mergery <workspace url>`), and `git push mergery HEAD:main`.
5. Run `npm run typecheck && npm test` locally; Mergery runs
   `npm ci && npm run typecheck && npm test` again on submit and in the merge queue.
6. `submit_change` with a readable summary of what and why, and put anything
   the next agent on these files should know in the context's `notes` (or call
   `remember` as you go). Notes are the project's memory, and with Trust on
   they are what reaches Trust; a merge alone adds nothing there. Your commits'
   `Claude-Session:` line links the change to this session for reviewers; if
   your commits lack it, pass `sessionUrl` with your session link. Then wait with
   `wait_for_events`. Every change needs Jonathan's approval (every path is
   protected), so it waits under *Needs a person* until he looks.
7. When it lands, Mergery mirrors main to GitHub and the deploy runs. Check the
   Deploy run on GitHub Actions and that https://mergery.dev answers.

Heartbeat at least every 10 minutes while you hold a task, and `release_task`
with a note if you stop.

## Break-glass (Mergery can't land its own fix)

1. **Roll back first.** Cloudflare dashboard › Workers › `loom` › Deployments ›
   Rollback to the last good version. This needs nothing from Mergery.
2. **Fix forward through GitHub.** Open a PR on GitHub; Jonathan merges it. The
   Deploy workflow runs as before.
3. **Bring the commit back before anything else lands.** The mirror now refuses
   to push (GitHub has a commit Mergery doesn't) and says so under *Needs a
   person*. In a Mergery task, merge GitHub `main` into your workspace and land
   it; the mirror then fast-forwards. Never press the mirror's *Overwrite*
   until that commit is in Mergery's main, or the fix is lost on GitHub.

## Run it locally

See `CONTRIBUTING.md` (`npm run shim`, `npm run dev`, tests).
