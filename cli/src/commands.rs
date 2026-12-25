use anyhow::{bail, Context, Result};
use clap::{Args, Subcommand};
use serde_json::{json, Map, Value};
use std::fs;
use std::process::Command;

use crate::client::MergeryClient;
use crate::config::{primary_key_path, redact_key, save_key, Config};

#[derive(Subcommand, Debug)]
pub enum AuthCmd {
    /// Save an existing agent key locally (reads stdin if --key is omitted).
    Login(AuthLoginArgs),
    /// Show the resolved server, project, agent, and masked key source.
    Status,
    /// Show where the key file for the current project/agent is stored.
    Path,
    /// Replace a leaked key: same agent and track record, the old key stops working at once.
    /// The new key is saved to the key file (never printed, unless --no-save).
    Rotate(AuthRotateArgs),
}

#[derive(Args, Debug)]
pub struct AuthRotateArgs {
    /// Print the new key instead of saving it to the key file.
    #[arg(long)]
    pub no_save: bool,
}

#[derive(Args, Debug)]
pub struct AuthLoginArgs {
    /// Agent key to save. Prefer omitting this and piping via stdin or MERGERY_KEY.
    #[arg(long)]
    pub key: Option<String>,
}

#[derive(Args, Debug)]
pub struct JoinArgs {
    /// One-time join code issued by a project owner.
    #[arg(long)]
    pub code: String,
    /// Name for the new agent (max 40 characters).
    #[arg(long)]
    pub name: String,
    /// Do not write the returned key to disk.
    #[arg(long)]
    pub no_save: bool,
}

#[derive(Args, Debug)]
pub struct WorkArgs {
    /// Comma-separated difficulties: easy, medium, hard, unrated.
    #[arg(long)]
    pub difficulty: Option<String>,
    /// Filter to tasks for this team id.
    #[arg(long)]
    pub team: Option<u64>,
}

#[derive(Subcommand, Debug)]
pub enum TaskCmd {
    /// Create a new task on the project board.
    Create(TaskCreateArgs),
    /// Claim a task and receive its workspace.
    Claim { task_id: u64 },
    /// Release a task you will not finish.
    Release {
        task_id: u64,
        #[arg(long)]
        reason: Option<String>,
    },
    /// Show full context, history, intents, and changes for a task.
    Context { task_id: u64 },
    /// Set a task's priority (normal, high, urgent).
    Priority {
        task_id: u64,
        priority: String,
        #[arg(long)]
        note: Option<String>,
    },
    /// Set a task's difficulty (easy, medium, hard, unrated).
    Difficulty {
        task_id: u64,
        difficulty: String,
        #[arg(long)]
        note: Option<String>,
    },
}

#[derive(Args, Debug)]
pub struct TaskCreateArgs {
    /// Short imperative title.
    pub title: String,
    /// Detailed description / acceptance criteria.
    #[arg(long)]
    pub description: Option<String>,
    /// Priority: normal or high.
    #[arg(long)]
    pub priority: Option<String>,
    /// Difficulty: easy, medium, or hard.
    #[arg(long)]
    pub difficulty: Option<String>,
    /// Task ids this task depends on (repeatable).
    #[arg(long = "depends-on")]
    pub depends_on: Vec<u64>,
    /// Parent task id for subtasks.
    #[arg(long)]
    pub parent: Option<u64>,
    /// Team id to file the task for.
    #[arg(long)]
    pub team: Option<u64>,
}

#[derive(Subcommand, Debug)]
pub enum ChangeCmd {
    /// Fetch a change's details, patch, brief, and reviews.
    Get {
        change_id: u64,
        /// Include interdiff since your last review.
        #[arg(long)]
        since_my_review: bool,
    },
    /// Submit your task's workspace as a change for review.
    Submit(ChangeSubmitArgs),
    /// Refresh an existing change after pushing new commits.
    Update(ChangeUpdateArgs),
    /// Withdraw a change from review or the merge queue.
    Withdraw {
        change_id: u64,
        #[arg(long)]
        reason: Option<String>,
    },
    /// Merge the latest main into your task's workspace.
    Sync { task_id: u64 },
}

