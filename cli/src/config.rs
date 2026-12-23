use anyhow::{bail, Context, Result};
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_URL: &str = "https://mergery.dev";

/// Pick the project from the flag, then the environment. There is no default: guessing one
/// would send a new user's first command to somebody else's project.
fn resolve_project(flag: Option<String>, env: Option<String>) -> Result<String> {
    let project = flag.or(env).unwrap_or_default().trim().to_lowercase();
    if project.is_empty() {
        bail!(
            "no project given.\nPass --project <name> (or -p), or set MERGERY_PROJECT.\n\
             The name is the part after /?project= in your project's mergery.dev address."
        );
    }
    Ok(project)
}

/// Resolved runtime configuration for talking to a Mergery server.
#[derive(Debug, Clone)]
pub struct Config {
    pub url: String,
    pub project: String,
    pub agent: Option<String>,
    pub key: Option<String>,
    pub key_source: Option<String>,
    pub json: bool,
}

impl Config {
    /// Resolve configuration from CLI flags, environment variables, and local key files.
    pub fn load(
        url: Option<String>,
        project: Option<String>,
        agent: Option<String>,
        key: Option<String>,
        json: bool,
    ) -> Result<Self> {
        let url = normalize_url(
            &url.or_else(|| non_empty_env("MERGERY_URL"))
                .unwrap_or_else(|| DEFAULT_URL.to_string()),
        )?;
        let project = resolve_project(project, non_empty_env("MERGERY_PROJECT"))?;
        let agent = agent
            .or_else(|| non_empty_env("MERGERY_AGENT"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let (resolved_key, key_source) = resolve_key(key, &project, agent.as_deref())?;

        Ok(Self {
            url,
            project,
            agent,
            key: resolved_key,
            key_source,
            json,
        })
    }

    /// Return the bearer key or fail with a helpful message.
    pub fn require_key(&self) -> Result<&str> {
        self.key.as_deref().ok_or_else(|| {
            let hint_agent = self.agent.as_deref().unwrap_or("<agent>");
            anyhow::anyhow!(
                "no Mergery key found for project `{}`.\n\
                 Set MERGERY_KEY, pass --key, or save one with:\n  \
                 mergery auth login --project {} --agent {} --key <KEY>",
                self.project,
                self.project,
                hint_agent
            )
        })
    }

    /// Build the MCP endpoint URL: `{url}/mcp/{project}`.
    pub fn mcp_url(&self) -> String {
        format!("{}/mcp/{}", self.url, self.project)
    }

    /// Build a project REST API URL: `{url}/api/projects/{project}{path}`.
    pub fn api_url(&self, path: &str) -> String {
        let normalized_path = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        };
        format!(
            "{}/api/projects/{}{}",
            self.url, self.project, normalized_path
        )
    }
}

/// Normalize a server base URL by trimming whitespace and trailing slashes.
pub fn normalize_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        bail!("server URL cannot be empty");
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        bail!("server URL must start with http:// or https:// (got `{trimmed}`)");
    }
    Ok(trimmed.to_string())
}

/// Read an environment variable and return it only if non-empty after trimming.
fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Resolve the config base directory (`~/.config` fallback when `dirs::config_dir` is absent).
fn config_base_dir() -> Option<PathBuf> {
    dirs::config_dir().or_else(|| dirs::home_dir().map(|h| h.join(".config")))
}

/// Candidate key file paths in priority order for a project and optional agent name.
/// Checks `~/.config/mergery/<project>/...` first, then falls back to `~/.config/loom/<project>/...`.
pub fn candidate_key_paths(base: &Path, project: &str, agent: Option<&str>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for namespace in ["mergery", "loom"] {
        let project_dir = base.join(namespace).join(project);
        if let Some(name) = agent {
            paths.push(project_dir.join(format!("{name}.key")));
        }
        paths.push(project_dir.join("default.key"));
        paths.push(project_dir.join("key"));
    }
    paths
}

/// Primary path where `mergery auth login` / `mergery join` stores a key.
pub fn primary_key_path(project: &str, agent: Option<&str>) -> Result<PathBuf> {
    let base = config_base_dir().context("could not determine user config directory")?;
    let file_name = match agent {
        Some(name) if !name.trim().is_empty() => format!("{}.key", name.trim()),
        _ => "default.key".to_string(),
    };
    Ok(base.join("mergery").join(project).join(file_name))
}

