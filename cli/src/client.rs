use anyhow::{bail, Context, Result};
use reqwest::blocking::{Client, RequestBuilder, Response};
use reqwest::header::{HeaderMap, AUTHORIZATION, CONTENT_TYPE};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::time::Duration;

use crate::config::Config;

pub const AGENT_HEADER: &str = "X-Loom-Agent";
pub const DIRECTIVES_HEADER: &str = "x-loom-directives";

/// A pending directive returned by Mergery in the `x-loom-directives` response header.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Directive {
    pub seq: i64,
    pub from: String,
    pub body: String,
}

/// Synchronous HTTP client for Mergery's MCP JSON-RPC and REST endpoints.
pub struct MergeryClient {
    config: Config,
    http: Client,
}

impl MergeryClient {
    pub fn new(config: Config) -> Result<Self> {
        let http = Client::builder()
            .timeout(Duration::from_secs(60))
            .user_agent(concat!("mergery-cli/", env!("CARGO_PKG_VERSION")))
            .build()
            .context("failed to initialize HTTP client")?;
        Ok(Self { config, http })
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    /// Call an MCP tool via `POST {url}/mcp/{project}` and return its JSON payload.
    pub fn call_tool(&self, tool: &str, mut args: Map<String, Value>) -> Result<Value> {
        if let Some(agent) = &self.config.agent {
            args.entry("as".to_string())
                .or_insert_with(|| Value::String(agent.clone()));
        }
        let body = build_rpc_request(1, tool, Value::Object(args));
        let req = self
            .http
            .post(self.config.mcp_url())
            .header(CONTENT_TYPE, "application/json")
            .header("Accept", "application/json, text/event-stream");
        let req = self.with_auth(req)?;
        let res = req
            .json(&body)
            .send()
            .with_context(|| format!("failed to call MCP tool `{tool}`"))?;

        print_directives_warning(res.headers());
        let status = res.status();
        let text = res.text().context("failed to read MCP response body")?;
        if !status.is_success() {
            bail!("HTTP {status} calling `{tool}`: {text}");
        }

        let envelope: Value =
            serde_json::from_str(&text).context("invalid JSON-RPC response from server")?;
        if let Some(err) = envelope.get("error") {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unknown JSON-RPC error");
            bail!("MCP error in `{tool}`: {msg}");
        }

        let result = envelope.get("result").cloned().unwrap_or(Value::Null);
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let payload = if let Some(structured) = result.get("structuredContent") {
            structured.clone()
        } else if let Some(first_text) = result
            .get("content")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|item| item.get("text"))
            .and_then(Value::as_str)
        {
            serde_json::from_str(first_text)
                .unwrap_or_else(|_| Value::String(first_text.to_string()))
        } else {
            result
        };

        if is_error {
            let msg = payload
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .or_else(|| payload.as_str())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| payload.to_string());
            bail!("tool `{tool}` failed: {msg}");
        }
        Ok(payload)
    }

    /// `GET /api/projects/{project}/me`
    pub fn get_me(&self) -> Result<Value> {
        let req = self.http.get(self.config.api_url("/me"));
        let req = self.with_auth(req)?;
        let res = req.send().context("failed to call GET /me")?;
        read_json_response(res, "GET /me")
    }

    /// `POST /api/projects/{project}/join` (unauthenticated — trades a join code for an agent key).
    pub fn join(&self, code: &str, name: &str) -> Result<Value> {
        let body = json!({
            "code": code.trim(),
            "name": name.trim(),
        });
        let res = self
            .http
            .post(self.config.api_url("/join"))
            .header(CONTENT_TYPE, "application/json")
            .json(&body)
            .send()
            .context("failed to call POST /join")?;
        read_json_response(res, "POST /join")
    }

    /// `POST /api/projects/{project}/checkout`
    pub fn checkout(&self, workspace: Option<&str>, change: Option<u64>) -> Result<Value> {
        let mut body = Map::new();
        if let Some(ws) = workspace {
            body.insert("workspace".to_string(), Value::String(ws.to_string()));
        }
        if let Some(ch) = change {
            body.insert("change".to_string(), json!(ch));
        }
        let req = self
            .http
            .post(self.config.api_url("/checkout"))
            .header(CONTENT_TYPE, "application/json")
            .json(&Value::Object(body));
        let req = self.with_auth(req)?;
        let res = req.send().context("failed to call POST /checkout")?;
        read_json_response(res, "POST /checkout")
    }

    /// `GET /api/projects/{project}{path}`, with the agent's key when there is one.
    pub fn get(&self, path: &str) -> Result<Value> {
        let label = format!("GET {path}");
        // Public projects answer reads without a key, so a key is sent only when there is one.
        let mut req = self.http.get(self.config.api_url(path));
        if self.config.key.is_some() {
            req = self.with_auth(req)?;
        }
        let res = req
            .send()
            .with_context(|| format!("failed to call {label}"))?;
        read_json_response(res, &label)
    }

    /// `POST /api/projects/{project}{path}` with a raw body (a session log), query parameters
    /// carrying the rest.
    pub fn post_raw(&self, path: &str, query: &[(String, String)], body: Vec<u8>) -> Result<Value> {
        let label = format!("POST {path}");
        let req = self
            .http
            .post(self.config.api_url(path))
            .query(query)
            .header(CONTENT_TYPE, "application/octet-stream")
            .body(body);
        let req = self.with_auth(req)?;
        let res = req
            .send()
            .with_context(|| format!("failed to call {label}"))?;
        read_json_response(res, &label)
    }

    fn with_auth(&self, req: RequestBuilder) -> Result<RequestBuilder> {
        let key = self.config.require_key()?;
        let mut req = req.header(AUTHORIZATION, format!("Bearer {key}"));
        if let Some(agent) = &self.config.agent {
            req = req.header(AGENT_HEADER, agent);
        }
        Ok(req)
    }
}