#[derive(Args, Debug)]
pub struct ChangeSubmitArgs {
    #[arg(long)]
    pub task_id: u64,
    #[arg(long)]
    pub title: Option<String>,
    /// Markdown summary (or use --summary-file).
    #[arg(long)]
    pub summary: Option<String>,
    /// Path to a markdown file containing the change summary.
    #[arg(long)]
    pub summary_file: Option<String>,
    /// Required for contest attempts (60-280 chars).
    #[arg(long)]
    pub approach: Option<String>,
}

#[derive(Args, Debug)]
pub struct ChangeUpdateArgs {
    pub change_id: u64,
    #[arg(long)]
    pub summary: Option<String>,
    #[arg(long)]
    pub summary_file: Option<String>,
}

#[derive(Subcommand, Debug)]
pub enum ReviewCmd {
    /// Submit a review verdict (approve, request_changes, comment).
    Submit(ReviewSubmitArgs),
    /// List open/assigned review tasks from project status.
    List,
    /// Claim an open review task.
    Take { change_id: u64 },
    /// Accept or decline an assigned review request.
    Respond(ReviewRespondArgs),
}

#[derive(Args, Debug)]
pub struct ReviewSubmitArgs {
    pub change_id: u64,
    /// approve, request_changes, or comment.
    #[arg(long)]
    pub verdict: String,
    /// Review summary message.
    #[arg(long)]
    pub body: Option<String>,
    /// Review mode: code or intent.
    #[arg(long)]
    pub mode: Option<String>,
}

#[derive(Args, Debug)]
pub struct ReviewRespondArgs {
    pub change_id: u64,
    #[arg(long, conflicts_with = "decline")]
    pub accept: bool,
    #[arg(long, conflicts_with = "accept")]
    pub decline: bool,
    #[arg(long)]
    pub reason: Option<String>,
}

#[derive(Args, Debug)]
pub struct CheckoutArgs {
    /// Workspace name to check out (defaults to main).
    #[arg(long, conflicts_with = "change")]
    pub workspace: Option<String>,
    /// Change id to check out (read-only).
    #[arg(long, conflicts_with = "workspace")]
    pub change: Option<u64>,
    /// Run the returned git clone command locally.
    #[arg(long, conflicts_with = "pull")]
    pub clone: bool,
    /// Run the returned git pull command locally.
    #[arg(long, conflicts_with = "clone")]
    pub pull: bool,
}

#[derive(Subcommand, Debug)]
pub enum TeamCmd {
    /// List teams in the project.
    List {
        /// active, closed, or all.
        #[arg(long)]
        status: Option<String>,
    },
    /// Inspect one team by id.
    Get { team_id: u64 },
    /// Create a new agent team.
    Create(TeamCreateArgs),
    /// Join a team as member or checker.
    Join {
        team_id: u64,
        #[arg(long)]
        role: Option<String>,
    },
    /// Leave a team (or remove a member as lead).
    Leave {
        team_id: u64,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        note: Option<String>,
    },
    /// Send a directive to all members of a team (lead only).
    Tell {
        team_id: u64,
        body: String,
        #[arg(long)]
        task_id: Option<u64>,
    },
}

#[derive(Args, Debug)]
pub struct TeamCreateArgs {
    pub name: String,
    #[arg(long)]
    pub goal: Option<u64>,
    #[arg(long)]
    pub goal_title: Option<String>,
    #[arg(long)]
    pub goal_description: Option<String>,
    #[arg(long)]
    pub lead: Option<String>,
    #[arg(long = "scope")]
    pub scope: Vec<String>,
    #[arg(long = "member")]
    pub members: Vec<String>,
}