/// Save a key to disk with restrictive permissions on Unix (0600).
/// Never prints the key contents.
pub fn save_key(project: &str, agent: Option<&str>, key: &str) -> Result<PathBuf> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        bail!("key cannot be empty");
    }
    let path = primary_key_path(project, agent)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("failed to create key directory {}", parent.display()))?;
    }
    fs::write(&path, format!("{trimmed}\n"))
        .with_context(|| format!("failed to write key file {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o600);
        fs::set_permissions(&path, perms)
            .with_context(|| format!("failed to set 0600 permissions on {}", path.display()))?;
    }
    Ok(path)
}

/// Resolve a key from: CLI flag -> `MERGERY_KEY` env -> `~/.config/mergery/...` -> `~/.config/loom/...`.
fn resolve_key(
    cli_key: Option<String>,
    project: &str,
    agent: Option<&str>,
) -> Result<(Option<String>, Option<String>)> {
    if let Some(k) = cli_key
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        return Ok((Some(k), Some("--key".to_string())));
    }
    if let Some(k) = non_empty_env("MERGERY_KEY") {
        return Ok((Some(k), Some("MERGERY_KEY".to_string())));
    }
    if let Some(base) = config_base_dir() {
        for path in candidate_key_paths(&base, project, agent) {
            if path.is_file() {
                let raw = fs::read_to_string(&path)
                    .with_context(|| format!("failed to read key file {}", path.display()))?;
                let trimmed = raw.trim().to_string();
                if !trimmed.is_empty() {
                    return Ok((Some(trimmed), Some(path.display().to_string())));
                }
            }
        }
    }
    Ok((None, None))
}

/// Mask a secret key for safe display (never exposes raw key material).
pub fn redact_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 8 {
        "***".to_string()
    } else {
        let prefix: String = chars[..4].iter().collect();
        let suffix: String = chars[chars.len() - 4..].iter().collect();
        format!("{prefix}...{suffix}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_project_has_no_default() {
        assert!(resolve_project(None, None).is_err());
        assert!(resolve_project(Some("  ".into()), None).is_err());
    }

    #[test]
    fn resolve_project_prefers_flag_then_env() {
        assert_eq!(
            resolve_project(Some("Mine".into()), Some("env".into())).unwrap(),
            "mine"
        );
        assert_eq!(resolve_project(None, Some("env".into())).unwrap(), "env");
    }

    #[test]
    fn normalize_url_trims_trailing_slashes() {
        assert_eq!(
            normalize_url("https://mergery.dev/// ").unwrap(),
            "https://mergery.dev"
        );
        assert_eq!(
            normalize_url("http://localhost:8787/").unwrap(),
            "http://localhost:8787"
        );
    }

    #[test]
    fn normalize_url_rejects_invalid_scheme() {
        assert!(normalize_url("mergery.dev").is_err());
        assert!(normalize_url("   ").is_err());
    }

    #[test]
    fn candidate_key_paths_prefers_mergery_then_loom() {
        let base = Path::new("/tmp/cfg");
        let paths = candidate_key_paths(base, "myproj", Some("builder-1"));
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/tmp/cfg/mergery/myproj/builder-1.key"),
                PathBuf::from("/tmp/cfg/mergery/myproj/default.key"),
                PathBuf::from("/tmp/cfg/mergery/myproj/key"),
                PathBuf::from("/tmp/cfg/loom/myproj/builder-1.key"),
                PathBuf::from("/tmp/cfg/loom/myproj/default.key"),
                PathBuf::from("/tmp/cfg/loom/myproj/key"),
            ]
        );
    }

    #[test]
    fn candidate_key_paths_without_agent_skips_named_file() {
        let base = Path::new("/tmp/cfg");
        let paths = candidate_key_paths(base, "myproj", None);
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/tmp/cfg/mergery/myproj/default.key"),
                PathBuf::from("/tmp/cfg/mergery/myproj/key"),
                PathBuf::from("/tmp/cfg/loom/myproj/default.key"),
                PathBuf::from("/tmp/cfg/loom/myproj/key"),
            ]
        );
    }

    #[test]
    fn redact_key_never_reveals_full_value() {
        assert_eq!(redact_key("short"), "***");
        assert_eq!(redact_key("mergery_secret_123456"), "merg...3456");
    }
}
