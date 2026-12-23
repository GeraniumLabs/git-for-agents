//! `mergery intent` (review a change by what was asked and decided) and `mergery trace`
//! (get session logs to Mergery so that view has evidence behind it).

use anyhow::{bail, Context, Result};
use clap::{Args, Subcommand};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

use crate::client::MergeryClient;

#[derive(Args, Debug)]
pub struct IntentArgs {
    /// Change id.
    pub change: u64,
    /// Also show the bookkeeping steps (claimed, wrote, submitted) that are folded away by default.
    #[arg(long)]
    pub all: bool,
}

#[derive(Subcommand, Debug)]
pub enum TraceCmd {
    /// Upload a session log by hand, for any agent. Secrets are removed before it is stored.
    Attach(TraceAttachArgs),
    /// Set up automatic uploads for Claude Code, Codex or OpenCode in this repository.
    Install(TraceInstallArgs),
    /// Stop automatic uploads in this repository.
    Uninstall(TraceUninstallArgs),
}

#[derive(Args, Debug)]
pub struct TraceAttachArgs {
    /// Path to the session log (JSONL from Claude Code, Codex or OpenCode, or plain text).
    #[arg(long)]
    pub file: PathBuf,
    /// The change this session produced.
    #[arg(long)]
    pub change: Option<u64>,
    /// The task this session worked on.
    #[arg(long)]
    pub task: Option<u64>,
    /// Session id, so uploading the same session again adds a version instead of a new trace.
    #[arg(long)]
    pub session: Option<String>,
    /// Log format when Mergery can't tell: claude-code, codex, opencode, steps, text.
    #[arg(long)]
    pub source: Option<String>,
    /// Add this log to the session's last upload instead of replacing it.
    #[arg(long)]
    pub append: bool,
}

#[derive(Args, Debug)]
pub struct TraceInstallArgs {
    /// Which agent's sessions to upload.
    #[arg(long = "for", value_parser = ["claude-code", "codex", "opencode"])]
    pub agent: String,
    /// A trace key from Connect an agent › Session traces (it can only upload traces).
    /// Without it, the agent key in use is saved for the hook instead.
    #[arg(long)]
    pub trace_key: Option<String>,
    /// Claude Code only: send every session on this machine, not just this repository's.
    #[arg(long)]
    pub global: bool,
}

#[derive(Args, Debug)]
pub struct TraceUninstallArgs {
    /// Only this agent's hook (default: all of them).
    #[arg(long = "for", value_parser = ["claude-code", "codex", "opencode"])]
    pub agent: Option<String>,
    /// Claude Code only: remove the machine-wide hook.
    #[arg(long)]
    pub global: bool,
}

pub fn handle_intent(client: &MergeryClient, args: IntentArgs) -> Result<()> {
    let val = client.get(&format!("/changes/{}/intent", args.change))?;
    if client.config().json {
        println!("{}", serde_json::to_string_pretty(&val)?);
        return Ok(());
    }
    print!("{}", render_intent(&val, args.all));
    Ok(())
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn arr<'a>(v: &'a Value, k: &str) -> Vec<&'a Value> {
    v.get(k)
        .and_then(Value::as_array)
        .map(|a| a.iter().collect())
        .unwrap_or_default()
}

fn one_line(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() > max {
        format!("{}…", flat.chars().take(max - 1).collect::<String>())
    } else {
        flat
    }
}

/// Where an act came from: a step in a session trace, or the agent's own words to Mergery.
fn source_of(act: &Value) -> String {
    if act.get("stated").and_then(Value::as_bool).unwrap_or(false) {
        return "stated".to_string();
    }
    // Newer servers also give `step: {trace, seq}`, the pair review comments point at.
    let step = act.get("step");
    let pick = |k: &str| {
        act.get(k)
            .and_then(Value::as_u64)
            .or_else(|| step.and_then(|st| st.get(k)).and_then(Value::as_u64))
    };
    match (pick("trace"), pick("seq")) {
        (Some(t), Some(seq)) => format!("trace {t} step {seq}"),
        (Some(t), None) => format!("trace {t}"),
        _ => String::new(),
    }
}