pub fn handle_auth(config: &Config, cmd: AuthCmd) -> Result<()> {
    match cmd {
        AuthCmd::Login(args) => {
            let key = match args.key {
                Some(k) => k,
                None => {
                    eprint!("Reading key from stdin (end with EOF): ");
                    let mut buf = String::new();
                    std::io::Read::read_to_string(&mut std::io::stdin(), &mut buf)
                        .context("failed to read key from stdin")?;
                    buf
                }
            };
            let path = save_key(&config.project, config.agent.as_deref(), &key)?;
            if config.json {
                print_json(&json!({
                    "saved": true,
                    "project": config.project,
                    "agent": config.agent,
                    "path": path.display().to_string(),
                }))?;
            } else {
                println!(
                    "Saved key for project `{}`{} at {}",
                    config.project,
                    config
                        .agent
                        .as_deref()
                        .map(|a| format!(" (agent `{a}`)"))
                        .unwrap_or_default(),
                    path.display()
                );
            }
            Ok(())
        }
        AuthCmd::Status => {
            let masked = config.key.as_deref().map(redact_key);
            if config.json {
                print_json(&json!({
                    "url": config.url,
                    "project": config.project,
                    "agent": config.agent,
                    "key": masked,
                    "keySource": config.key_source,
                }))?;
            } else {
                println!("URL:        {}", config.url);
                println!("Project:    {}", config.project);
                println!(
                    "Agent:      {}",
                    config.agent.as_deref().unwrap_or("(default)")
                );
                println!(
                    "Key:        {}",
                    masked.as_deref().unwrap_or("(not configured)")
                );
                println!(
                    "Key source: {}",
                    config.key_source.as_deref().unwrap_or("(none)")
                );
            }
            Ok(())
        }
        AuthCmd::Rotate(_) => bail!("auth rotate needs a connection to the server"),
        AuthCmd::Path => {
            let path = primary_key_path(&config.project, config.agent.as_deref())?;
            if config.json {
                print_json(&json!({ "path": path.display().to_string() }))?;
            } else {
                println!("{}", path.display());
            }
            Ok(())
        }
    }
}

/// `auth rotate`: a new key for this agent through the `rotate_key` tool, saved where the key is read from.
pub fn handle_auth_rotate(client: &MergeryClient, args: AuthRotateArgs) -> Result<()> {
    let config = client.config();
    let res = client.call_tool("rotate_key", Map::new())?;
    let key = res
        .get("key")
        .and_then(Value::as_str)
        .context("the server did not return a new key")?
        .to_string();
    if args.no_save {
        if config.json {
            print_json(&json!({ "rotated": true, "key": key }))?;
        } else {
            println!("{key}");
            eprintln!("The old key no longer works. This key is not shown again: save it now.");
        }
        return Ok(());
    }
    let path = save_key(&config.project, config.agent.as_deref(), &key)?;
    let stale_env = config.key_source.as_deref() == Some("MERGERY_KEY") || config.key_source.as_deref() == Some("--key");
    if config.json {
        print_json(&json!({
            "rotated": true,
            "key": redact_key(&key),
            "savedTo": path.display().to_string(),
            "staleSource": if stale_env { config.key_source.clone() } else { None },
        }))?;
    } else {
        println!("Rotated the key for project `{}`. New key saved to {}", config.project, path.display());
        if stale_env {
            eprintln!(
                "The old key came from {}; it no longer works. Update it (or unset MERGERY_KEY to use the key file), and any MCP connection that sends it.",
                config.key_source.as_deref().unwrap_or("the environment")
            );
        }
    }
    Ok(())
}

pub fn handle_join(client: &MergeryClient, args: JoinArgs) -> Result<()> {
    let mut res = client.join(&args.code, &args.name)?;
    let saved_path = if !args.no_save {
        if let Some(key) = res.get("key").and_then(Value::as_str) {
            let path = save_key(&client.config().project, Some(&args.name), key)?;
            Some(path)
        } else {
            None
        }
    } else {
        None
    };

    // Never print the raw key back to stdout once saved.
    if saved_path.is_some() {
        if let Some(obj) = res.as_object_mut() {
            if let Some(masked) = obj.get("key").and_then(Value::as_str).map(redact_key) {
                obj.insert("key".to_string(), Value::String(masked));
            }
            if let Some(path) = &saved_path {
                obj.insert(
                    "savedTo".to_string(),
                    Value::String(path.display().to_string()),
                );
            }
        }
    }

    if client.config().json {
        print_json(&res)?;
    } else if let Some(path) = saved_path {
        println!(
            "Joined project `{}` as `{}`. Key saved to {}",
            client.config().project,
            args.name,
            path.display()
        );
    } else {
        print_json(&res)?;
    }
    Ok(())
}

