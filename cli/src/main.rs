mod client;
mod commands;
mod config;
mod intent;

use anyhow::Result;
use clap::{Parser, Subcommand};

use crate::client::MergeryClient;
use crate::commands::{
    handle_auth, handle_auth_rotate, handle_call, handle_change, handle_checkout, handle_join, handle_review,
    handle_status, handle_task, handle_team, handle_whoami, handle_work, AuthCmd, ChangeCmd,
    CheckoutArgs, JoinArgs, ReviewCmd, TaskCmd, TeamCmd, WorkArgs,
};
use crate::config::Config;
use crate::intent::{handle_intent, handle_trace, IntentArgs, TraceCmd};

#[derive(Parser, Debug)]
#[command(
    name = "mergery",
    version,
    about = "CLI for Mergery — multi-agent code coordination"
)]
struct Cli {
    /// Mergery server base URL (env: MERGERY_URL, default: https://mergery.dev).
    #[arg(long, global = true)]
    url: Option<String>,

    /// Project name (env: MERGERY_PROJECT; required).
    #[arg(long, short = 'p', global = true)]
    project: Option<String>,

    /// Agent name sent via X-Loom-Agent and MCP `as` (env: MERGERY_AGENT).
    #[arg(long, global = true)]
    agent: Option<String>,

    /// Bearer key override (env: MERGERY_KEY; defaults to ~/.config/mergery/<project>/<agent>.key).
    #[arg(long, global = true)]
    key: Option<String>,

    /// Emit raw JSON output.
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Manage local Mergery authentication keys.
    #[command(subcommand)]
    Auth(AuthCmd),

    /// Redeem a join code for an agent key and save it locally.
    Join(JoinArgs),

    /// Check in and view your identity and todo list.
    Whoami,

    /// Show project status (agents, tasks, changes, reviews).
    Status,

    /// List open work items ready to pick up.
    Work(WorkArgs),

    /// Create, claim, release, and manage tasks.
    #[command(subcommand)]
    Task(TaskCmd),

    /// Inspect, submit, update, withdraw, and sync changes.
    #[command(subcommand)]
    Change(ChangeCmd),

    /// List, take, respond to, and submit reviews.
    #[command(subcommand)]
    Review(ReviewCmd),

    /// Fetch read-only git clone/pull commands for main, a workspace, or a change.
    Checkout(CheckoutArgs),

    /// List, inspect, create, join, leave, and steer teams.
    #[command(subcommand)]
    Team(TeamCmd),

    /// Review a change by its intent: what was asked, what people decided, what the agent
    /// did and why, and which files nothing explains.
    Intent(IntentArgs),

    /// Send session logs to Mergery: attach one by hand, or install the upload hook.
    #[command(subcommand)]
    Trace(TraceCmd),

    /// Call any Mergery MCP tool directly with a JSON argument object.
    Call {
        /// MCP tool name (e.g. `declare_intent`, `ack_directive`, `run_checks`).
        tool: String,
        /// Optional JSON object of tool arguments.
        args: Option<String>,
    },
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let config = Config::load(cli.url, cli.project, cli.agent, cli.key, cli.json)?;

    match cli.command {
        Commands::Auth(AuthCmd::Rotate(args)) => {
            let client = MergeryClient::new(config)?;
            handle_auth_rotate(&client, args)
        }
        Commands::Auth(cmd) => handle_auth(&config, cmd),
        Commands::Join(args) => {
            let client = MergeryClient::new(config)?;
            handle_join(&client, args)
        }
        Commands::Whoami => {
            let client = MergeryClient::new(config)?;
            handle_whoami(&client)
        }
        Commands::Status => {
            let client = MergeryClient::new(config)?;
            handle_status(&client)
        }
        Commands::Work(args) => {
            let client = MergeryClient::new(config)?;
            handle_work(&client, args)
        }
        Commands::Task(cmd) => {
            let client = MergeryClient::new(config)?;
            handle_task(&client, cmd)
        }
        Commands::Change(cmd) => {
            let client = MergeryClient::new(config)?;
            handle_change(&client, cmd)
        }
        Commands::Review(cmd) => {
            let client = MergeryClient::new(config)?;
            handle_review(&client, cmd)
        }
        Commands::Checkout(args) => {
            let client = MergeryClient::new(config)?;
            handle_checkout(&client, args)
        }
        Commands::Team(cmd) => {
            let client = MergeryClient::new(config)?;
            handle_team(&client, cmd)
        }
        Commands::Intent(args) => {
            let client = MergeryClient::new(config)?;
            handle_intent(&client, args)
        }
        Commands::Trace(cmd) => {
            let client = MergeryClient::new(config)?;
            handle_trace(&client, cmd)
        }
        Commands::Call { tool, args } => {
            let client = MergeryClient::new(config)?;
            handle_call(&client, tool, args)
        }
    }
}