/// The Intent view as text: what was asked, what people decided, what the agent did and why,
/// what it refused or failed to do, and the files nothing explains.
pub fn render_intent(v: &Value, all: bool) -> String {
    let mut out = String::new();
    let id = v.get("change").and_then(Value::as_u64).unwrap_or(0);
    out.push_str(&format!("Change #{id}: {}\n", s(v, "title")));
    let evidence = arr(v, "evidence");
    // Published traces can reach a reader without the evidence list, so the steps' own trace ids count too.
    let mut cited: Vec<u64> = arr(v, "agent")
        .iter()
        .chain(arr(v, "person").iter())
        .filter_map(|a| a.get("trace").and_then(Value::as_u64))
        .collect();
    cited.sort_unstable();
    cited.dedup();
    if !evidence.is_empty() {
        let names: Vec<String> = evidence
            .iter()
            .map(|e| {
                let t = e.get("trace").and_then(Value::as_u64).unwrap_or(0);
                format!("trace {t} ({})", s(e, "agentName"))
            })
            .collect();
        out.push_str(&format!("Evidence: {}\n", names.join(", ")));
    } else if !cited.is_empty() {
        let names: Vec<String> = cited.iter().map(|t| format!("trace {t}")).collect();
        out.push_str(&format!("Evidence: {}\n", names.join(", ")));
    } else {
        out.push_str("Evidence: no session trace; what follows is what the agent told Mergery.\n");
    }
    if let Some(hidden) = v.get("tracesHidden").and_then(Value::as_u64) {
        if hidden > 0 {
            let note = s(v, "note");
            out.push_str(&format!(
                "{hidden} trace(s) hidden from you.{}\n",
                if note.is_empty() {
                    String::new()
                } else {
                    format!(" {note}")
                }
            ));
        }
    }

    out.push_str("\nAsked\n");
    if let Some(task) = v.get("task") {
        let tid = task.get("id").and_then(Value::as_u64).unwrap_or(0);
        let by = s(task, "byName");
        out.push_str(&format!(
            "  Task #{tid}: {}{}\n",
            s(task, "title"),
            if by.is_empty() {
                String::new()
            } else {
                format!(" (from {by})")
            }
        ));
        let desc = s(task, "description");
        if !desc.is_empty() {
            out.push_str(&format!("    {}\n", one_line(desc, 300)));
        }
    }
    let person = arr(v, "person");
    let asks: Vec<_> = person.iter().filter(|p| s(p, "kind") == "ask").collect();
    for a in &asks {
        out.push_str(&format!(
            "  - {}  [{}]\n",
            one_line(s(a, "text"), 200),
            source_of(a)
        ));
    }

    let decided: Vec<_> = person.iter().filter(|p| s(p, "kind") != "ask").collect();
    if !decided.is_empty() {
        out.push_str("\nPeople decided\n");
        for d in decided {
            let by = s(d, "byName");
            let q = s(d, "question");
            let lead = if s(d, "kind") == "review" {
                "review"
            } else {
                "decision"
            };
            out.push_str(&format!(
                "  - {lead}{}: {}{}\n",
                if by.is_empty() {
                    String::new()
                } else {
                    format!(" by {by}")
                },
                one_line(s(d, "text"), 200),
                if q.is_empty() {
                    String::new()
                } else {
                    format!(" (asked: {})", one_line(q, 120))
                }
            ));
        }
    }

    let acts = arr(v, "agent");
    let shown: Vec<_> = acts
        .iter()
        .filter(|a| {
            all || !a
                .get("bookkeeping")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
        .collect();
    let did: Vec<_> = shown
        .iter()
        .filter(|a| !matches!(s(a, "kind"), "refused" | "failed"))
        .collect();
    let didnt: Vec<_> = shown
        .iter()
        .filter(|a| matches!(s(a, "kind"), "refused" | "failed"))
        .collect();
    out.push_str("\nAgent did, and why\n");
    if did.is_empty() {
        out.push_str("  (nothing recorded)\n");
    }
    for a in did {
        out.push_str(&format!("  - {}", one_line(s(a, "what"), 160)));
        let files = arr(a, "files");
        if !files.is_empty() && s(a, "kind") == "edit" {
            let names: Vec<&str> = files.iter().filter_map(|f| f.as_str()).take(4).collect();
            let more = files.len().saturating_sub(4);
            out.push_str(&format!(
                " [{}{}]",
                names.join(", "),
                if more > 0 {
                    format!(" +{more}")
                } else {
                    String::new()
                }
            ));
        }
        let src = source_of(a);
        if !src.is_empty() {
            out.push_str(&format!("  ({src})"));
        }
        out.push('\n');
        let why = s(a, "why");
        if !why.is_empty() {
            out.push_str(&format!("      why: {}\n", one_line(why, 240)));
        }
    }
    if !didnt.is_empty() {
        out.push_str("\nDidn't do\n");
        for a in didnt {
            out.push_str(&format!(
                "  - {}: {}",
                s(a, "kind"),
                one_line(s(a, "what"), 160)
            ));
            let src = source_of(a);
            if !src.is_empty() {
                out.push_str(&format!("  ({src})"));
            }
            out.push('\n');
        }
    }
    let hidden = acts.len() - shown.len();
    if hidden > 0 {
        out.push_str(&format!(
            "  ({hidden} bookkeeping step(s) folded; --all shows them)\n"
        ));
    }

    let unexplained = arr(v, "unexplained");
    out.push_str("\nNo reason given for\n");
    if unexplained.is_empty() {
        out.push_str("  (none: every file has a reason)\n");
    } else {
        for f in unexplained {
            out.push_str(&format!("  - {}\n", f.as_str().unwrap_or("")));
        }
        out.push_str(&format!(
            "  Read these diffs: mergery checkout --change {id} --clone\n"
        ));
    }
    out
}

pub fn handle_trace(client: &MergeryClient, cmd: TraceCmd) -> Result<()> {
    match cmd {
        TraceCmd::Attach(a) => {
            let body = fs::read(&a.file)
                .with_context(|| format!("failed to read {}", a.file.display()))?;
            if body.is_empty() {
                bail!("{} is empty", a.file.display());
            }
            let val = client.post_raw("/traces", &attach_query(&a), body)?;
            if client.config().json {
                println!("{}", serde_json::to_string_pretty(&val)?);
                return Ok(());
            }
            let id = val
                .get("id")
                .or_else(|| val.get("trace").and_then(|t| t.get("id")))
                .and_then(Value::as_u64);
            let steps = val.get("steps").and_then(Value::as_u64);
            match (id, steps) {
                (Some(id), Some(n)) => println!("Uploaded trace {id} ({n} steps)."),
                (Some(id), None) => println!("Uploaded trace {id}."),
                _ => println!("Uploaded."),
            }
            for k in ["warning", "note"] {
                let msg = s(&val, k);
                if !msg.is_empty() {
                    println!("{msg}");
                }
            }
            Ok(())
        }
        TraceCmd::Install(a) => {
            let key = match a.trace_key {
                Some(k) => k,
                None => client.config().require_key()?.to_string(),
            };
            let script = fetch_hook(client)?;
            let cfg = client.config();
            let mut cmd = Command::new("node");
            cmd.arg(&script)
                .arg("--install")
                .arg(&cfg.url)
                .arg(&cfg.project)
                .arg(&key)
                .arg("--for")
                .arg(&a.agent);
            if a.global {
                cmd.arg("--global");
            }
            run_node(cmd)
        }
        TraceCmd::Uninstall(a) => {
            let script = hook_path()?;
            if !script.exists() {
                bail!("no trace hook installed at {}", script.display());
            }
            let mut cmd = Command::new("node");
            cmd.arg(&script)
                .arg("--uninstall")
                .arg(&client.config().project);
            if let Some(agent) = a.agent {
                cmd.arg("--for").arg(agent);
            }
            if a.global {
                cmd.arg("--global");
            }
            run_node(cmd)
        }
    }
}

fn attach_query(a: &TraceAttachArgs) -> Vec<(String, String)> {
    let mut q = Vec::new();
    if let Some(c) = a.change {
        q.push(("change".to_string(), c.to_string()));
    }
    if let Some(t) = a.task {
        q.push(("task".to_string(), t.to_string()));
    }
    if let Some(sess) = &a.session {
        q.push(("session".to_string(), sess.clone()));
    }
    if let Some(src) = &a.source {
        q.push(("source".to_string(), src.clone()));
    }
    if a.append {
        q.push(("append".to_string(), "1".to_string()));
    }
    q
}

/// The hook lives where Mergery's install line puts it, so either way of installing finds it.
fn hook_path() -> Result<PathBuf> {
    let home = dirs::home_dir().context("could not find your home directory")?;
    Ok(home.join(".loom").join("trace-hook.mjs"))
}

fn fetch_hook(client: &MergeryClient) -> Result<PathBuf> {
    let path = hook_path()?;
    let url = format!("{}/trace-hook.mjs", client.config().url);
    let res = reqwest::blocking::get(&url).with_context(|| format!("failed to download {url}"))?;
    if !res.status().is_success() {
        bail!("GET {url} failed (HTTP {})", res.status());
    }
    let text = res.text()?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(&path, text)?;
    Ok(path)
}

fn run_node(mut cmd: Command) -> Result<()> {
    let status = cmd.status().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            anyhow::anyhow!("the trace hook needs Node.js 18 or later on your PATH")
        } else {
            anyhow::anyhow!("failed to run node: {e}")
        }
    })?;
    if !status.success() {
        bail!("the trace hook exited with {status}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Value {
        json!({
            "change": 12, "title": "Retry 429s with jitter", "traced": true,
            "task": {"id": 7, "title": "Handle rate limits", "description": "Back off on 429.", "byName": "jonathanherr"},
            "person": [
                {"kind": "ask", "text": "make it retry with jitter", "trace": 3, "seq": 1},
                {"kind": "decision", "text": "cap at 5 tries", "question": "How many retries?", "byName": "jonathanherr"}
            ],
            "agent": [
                {"kind": "loom", "what": "Claimed task #7", "files": [], "bookkeeping": true, "trace": 3, "seq": 2},
                {"kind": "edit", "what": "Edited src/http.ts", "why": "429s need a backoff", "files": ["src/http.ts"], "trace": 3, "seq": 5},
                {"kind": "refused", "what": "Left the global timeout alone", "files": [], "trace": 3, "seq": 9},
                {"kind": "edit", "what": "README: documented retries", "files": ["README.md"], "stated": true}
            ],
            "evidence": [{"trace": 3, "agentName": "claude-1"}],
            "unexplained": ["package.json"]
        })
    }

    #[test]
    fn render_intent_shows_asks_decisions_acts_and_gaps() {
        let out = render_intent(&sample(), false);
        assert!(out.contains("Change #12: Retry 429s with jitter"));
        assert!(out.contains("Evidence: trace 3 (claude-1)"));
        assert!(out.contains("Task #7: Handle rate limits (from jonathanherr)"));
        assert!(out.contains("make it retry with jitter  [trace 3 step 1]"));
        assert!(out.contains("decision by jonathanherr: cap at 5 tries (asked: How many retries?)"));
        assert!(out.contains("Edited src/http.ts [src/http.ts]  (trace 3 step 5)"));
        assert!(out.contains("why: 429s need a backoff"));
        assert!(out.contains("refused: Left the global timeout alone"));
        assert!(out.contains("(stated)"));
        assert!(out.contains("- package.json"));
        assert!(!out.contains("Claimed task #7"));
        assert!(out.contains("1 bookkeeping step(s) folded"));
    }

    #[test]
    fn source_of_reads_the_step_pair() {
        assert_eq!(
            source_of(&json!({"step": {"trace": 4, "seq": 11}})),
            "trace 4 step 11"
        );
    }

    #[test]
    fn render_intent_all_shows_bookkeeping() {
        assert!(render_intent(&sample(), true).contains("Claimed task #7"));
    }

    #[test]
    fn render_intent_without_trace_says_so() {
        let v = json!({"change": 3, "title": "t", "traced": false, "tracesHidden": 2,
            "note": "An owner can let agents read traces.", "agent": [], "unexplained": []});
        let out = render_intent(&v, false);
        assert!(out.contains("no session trace"));
        assert!(out.contains("2 trace(s) hidden from you. An owner can let agents read traces."));
        assert!(out.contains("every file has a reason"));
    }

    #[test]
    fn attach_query_carries_only_what_was_given() {
        let a = TraceAttachArgs {
            file: PathBuf::from("x"),
            change: Some(4),
            task: None,
            session: Some("s1".into()),
            source: None,
            append: true,
        };
        assert_eq!(
            attach_query(&a),
            vec![
                ("change".to_string(), "4".to_string()),
                ("session".to_string(), "s1".to_string()),
                ("append".to_string(), "1".to_string())
            ]
        );
    }
}
