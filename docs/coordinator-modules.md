# Splitting src/coordinator.ts

`src/coordinator.ts` holds `ProjectCoordinator`, the Durable Object behind every
project. It grew past 11,000 lines, so it is being split into modules under
`src/coordinator/`, one area at a time. This page is the layout and the rules
each split follows.

## Layout

| File | Holds |
|---|---|
| `src/coordinator.ts` | The class: constructor, migrations, storage, `fetch` dispatch, alarm, and the areas not moved yet. |
| `src/coordinator/context.ts` | `Coord`, the part of the class a module may use (`Pick<ProjectCoordinator, …>`). |
| `src/coordinator/shared.ts` | Small helpers the class and modules share (`HttpError`, `json`, `aliveAt`, …). It imports nothing from `../coordinator`. |
| `src/coordinator/<area>.ts` | One area's functions, moved from the class. |

Moved so far: `teams.ts` (agent teams), `traces.ts` (session traces, OpenTelemetry streams, attachments), `people.ts` (join codes, people), `quotas.ts` (per-agent scopes, quotas and usage), `tasks.ts` (tasks, claims, and intents: declare, release, which task an intent is for, active intents, undeclared files), `reviews.ts`, `events.ts`, `notify.ts`, `git.ts` (remotes and tokens, main's objects, git reads and writes, push events), `merge.ts` (the merge queue: passes, retries, conflicts, reconcile, sync, what happens on landing), `mergeflow.ts` (merges run as Workflows), `mirror.ts` (main out to GitHub, release tags), `checks.ts` (checks, check secrets, git notes, reverts, bisects), `previews.ts`, `effects.ts` (the side-effect outbox, below), `threads.ts` (discussions, contracts and questions: open, reply, answer, answer a group, resolve, reopen), `activity.ts` (search, contribution activity for the grids, agent profiles), `registry.ts` (the `__registry` instance's routes: projects, creators and waitlist, plans and pools, sign-ins, the admin page, inbox digests). Pure helpers with no storage stay where they
were (`src/teams.ts`, `src/traces.ts`, `src/billing.ts`…); a module in
`src/coordinator/` is the part that touched `this`.

### The git seam

`git.ts` is where the coordinator meets Artifacts: `openMain`, `mainRemote`,
`remote`, `token` and `seed`, plus the reads and writes built on them. The git
service (task 118) replaces this seam, so new code that needs a checkout or a
token goes through these functions, not `Workspace.open` or `co.store` directly.
The merge queue, the mirror and checks move next to it, each in its own module,
and call git only through `git.ts`. `commits()` stays in the class (a hot spot)
but reads through `readCommits`. `alarm()` stays too and calls `mergeBatch` and
`reconcileMerging`.

### Side effects go through the outbox

Email, webhooks (stand-ins and runners), Trust writes, the mirror's pushes and the review
agent's model calls don't run in the object. `sendEffect(co, body, key)` in `effects.ts`
writes the job to the `effects` table and sends it to the `loom-effects` Queue; the Worker
(`src/effects.ts`) makes the call and reports back to `POST https://do/effects/<id>`, and
`onReport` records it where the old inline code did (`last_delivery`, `recordMirror`,
`review()`, `trust_links`). A failed try is retried by the Queue (30 s doubling, 5 tries),
then the dead-letter queue marks the job dead. New code with a slow outside call adds a
kind to `EffectBody` rather than awaiting it here. Secrets travel sealed. Without the
`EFFECTS` binding (local dev) the object runs the job itself. People see the queue at
`GET /settings/effects`. Test buttons and "Push now" still call inline, since a person waits
for the answer.

### Merges as Workflows

With the `MERGE_FLOW` binding, `alarm()` still picks each batch from the SQL
queue, but starts a `MergeFlow` Workflow (`src/mergeflow.ts`) instead of
merging in the alarm. Its steps call the class's `mergeFlow*` methods, which
run one step of `merge.ts` each (`foldMerge`, `checkMerge`, `landMerge`,
`afterMerge`) through `mergeflow.ts`. Between steps the tip waits on a
`mergery-merge/<run>-…` branch of main's repository, so every step reopens main
with `openMain` and holds nothing in memory. One Workflow merge runs per project
(`merge_flow` in meta); its `end` step clears it and re-arms the alarm, and the
alarm's `watchFlow` settles one whose instance died. Without the binding,
`mergeBatch` runs the same steps inline, carrying one checkout.

### The git service (task 118)

Two engines answer to the same calls, both typed `GitRepo` (`src/gitops.ts`):
the in-Worker `Workspace` (isomorphic-git over a MemoryFS, inside the
project's 128 MB) and `RemoteWorkspace` (`src/gitservice.ts`), a session in
the project's git service: native git in a container owned by the
`GitService` Durable Object (`GIT` binding), running `git-service/server.ts`.
The merge, blame and diff logic both run is `src/gitcore.ts`, so a merge gives
the same tree and conflicts on either (`test/gitservice.test.ts` checks that).
The service keeps whole histories, so `isAncestor`'s `deep` and the depth
arguments mean nothing there. Locally, run the server by hand
(`PORT=8791 node --import tsx git-service/server.ts`) and set
`GIT_SERVICE_URL=http://127.0.0.1:8791`.

## Rules

1. **Plain functions, coordinator first.** A method `private teamRow(id)` becomes
   `export function teamRow(co: Coord, id)`. Inside, `this.x` becomes `co.x`. The
   class calls it as `teamRow(this, id)`. No classes, no mixins, no `bind`.
2. **The parameter is `co`.** Not `c`: the code already uses `c` for change rows.
3. **Pure moves.** No behaviour change, no renames beyond what the move needs (a local
   that shadows a moved function's name gets a new name). Review is then a diff of
   `this.` to `co.`.
4. **One area per change**, landed fast, so the other agents editing
   `coordinator.ts` rebase over small moves.
5. **What a module needs from the class goes in `Coord`** and loses `private` on the
   class. Keep the list short: if a moved function needs many class members, move
   the area they belong to first, or leave the function in the class.
6. **No runtime import cycles.** Modules import `../coordinator` with
   `import type` only. Values they share with the class go in `shared.ts`.
7. **Banner sections are the unit.** The class is divided by `// ── area ──` banners;
   move a whole section. When a section runs into code that stays, end it at a
   method with `@name` (the attachments section runs into `handoff()` and `state()`).
8. **Getters stay on the class.** Callers read them as properties
   (`this.traceSettings`), so `move-section.py` leaves them under the section banner;
   list one in `Coord` if a module reads it.
9. **Leave a pointer.** The banner a moved section leaves behind (with any getters
   under it) says where the code went: `// ── join codes and people: in
   src/coordinator/people.ts; … ──`.
10. **Core helpers stay on the class.** Members every area reads (`agentName`,
   `humanOf`, `task`, `change`, `emit`…) are the class's job; moving them would
   rewrite every module's `co.x` calls.
11. **Hot spots stay put** until their own tasks land: `overview()`, `state()`,
   `acceptSocket`, `alarm()`, `commits()`.

## Tools

`scripts/coordinator-split/move-section.py` moves one banner section and rewrites the
calls; `imports.py` lists the import lines the new module needs (check each: it
matches words, so a property called `byName` looks like an import); `prune-imports.py`
drops imports `coordinator.ts` no longer uses. Both print what
to check. Afterwards: add the header and imports to the module, add the members it
printed to `Coord` and drop their `private`, then `npm run typecheck` (it finds
shadowed names) and `npm test`, with `LOOM_E2E_URL` set for the end-to-end tests.