/// Build a JSON-RPC 2.0 `tools/call` envelope.
pub fn build_rpc_request(id: u64, tool: &str, arguments: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {
            "name": tool,
            "arguments": arguments,
        }
    })
}

fn read_json_response(res: Response, label: &str) -> Result<Value> {
    print_directives_warning(res.headers());
    let status = res.status();
    let text = res
        .text()
        .with_context(|| format!("failed to read response body from {label}"))?;
    if !status.is_success() {
        let msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .unwrap_or(text);
        bail!("{label} failed (HTTP {status}): {msg}");
    }
    serde_json::from_str(&text).with_context(|| format!("invalid JSON response from {label}"))
}

/// Print pending directives from the `x-loom-directives` header to stderr so JSON stdout stays clean.
pub fn print_directives_warning(headers: &HeaderMap) {
    if let Some(raw) = headers.get(DIRECTIVES_HEADER).and_then(|v| v.to_str().ok()) {
        let directives = parse_directives_header(raw);
        if !directives.is_empty() {
            eprintln!("{}", format_directives(&directives));
        }
    }
}

/// Parse the `x-loom-directives` header (percent-encoded JSON array, with raw JSON fallback).
pub fn parse_directives_header(raw: &str) -> Vec<Directive> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Ok(list) = serde_json::from_str::<Vec<Directive>>(trimmed) {
        return list;
    }
    let decoded = percent_decode(trimmed);
    serde_json::from_str::<Vec<Directive>>(&decoded).unwrap_or_default()
}

/// Format directives into a prominent human-readable warning banner.
pub fn format_directives(directives: &[Directive]) -> String {
    let mut lines = vec![format!(
        "WARNING: {} unacknowledged directive(s) from Mergery:",
        directives.len()
    )];
    for d in directives {
        lines.push(format!("  [#{} from {}] {}", d.seq, d.from, d.body));
    }
    lines.push("Run `mergery call ack_directive` once you have read them.".to_string());
    lines.join("\n")
}

/// Minimal UTF-8 percent-decoder for header values like `encodeURIComponent(JSON.stringify(...))`.
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_rpc_request_matches_mcp_shape() {
        let req = build_rpc_request(42, "claim_task", json!({ "taskId": 68, "as": "cli-test" }));
        assert_eq!(req["jsonrpc"], "2.0");
        assert_eq!(req["id"], 42);
        assert_eq!(req["method"], "tools/call");
        assert_eq!(req["params"]["name"], "claim_task");
        assert_eq!(req["params"]["arguments"]["taskId"], 68);
        assert_eq!(req["params"]["arguments"]["as"], "cli-test");
    }

    #[test]
    fn parse_directives_header_decodes_percent_encoded_json() {
        let encoded = "%5B%7B%22seq%22%3A7%2C%22from%22%3A%22jonathan%22%2C%22body%22%3A%22Pause%20deploys%22%7D%5D";
        let list = parse_directives_header(encoded);
        assert_eq!(
            list,
            vec![Directive {
                seq: 7,
                from: "jonathan".to_string(),
                body: "Pause deploys".to_string(),
            }]
        );
    }

    #[test]
    fn parse_directives_header_accepts_raw_json() {
        let raw = r#"[{"seq":3,"from":"lead","body":"Focus on tests"}]"#;
        let list = parse_directives_header(raw);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].seq, 3);
        assert_eq!(list[0].from, "lead");
    }

    #[test]
    fn format_directives_includes_seq_sender_and_body() {
        let text = format_directives(&[Directive {
            seq: 9,
            from: "alice".to_string(),
            body: "Ship fix first".to_string(),
        }]);
        assert!(text.contains("[#9 from alice] Ship fix first"));
        assert!(text.contains("ack_directive"));
    }
}