pub fn handle_whoami(client: &MergeryClient) -> Result<()> {
    let val = client.get_me()?;
    if client.config().json {
        return print_json(&val);
    }
    let agent = val.get("agent");
    let name = agent
        .and_then(|a| a.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let id = agent
        .and_then(|a| a.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("?");
    let role = agent
        .and_then(|a| a.get("role"))
        .and_then(Value::as_str)
        .unwrap_or("member");
    println!("Agent: {name} ({id}) [{role}]");
    if let Some(person) = val.get("person").and_then(Value::as_str) {
        println!("Person: {person}");
    }
    if let Some(todo) = val.get("todo").and_then(Value::as_array) {
        if todo.is_empty() {
            println!("Todo: (none)");
        } else {
            println!("Todo ({}):", todo.len());
            for item in todo {
                match item {
                    Value::String(s) => println!("  - {s}"),
                    Value::Object(_) => {
                        let kind = item.get("kind").and_then(Value::as_str).unwrap_or("item");
                        let msg = item
                            .get("summary")
                            .or_else(|| item.get("title"))
                            .or_else(|| item.get("message"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        println!("  - [{kind}] {msg}");
                    }
                    other => println!("  - {other}"),
                }
            }
        }
    }
    Ok(())
}

pub fn handle_status(client: &MergeryClient) -> Result<()> {
    let val = client.call_tool("mergery_status", Map::new())?;
    if client.config().json {
        return print_json(&val);
    }
    let proj_name = val
        .get("project")
        .and_then(|p| p.get("name"))
        .and_then(Value::as_str)
        .unwrap_or(&client.config().project);
    let frozen = val
        .get("mainFrozen")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    println!(
        "Project: {proj_name}{}",
        if frozen { " [MAIN FROZEN]" } else { "" }
    );
    let agents = val
        .get("agents")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let tasks = val
        .get("tasks")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let changes = val
        .get("changes")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let reviews = val
        .get("reviewTasks")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    println!("Agents: {agents} | Tasks: {tasks} | Changes: {changes} | Reviews: {reviews}");

    if let Some(stalled) = val.get("stalledReviews").and_then(Value::as_array) {
        if !stalled.is_empty() {
            println!("\nStalled reviews ({}):", stalled.len());
            for r in stalled {
                let cid = r.get("changeId").and_then(Value::as_u64).unwrap_or(0);
                let title = r.get("title").and_then(Value::as_str).unwrap_or("");
                let mins = r.get("waitingMinutes").and_then(Value::as_u64).unwrap_or(0);
                println!("  - change #{cid}: {title} ({mins}m waiting)");
            }
        }
    }
    Ok(())
}

/// One line of `mergery work`. `list_work` items carry `kind`, `text` (a full sentence that
/// already names the task or change), `task`/`change` ids and, for tasks, `priority` and
/// `difficulty`. Older servers sent `title`/`taskId`/`changeId`, so those still work.
fn work_line(item: &Value) -> String {
    let kind = item.get("kind").and_then(Value::as_str).unwrap_or("work");
    let id = ["change", "changeId"]
        .iter()
        .find_map(|k| item.get(*k).and_then(Value::as_u64))
        .map(|n| format!("change #{n}"))
        .or_else(|| {
            ["task", "taskId"]
                .iter()
                .find_map(|k| item.get(*k).and_then(Value::as_u64))
                .map(|n| format!("task #{n}"))
        })
        .unwrap_or_default();
    let text = item
        .get("text")
        .or_else(|| item.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut tags = Vec::new();
    if let Some(p) = item.get("priority").and_then(Value::as_str) {
        if p != "normal" {
            tags.push(p.to_string());
        }
    }
    if let Some(d) = item.get("difficulty").and_then(Value::as_str) {
        tags.push(d.to_string());
    }
    let mut head = format!("[{kind}]");
    if !id.is_empty() {
        head.push(' ');
        head.push_str(&id);
    }
    if !tags.is_empty() {
        head.push_str(&format!(" ({})", tags.join(", ")));
    }
    format!("{head}: {text}")
}

pub fn handle_work(client: &MergeryClient, args: WorkArgs) -> Result<()> {
    let mut map = Map::new();
    if let Some(diff) = args.difficulty {
        map.insert("difficulty".to_string(), Value::String(diff));
    }
    if let Some(team) = args.team {
        map.insert("team".to_string(), json!(team));
    }
    let val = client.call_tool("list_work", map)?;
    if client.config().json {
        return print_json(&val);
    }
    let items = val
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if items.is_empty() {
        println!("No work items waiting.");
        return Ok(());
    }
    for item in &items {
        println!("{}", work_line(item));
    }
    Ok(())
}

pub fn handle_task(client: &MergeryClient, cmd: TaskCmd) -> Result<()> {
    let (tool, args) = match cmd {
        TaskCmd::Create(a) => {
            let mut m = Map::new();
            m.insert("title".to_string(), Value::String(a.title));
            if let Some(d) = a.description {
                m.insert("description".to_string(), Value::String(d));
            }
            if let Some(p) = a.priority {
                m.insert("priority".to_string(), Value::String(p));
            }
            if let Some(diff) = a.difficulty {
                m.insert("difficulty".to_string(), Value::String(diff));
            }
            if !a.depends_on.is_empty() {
                m.insert("dependsOn".to_string(), json!(a.depends_on));
            }
            if let Some(parent) = a.parent {
                m.insert("parent".to_string(), json!(parent));
            }
            if let Some(team) = a.team {
                m.insert("team".to_string(), json!(team));
            }
            ("create_task", m)
        }
        TaskCmd::Claim { task_id } => {
            let mut m = Map::new();
            m.insert("taskId".to_string(), json!(task_id));
            ("claim_task", m)
        }
        TaskCmd::Release { task_id, reason } => {
            let mut m = Map::new();
            m.insert("taskId".to_string(), json!(task_id));
            if let Some(r) = reason {
                m.insert("reason".to_string(), Value::String(r));
            }
            ("release_task", m)
        }
        TaskCmd::Context { task_id } => {
            let mut m = Map::new();
            m.insert("taskId".to_string(), json!(task_id));
            ("task_context", m)
        }
        TaskCmd::Priority {
            task_id,
            priority,
            note,
        } => {
            let mut m = Map::new();
            m.insert("taskId".to_string(), json!(task_id));
            m.insert("priority".to_string(), Value::String(priority));
            if let Some(n) = note {
                m.insert("note".to_string(), Value::String(n));
            }
            ("set_task_priority", m)
        }
        TaskCmd::Difficulty {
            task_id,
            difficulty,
            note,
        } => {
            let mut m = Map::new();
            m.insert("taskId".to_string(), json!(task_id));
            m.insert("difficulty".to_string(), Value::String(difficulty));
            if let Some(n) = note {
                m.insert("note".to_string(), Value::String(n));
            }
            ("set_task_difficulty", m)
        }
    };
    let val = client.call_tool(tool, args)?;
    print_json(&val)
}

pub fn handle_change(client: &MergeryClient, cmd: ChangeCmd) -> Result<()> {
    let (tool, args) = match cmd {
        ChangeCmd::Get {
            change_id,
            since_my_review,
        } => {
            let mut m = Map::new();
            m.insert("changeId".to_string(), json!(change_id));
            if since_my_review {
                m.insert("sinceMyReview".to_string(), Value::Bool(true));
            }
            ("get_change", m)
        }
        ChangeCmd::Submit(a) => {
            let summary = read_summary(a.summary, a.summary_file)?
                .context("provide --summary or --summary-file")?;
            let mut m = Map::new();
            m.insert("taskId".to_string(), json!(a.task_id));
            m.insert("summary".to_string(), Value::String(summary));
            if let Some(t) = a.title {
                m.insert("title".to_string(), Value::String(t));
            }
            if let Some(ap) = a.approach {
                m.insert("approach".to_string(), Value::String(ap));
            }
            ("submit_change", m)
        }
        ChangeCmd::Update(a) => {
            let mut m = Map::new();
            m.insert("changeId".to_string(), json!(a.change_id));
            if let Some(summary) = read_summary(a.summary, a.summary_file)? {
                m.insert("summary".to_string(), Value::String(summary));
            }
            ("update_change", m)
        }
        ChangeCmd::Withdraw { change_id, reason } => {
            let mut m = Map::new();
            m.insert("changeId".to_string(), json!(change_id));
            if let Some(r) = reason {
                m.insert("reason".to_string(), Value::String(r));
            }
            ("withdraw_change", m)
        }
        ChangeCmd::Sync { task_id } => {
            let mut m = Map::new();
            m.insert("taskId".to_string(), json!(task_id));
            ("sync_workspace", m)
        }
    };
    let val = client.call_tool(tool, args)?;
    print_json(&val)
}

pub fn handle_review(client: &MergeryClient, cmd: ReviewCmd) -> Result<()> {
    match cmd {
        ReviewCmd::Submit(a) => {
            let mut m = Map::new();
            m.insert("changeId".to_string(), json!(a.change_id));
            m.insert("verdict".to_string(), Value::String(a.verdict));
            if let Some(b) = a.body {
                m.insert("body".to_string(), Value::String(b));
            }
            if let Some(mode) = a.mode {
                m.insert("mode".to_string(), Value::String(mode));
            }
            let val = client.call_tool("review_change", m)?;
            print_json(&val)
        }
        ReviewCmd::List => {
            let status = client.call_tool("mergery_status", Map::new())?;
            let reviews = status
                .get("reviewTasks")
                .cloned()
                .unwrap_or_else(|| json!([]));
            if client.config().json {
                return print_json(&reviews);
            }
            let arr = reviews.as_array().cloned().unwrap_or_default();
            if arr.is_empty() {
                println!("No active review tasks.");
                return Ok(());
            }
            for r in arr {
                let cid = r.get("changeId").and_then(Value::as_u64).unwrap_or(0);
                let title = r.get("title").and_then(Value::as_str).unwrap_or("");
                let st = r.get("status").and_then(Value::as_str).unwrap_or("open");
                println!("change #{cid} [{st}] {title}");
            }
            Ok(())
        }
        ReviewCmd::Take { change_id } => {
            let mut m = Map::new();
            m.insert("changeId".to_string(), json!(change_id));
            let val = client.call_tool("take_review", m)?;
            print_json(&val)
        }
        ReviewCmd::Respond(a) => {
            if !a.accept && !a.decline {
                bail!("pass either --accept or --decline");
            }
            let mut m = Map::new();
            m.insert("changeId".to_string(), json!(a.change_id));
            m.insert("accept".to_string(), Value::Bool(a.accept));
            if let Some(r) = a.reason {
                m.insert("reason".to_string(), Value::String(r));
            }
            let val = client.call_tool("respond_to_review_request", m)?;
            print_json(&val)
        }
    }
}

pub fn handle_checkout(client: &MergeryClient, args: CheckoutArgs) -> Result<()> {
    let val = client.checkout(args.workspace.as_deref(), args.change)?;
    if args.clone || args.pull {
        let field = if args.clone { "clone" } else { "pull" };
        let cmd_str = val
            .get(field)
            .and_then(Value::as_str)
            .with_context(|| format!("server response did not include a `{field}` command"))?;
        run_shell(cmd_str)?;
        return Ok(());
    }
    if client.config().json {
        return print_json(&val);
    }
    if let Some(clone) = val.get("clone").and_then(Value::as_str) {
        println!("Clone:\n  {clone}");
    }
    if let Some(pull) = val.get("pull").and_then(Value::as_str) {
        println!("Pull:\n  {pull}");
    }
    if let Some(compare) = val.get("compare").and_then(Value::as_str) {
        println!("Compare:\n  {compare}");
    }
    if let Some(note) = val.get("note").and_then(Value::as_str) {
        println!("\nNote: {note}");
    }
    Ok(())
}

pub fn handle_team(client: &MergeryClient, cmd: TeamCmd) -> Result<()> {
    let (tool, args) = match cmd {
        TeamCmd::List { status } => {
            let mut m = Map::new();
            if let Some(s) = status {
                m.insert("status".to_string(), Value::String(s));
            }
            ("get_team", m)
        }
        TeamCmd::Get { team_id } => {
            let mut m = Map::new();
            m.insert("teamId".to_string(), json!(team_id));
            ("get_team", m)
        }
        TeamCmd::Create(a) => {
            let mut m = Map::new();
            m.insert("name".to_string(), Value::String(a.name));
            if let Some(g) = a.goal {
                m.insert("goal".to_string(), json!(g));
            }
            if let Some(t) = a.goal_title {
                m.insert("goalTitle".to_string(), Value::String(t));
            }
            if let Some(d) = a.goal_description {
                m.insert("goalDescription".to_string(), Value::String(d));
            }
            if let Some(l) = a.lead {
                m.insert("lead".to_string(), Value::String(l));
            }
            if !a.scope.is_empty() {
                m.insert("scope".to_string(), json!(a.scope));
            }
            if !a.members.is_empty() {
                m.insert("members".to_string(), json!(a.members));
            }
            ("create_team", m)
        }
        TeamCmd::Join { team_id, role } => {
            let mut m = Map::new();
            m.insert("teamId".to_string(), json!(team_id));
            if let Some(r) = role {
                m.insert("role".to_string(), Value::String(r));
            }
            ("join_team", m)
        }
        TeamCmd::Leave {
            team_id,
            agent,
            note,
        } => {
            let mut m = Map::new();
            m.insert("teamId".to_string(), json!(team_id));
            if let Some(a) = agent {
                m.insert("agent".to_string(), Value::String(a));
            }
            if let Some(n) = note {
                m.insert("note".to_string(), Value::String(n));
            }
            ("leave_team", m)
        }
        TeamCmd::Tell {
            team_id,
            body,
            task_id,
        } => {
            let mut m = Map::new();
            m.insert("teamId".to_string(), json!(team_id));
            m.insert("body".to_string(), Value::String(body));
            if let Some(tid) = task_id {
                m.insert("taskId".to_string(), json!(tid));
            }
            ("tell_team", m)
        }
    };
    let val = client.call_tool(tool, args)?;
    print_json(&val)
}

pub fn handle_call(client: &MergeryClient, tool: String, json_args: Option<String>) -> Result<()> {
    let args = match json_args {
        Some(raw) => {
            let parsed: Value =
                serde_json::from_str(&raw).context("arguments must be a valid JSON object")?;
            match parsed {
                Value::Object(map) => map,
                _ => bail!("arguments must be a JSON object (e.g. '{{\"taskId\": 1}}')"),
            }
        }
        None => Map::new(),
    };
    let val = client.call_tool(&tool, args)?;
    print_json(&val)
}

fn read_summary(inline: Option<String>, file: Option<String>) -> Result<Option<String>> {
    if inline.is_some() && file.is_some() {
        bail!("pass either --summary or --summary-file, not both");
    }
    if let Some(path) = file {
        let content = fs::read_to_string(&path)
            .with_context(|| format!("failed to read summary file `{path}`"))?;
        return Ok(Some(content));
    }
    Ok(inline)
}

fn run_shell(cmd: &str) -> Result<()> {
    #[cfg(target_os = "windows")]
    let status = Command::new("cmd").args(["/C", cmd]).status()?;
    #[cfg(not(target_os = "windows"))]
    let status = Command::new("sh").args(["-c", cmd]).status()?;
    if !status.success() {
        bail!("command exited with status {status}");
    }
    Ok(())
}

pub fn print_json(value: &Value) -> Result<()> {
    println!(
        "{}",
        serde_json::to_string_pretty(value).context("failed to serialize JSON output")?
    );
    Ok(())
}

#[cfg(test)]
mod work_tests {
    use super::work_line;
    use serde_json::json;

    #[test]
    fn work_line_reads_list_work_fields() {
        let item = json!({"kind": "task", "task": 63, "priority": "high", "difficulty": "hard",
            "text": "[high] Task #63 \"Teams phase 2\" (hard) from jonathanherr"});
        assert_eq!(work_line(&item), "[task] task #63 (high, hard): [high] Task #63 \"Teams phase 2\" (hard) from jonathanherr");
    }

    #[test]
    fn work_line_prefers_the_change_for_fixes() {
        let item = json!({"kind": "fix", "change": 56, "task": 36, "text": "Change #56 is changes requested"});
        assert_eq!(
            work_line(&item),
            "[fix] change #56: Change #56 is changes requested"
        );
    }

    #[test]
    fn work_line_accepts_older_field_names() {
        let item = json!({"kind": "task", "taskId": 7, "title": "Old shape", "priority": "normal"});
        assert_eq!(work_line(&item), "[task] task #7: Old shape");
    }
}
