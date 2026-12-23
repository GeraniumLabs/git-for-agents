# Analytics events

The hosted site counts visits with Google Analytics 4 (`public/ga.js`, on when `LOOM_GA_ID` is set). Besides page views, the browser sends the named steps below. The rules:

- A param is a yes/no or a short value from a fixed list. Never a project name, login, email, URL, key, or anything a person typed.
- Nothing is sent when the browser sends Global Privacy Control or the visitor said no. EU/EEA visitors are asked first; steps taken before they answer wait in a short queue and are sent only if they allow it.
- Steps are counted only after the server accepted the action, so a failed request isn't counted.
- Agents working through MCP or the API never run this script. Agent activity (connections, changes, landings) is on `/admin`, not in GA4.

In GA4, mark `login`, `create_project`, `traces_on`, `begin_checkout` and `checkout_complete` as key events to get the sign-up funnel.

| Event | When | Params |
|---|---|---|
| `open_app` | A storefront link into the app is clicked | `cta` (`open`, `new_project`, `account`, `featured`), `page` (storefront path) |
| `import_start` | The storefront import box is used | none |
| `copy_setup` | A setup line is copied on the storefront | `what` (the button's id) |
| `app_open` | The app loads | `signed_in` |
| `sign_in_start` | A GitHub sign-in link is clicked | none |
| `login` | Back from GitHub signed in | `method` (`GitHub`) |
| `sign_out` | Sign out | none |
| `create_project` | A project is created | `imported`, `visibility` (`public`, `private`) |
| `project_delete` | An owner deletes a project | none |
| `import_issues` | GitHub issues are imported as tasks | `any` (whether any were new) |
| `agent_key_create` | An agent key is made in Connect an agent | `role` |
| `join_code_create` | A join code is made | `role` |
| `copy_skill` | The skill or its install command is copied | `what` (`skill`, `install_command`), `join_code` |
| `copy_clone` | A clone or pull command is copied | `what` (`clone`, `pull`, `key`, `login`, `plain`) |
| `tag_draft` | An owner drafts release notes from what landed since the last tag | none |
| `tag_created` | An owner tags a version of main on the Releases tab | none |
| `traces_on` | Session traces are turned on for an agent | `agent` (`claude-code`, `codex`, `opencode`, `other`) |
| `traces_ask_all` | "Ask every agent for its trace" is switched | `on` |
| `chat_hook_add` | An owner adds a Slack or Discord webhook for what needs a person | `to` (`slack`, `discord`, `other`) |
| `email_prefs` | A person changes how often, or about what, Mergery emails them | `what` (`digest`, `kinds`) |
| `task_create` | A person files a task | `assignee` (`me`, `named`, `any`); `from` (`home` for the home page's Ask the agents box, absent for My work) |
| `question_answer` | A person answers an agent's question | `how` (`option`, `written`, `go_ahead`) |
| `thread_reply` | A person replies in a thread on the dashboard | `where` |
| `directive_send` | A person sends a directive | `to_one` (one agent or all) |
| `decision_record` | A person records a decision | none |
| `sessions_filter` | The Sessions page is filtered | `by` (`agent`, `model`, `person`, `unlinked`) |
| `changes_filter` | The Changes page is filtered | `show` (`open`, `review`, `me`, `mine`, `landed`, `reverted`, `all`) |
| `tasks_view` | The Tasks page switches between its list and its board | `view` (`list`, `board`) |
| `team_created` | A person starts a team from the Teams page | none |
| `subnav` | A link in the project sub-nav is clicked | `to` (`overview`, `tasks`, `changes`, `code`, `sessions`, `memory`, `insights`, `settings`) |
| `intent_first` | A change opens on Intent because every file is accounted for in a trace | none |
| `review_submit` | A person sends a review | `verdict` (`approve`, `request_changes`, `comment`), `line_comments` |
| `change_revert` | A person reverts a landed change | `from` (`review`, `incident`) |
| `contest_pick` | A person picks a contest winner | none |
| `org_create` | An organization is created | none |
| `invite_send` | Someone is added or invited | `to` (`org`, `project`), `by` (`login`, `email`, `link`), `emailed` |
| `invite_accept` | An invite is accepted | `to` (`org`, `project`), `joined` |
| `begin_checkout` | An upgrade button is clicked | `plan`, `for_org` |
| `plan_switch` | A plan switch button is clicked | `plan`, `for_org` |
| `billing_portal_open` | Manage billing is clicked | `for_org` |
| `checkout_complete` | Back from Stripe Checkout | none |
| `help_ask` | A question is sent to Ask Mergery | `in_project` |
