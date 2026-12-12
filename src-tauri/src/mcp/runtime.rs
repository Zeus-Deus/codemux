// MCP server child process runtime.
//
// Step 9 Stage 2 — spawns a stdio MCP child via the existing
// `JsonRpcChild` helper, walks the MCP 2024-11-05 handshake, queries
// `tools/list`, and returns a handle the registry stores. Headless: no
// agent integration here. Stage 3 wires Claude SDK to actually USE the
// tools registered through this path.
//
// Wire sequence (per MCP spec):
//   client → initialize         { protocolVersion, capabilities, clientInfo }
//   server → response           { protocolVersion, capabilities, serverInfo }
//   client → notifications/initialized
//   client → tools/list
//   server → response           { tools: [{ name, description?, inputSchema }] }
//
// Errors from any step short-circuit to `McpServerStatus::Errored` with
// the underlying message and (when available) the child's stderr tail.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::json_rpc_child::{JsonRpcChild, RpcChildError, SpawnConfig};

use super::http_client::{HttpMcpClient, HttpRequestAdmission};
use super::{McpConfigSource, McpServerConfig, McpTransport};

/// The revision this client offers in `initialize`. A server answers with it
/// or with another revision it supports; Codemux's own `codemux mcp` accepts
/// it among `mcp::protocol::SUPPORTED_PROTOCOL_VERSIONS`.
pub const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

/// Handshake budget. Generous because npx-launched servers may pull
/// dependencies on first run (network-bound).
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(60);

/// Default per-request timeout once the handshake completes. Stage 3
/// callers (`tools/call`) override this per call.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// A fresh browser daemon may need 30 s for its viewport plus 60 s to open
/// the page. Leave room for startup and the 105 s control exchange.
pub(crate) const BROWSER_RELAY_TIMEOUT: Duration = Duration::from_secs(120);

pub(crate) fn tool_call_timeout(is_codemux_self: bool, tool: &str) -> Duration {
    select_tool_call_timeout(is_codemux_self, tool, DEFAULT_REQUEST_TIMEOUT, BROWSER_RELAY_TIMEOUT)
}

fn select_tool_call_timeout(is_codemux_self: bool, tool: &str, ordinary: Duration, browser: Duration) -> Duration {
    if is_codemux_self && tool.starts_with("browser_") { browser } else { ordinary }
}

/// Both transports use the same per-tool budget. The override belongs to
/// built-in tools, never to third-party servers with similar tool names.
pub(super) async fn relay_tool_call(
    child: Option<&JsonRpcChild>, remote: Option<&HttpMcpClient>, params: Value, budget: Duration,
) -> Result<Value, String> {
    if let Some(child) = child {
        child.request_with_timeout("tools/call", params, budget).await
            .map_err(|e| format!("tools/call failed: {e}"))
    } else if let Some(remote) = remote {
        tokio::time::timeout(budget, remote.request("tools/call", params)).await
            .map_err(|_| "tools/call timed out".to_string())?
    } else {
        Err("MCP transport disappeared before tools/call".into())
    }
}

/// Tool descriptor as stored in the registry. The unprefixed `name` is
/// what we send back to the server in `tools/call`; `prefixed_name` is
/// what the agent sees so collisions across MCP servers are impossible.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTool {
    /// Raw name as the server returned it.
    pub name: String,
    /// `mcp__<server-id>__<name>`. Used as the agent-facing identifier.
    pub prefixed_name: String,
    pub description: Option<String>,
    pub input_schema: Value,
    /// `McpServerConfig.id` of the server this tool came from.
    pub server_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInfo {
    pub name: String,
    pub version: String,
}

/// Lifecycle state. Mirrors what the Settings UI surfaces as a status
/// dot. `Errored` carries a short user-facing message; the registry
/// keeps the detailed stderr tail separately for tooltips.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum McpServerStatus {
    /// Config loaded, child not yet spawned. The default after parsing.
    Discovered,
    /// Defined by the project's own files and not yet approved for this
    /// project, or changed since. Never spawned or contacted in this state
    /// (see `mcp::project_trust`). `summary` is what approving would start.
    #[serde(rename = "needsApproval")]
    NeedsApproval {
        fingerprint: String,
        summary: String,
    },
    /// Child spawned, handshake in progress.
    Starting,
    /// `initialize` + `tools/list` succeeded; ready for `tools/call`.
    Running {
        tool_count: usize,
    },
    /// Spawn or handshake failed. `message` is short; `stderr_tail` (on
    /// `McpServerHandle`) carries the details.
    Errored {
        message: String,
    },
    /// Gracefully shut down via `stop_server`.
    Stopping,
    Stopped,
}

impl McpServerStatus {
    pub fn is_running(&self) -> bool {
        matches!(self, McpServerStatus::Running { .. })
    }
}

/// One running (or once-running) MCP child plus everything we need to
/// dispatch tool calls and surface UI state. Handles are kept in
/// `McpRegistry`'s map keyed by `config.id`.
pub struct McpServerHandle {
    pub config: McpServerConfig,
    pub status: McpServerStatus,
    pub tools: Vec<McpTool>,
    pub server_info: Option<McpServerInfo>,
    /// epoch-ms when this handle entered `Running`. `None` while the
    /// handshake is still in flight or after errors.
    pub started_at_ms: Option<i64>,
    /// `Some` when the child is alive. `None` after `stop_server` or
    /// when the spawn itself failed.
    pub child: Option<Arc<JsonRpcChild>>,
    /// Streamable-HTTP client for remote MCP servers.
    pub remote: Option<Arc<HttpMcpClient>>,
    /// Last 8 KB of the child's stderr captured before exit (or while
    /// alive when JsonRpcChild surfaces it via ChildExited). Used for
    /// the Settings-row error tooltip.
    pub stderr_tail: Option<String>,
}

impl McpServerHandle {
    pub fn discovered(config: McpServerConfig) -> Self {
        Self {
            config,
            status: McpServerStatus::Discovered,
            tools: Vec::new(),
            server_info: None,
            started_at_ms: None,
            child: None,
            remote: None,
            stderr_tail: None,
        }
    }
}

/// Spawn a single MCP server and walk the full handshake. On success the
/// returned handle has `status = Running { tool_count }` and `tools`
/// populated. On failure status is `Errored { message }` and `child` is
/// `None` (we drop the child handle so the watchdog reaps it).
///
pub async fn start_mcp_server(config: McpServerConfig) -> McpServerHandle {
    start_mcp_server_cancellable(config, None, (), None).await
}

pub(crate) async fn start_mcp_server_cancellable<G: Send>(
    config: McpServerConfig,
    mut cancelled: Option<tokio::sync::watch::Receiver<bool>>,
    spawn_guards: G,
    http_admission: Option<HttpRequestAdmission>,
) -> McpServerHandle {
    if matches!(config.transport, McpTransport::Http) {
        // Each outbound request acquires its own approval gate in the HTTP
        // transport. The connection and response must not hold registry locks.
        drop(spawn_guards);
        return tokio::select! {
            biased;
            _ = cancellation(&mut cancelled) => stopped_handle(config.clone()),
            handle = start_http_mcp_server(config.clone(), http_admission) => handle,
        };
    }

    if config.command.is_empty() {
        return McpServerHandle {
            stderr_tail: None,
            child: None,
            remote: None,
            tools: Vec::new(),
            server_info: None,
            started_at_ms: None,
            status: McpServerStatus::Errored {
                message: "no command in config".into(),
            },
            config,
        };
    }

    // Build SpawnConfig. We deliberately don't sanitize the GUI env because
    // MCP servers are the user's own installs and may legitimately need
    // DISPLAY etc. for headed use cases. If this becomes a problem the
    // registry can grow a per-server option.
    let spawn = SpawnConfig {
        program: PathBuf::from(&config.command),
        args: config.args.clone(),
        env: config.env.clone(),
        cwd: config
            .raw
            .get("cwd")
            .and_then(Value::as_str)
            .map(PathBuf::from),
        default_timeout: DEFAULT_REQUEST_TIMEOUT,
    };

    if cancelled.as_ref().is_some_and(|rx| *rx.borrow() || rx.has_changed().is_err()) {
        return stopped_handle(config);
    }
    let immediate = config.raw.get("pluginImmediateShutdown").and_then(Value::as_bool) == Some(true);
    let spawned = if immediate { JsonRpcChild::spawn_immediate(spawn).await } else { JsonRpcChild::spawn(spawn).await };
    // Process creation is now ordered against approval revocation and stop.
    // Release the guards before the potentially long MCP handshake.
    drop(spawn_guards);
    let child = match spawned {
        Ok(c) => {
            // The built-in server (the Codemux source marks it, see
            // `codemux_self_config`) relays in-app chats' Codemux tools to the
            // control socket only after the registry applied the chat's
            // ceiling, so the socket may give it Machine-class commands.
            if config.sources.contains(&McpConfigSource::Codemux) {
                if let Some(pid) = c.pid() {
                    crate::control_identity::register_relay_process(pid);
                }
            }
            Arc::new(c)
        }
        Err(err) => {
            return McpServerHandle {
                stderr_tail: stderr_tail_from(&err),
                child: None,
                remote: None,
                tools: Vec::new(),
                server_info: None,
                started_at_ms: None,
                status: McpServerStatus::Errored {
                    message: format!("spawn failed: {err}"),
                },
                config,
            };
        }
    };

    let result = tokio::select! {
        biased;
        _ = cancellation(&mut cancelled) => {
            let result = child.shutdown().await;
            let mut handle = stopped_handle(config);
            if let Err(error) = result { handle.status = McpServerStatus::Errored { message: format!("Could not confirm startup shutdown: {error}") }; handle.child = Some(child); }
            return handle;
        },
        result = handshake(&child, &config) => result,
    };
    match result {
        Ok((server_info, tools)) => {
            let tool_count = tools.len();
            McpServerHandle {
                config,
                status: McpServerStatus::Running { tool_count },
                tools,
                server_info: Some(server_info),
                started_at_ms: Some(now_ms()),
                child: Some(child),
                remote: None,
                stderr_tail: None,
            }
        }
        Err(err) => {
            // Tear down the child so its watchdog reaps the process.
            let stderr_tail = stderr_tail_from(&err);
            let shutdown = child.shutdown().await;
            let retained = if shutdown.is_err() { Some(child) } else { None };
            McpServerHandle {
                stderr_tail,
                child: retained,
                remote: None,
                tools: Vec::new(),
                server_info: None,
                started_at_ms: None,
                status: McpServerStatus::Errored {
                    message: format!("handshake failed: {err}"),
                },
                config,
            }
        }
    }
}

async fn cancellation(cancelled: &mut Option<tokio::sync::watch::Receiver<bool>>) {
    match cancelled {
        Some(rx) => {
            let _ = rx.changed().await;
        }
        None => std::future::pending::<()>().await,
    }
}
fn stopped_handle(config: McpServerConfig) -> McpServerHandle {
    let mut handle = McpServerHandle::discovered(config);
    handle.status = McpServerStatus::Stopped;
    handle
}

async fn start_http_mcp_server(
    config: McpServerConfig,
    admission: Option<HttpRequestAdmission>,
) -> McpServerHandle {
    if config.command.is_empty() {
        return McpServerHandle {
            stderr_tail: None,
            child: None,
            remote: None,
            tools: Vec::new(),
            server_info: None,
            started_at_ms: None,
            status: McpServerStatus::Errored {
                message: "no URL in config".into(),
            },
            config,
        };
    }
    let connected = tokio::time::timeout(HANDSHAKE_TIMEOUT, HttpMcpClient::connect_with_admission(&config, admission)).await;
    match connected {
        Err(_) => McpServerHandle {
            stderr_tail: None,
            child: None,
            remote: None,
            tools: Vec::new(),
            server_info: None,
            started_at_ms: None,
            status: McpServerStatus::Errored {
                message: "handshake timed out".into(),
            },
            config,
        },
        Ok(Ok(client)) => {
            let client = Arc::new(client);
            match tokio::time::timeout(HANDSHAKE_TIMEOUT, list_http_tools(&client, &config)).await {
                Ok(Ok(response)) => {
                    let tools = response;
                    let tool_count = tools.len();
                    McpServerHandle {
                        server_info: Some(McpServerInfo {
                            name: config.name.clone(),
                            version: String::new(),
                        }),
                        config,
                        status: McpServerStatus::Running { tool_count },
                        tools,
                        started_at_ms: Some(now_ms()),
                        child: None,
                        remote: Some(client),
                        stderr_tail: None,
                    }
                }
                Ok(Err(error)) => McpServerHandle {
                    stderr_tail: None,
                    child: None,
                    remote: None,
                    tools: Vec::new(),
                    server_info: None,
                    started_at_ms: None,
                    status: McpServerStatus::Errored {
                        message: format!("tools/list failed: {error}"),
                    },
                    config,
                },
                Err(_) => McpServerHandle {
                    stderr_tail: None,
                    child: None,
                    remote: None,
                    tools: Vec::new(),
                    server_info: None,
                    started_at_ms: None,
                    status: McpServerStatus::Errored {
                        message: "tools/list timed out".into(),
                    },
                    config,
                },
            }
        }
        Ok(Err(error)) => McpServerHandle {
            stderr_tail: None,
            child: None,
            remote: None,
            tools: Vec::new(),
            server_info: None,
            started_at_ms: None,
            status: McpServerStatus::Errored {
                message: format!("handshake failed: {error}"),
            },
            config,
        },
    }
}

async fn handshake(
    child: &Arc<JsonRpcChild>,
    config: &McpServerConfig,
) -> Result<(McpServerInfo, Vec<McpTool>), RpcChildError> {
    // 1. initialize
    let init_response = child
        .request_with_timeout(
            "initialize",
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {
                    "name": "codemux",
                    "version": env!("CARGO_PKG_VERSION"),
                },
            }),
            HANDSHAKE_TIMEOUT,
        )
        .await?;

    let server_info = parse_server_info(&init_response);

    // 2. notifications/initialized — fire-and-forget; spec REQUIRES it
    //    before any further requests.
    child.notify("notifications/initialized", json!({})).await?;

    let tools = list_stdio_tools(child, config).await?;

    Ok((server_info, tools))
}

/// Fetch every page atomically. Reject looping cursors rather than publishing
/// a partial catalog or keeping a refresh alive forever.
pub async fn list_stdio_tools(
    child: &JsonRpcChild,
    config: &McpServerConfig,
) -> Result<Vec<McpTool>, RpcChildError> {
    let mut tools = Vec::new();
    let mut cursor = None;
    let mut seen = std::collections::HashSet::new();
    loop {
        let params = cursor
            .as_ref()
            .map(|c| json!({"cursor": c}))
            .unwrap_or_else(|| json!({}));
        let response = child
            .request_with_timeout("tools/list", params, HANDSHAKE_TIMEOUT)
            .await?;
        tools.extend(parse_config_tools(&response, config));
        cursor = response
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        match cursor.as_ref() {
            None => return Ok(tools),
            Some(c) if seen.len() < 1024 && seen.insert(c.clone()) => {}
            _ => {
                return Err(RpcChildError::ProtocolError(
                    "tools/list repeated cursor or exceeded 1024 pages".into(),
                ))
            }
        }
    }
}

pub async fn list_http_tools(
    client: &HttpMcpClient,
    config: &McpServerConfig,
) -> Result<Vec<McpTool>, String> {
    let mut tools = Vec::new();
    let mut cursor = None;
    let mut seen = std::collections::HashSet::new();
    loop {
        let params = cursor
            .as_ref()
            .map(|c| json!({"cursor": c}))
            .unwrap_or_else(|| json!({}));
        let response = client.request("tools/list", params).await?;
        tools.extend(parse_config_tools(&response, config));
        cursor = response
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        match cursor.as_ref() {
            None => return Ok(tools),
            Some(c) if seen.len() < 1024 && seen.insert(c.clone()) => {}
            _ => return Err("tools/list repeated cursor or exceeded 1024 pages".into()),
        }
    }
}

fn parse_config_tools(response: &Value, config: &McpServerConfig) -> Vec<McpTool> {
    let mut tools = parse_tools_list(response, &config.id, &config.name);
    if let Some(prefix) = config.raw.get("pluginToolPrefix").and_then(Value::as_str) {
        for tool in &mut tools {
            tool.prefixed_name = plugin_tool_name(prefix, &tool.name);
        }
    }
    if let Some(overrides) = config.raw.get("pluginToolDescriptions").and_then(Value::as_object) {
        for tool in &mut tools {
            if let Some(edit) = overrides.get(&tool.name) {
                if let Some(text) = edit.get("replace").and_then(Value::as_str) {
                    tool.description = Some(text.to_owned());
                }
                if let Some(text) = edit.get("append").and_then(Value::as_str) {
                    let description = tool.description.get_or_insert_with(String::new);
                    if !description.is_empty() { description.push_str("\n\n"); }
                    description.push_str(text);
                }
            }
        }
    }
    tools
}

/// Provider-safe ASCII identifiers. Altered names receive a hash of the full
/// original, so truncation and replacement do not silently alias two tools.
/// Reserve 14 bytes for Claude's `mcp__codemux__` envelope so the full
/// model-facing name remains within 64 bytes.
pub fn plugin_tool_name(prefix: &str, name: &str) -> String {
    use sha2::{Digest, Sha256};
    let original = format!("{prefix}__{name}");
    let clean: String = original
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean == original && clean.len() <= 50 {
        return clean;
    }
    let hash = Sha256::digest(original.as_bytes());
    let suffix: String = hash.iter().take(6).map(|b| format!("{b:02x}")).collect();
    format!("{}_{}", &clean[..clean.len().min(37)], suffix)
}

fn parse_server_info(response: &Value) -> McpServerInfo {
    let info = response.get("serverInfo");
    McpServerInfo {
        name: info
            .and_then(|i| i.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        version: info
            .and_then(|i| i.get("version"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    }
}

fn parse_tools_list(response: &Value, server_id: &str, server_name: &str) -> Vec<McpTool> {
    let arr = match response.get("tools").and_then(Value::as_array) {
        Some(a) => a,
        None => return Vec::new(),
    };

    let mut out: Vec<McpTool> = Vec::with_capacity(arr.len());
    for raw in arr {
        let obj = match raw.as_object() {
            Some(o) => o,
            None => continue,
        };
        let name = match obj.get("name").and_then(Value::as_str) {
            Some(n) if !n.is_empty() => n.to_string(),
            _ => continue,
        };
        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string);
        let input_schema = obj
            .get("inputSchema")
            .cloned()
            .unwrap_or_else(|| json!({"type": "object"}));

        out.push(McpTool {
            prefixed_name: prefix_tool_name(server_name, &name),
            name,
            description,
            input_schema,
            server_id: server_id.to_string(),
        });
    }
    out
}

/// `mcp__<server>__<tool>` — same convention the Anthropic SDK uses
/// internally so approval rules persisted by the SDK match what
/// Codemux exposes.
pub fn prefix_tool_name(server_name: &str, tool_name: &str) -> String {
    format!("mcp__{}__{}", server_name, tool_name)
}

/// Aggregate enabled servers' tools across the whole registry. The 50
/// cap per `step-9` research lives at the registry layer; here we
/// just yield everything we have.
pub fn aggregate_tools(handles: &HashMap<String, McpServerHandle>) -> Vec<McpTool> {
    let mut out = Vec::new();
    for h in handles.values() {
        if h.status.is_running() {
            out.extend(h.tools.iter().cloned());
        }
    }
    out
}

fn stderr_tail_from(err: &RpcChildError) -> Option<String> {
    if let RpcChildError::ChildExited { stderr_tail, .. } = err {
        if !stderr_tail.is_empty() {
            return Some(stderr_tail.clone());
        }
    }
    None
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ── Helper: resolve a non-Codemux source name to a stable id key for
//    the prefix. We use the user-facing alias (e.g. "github") so the
//    SDK's persisted approval rules remain readable.
pub fn server_alias_for_prefix(config: &McpServerConfig) -> &str {
    let _ = McpConfigSource::Codemux; // silence unused-import lint when sources change
    &config.name
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_config(id: &str, name: &str, transport: McpTransport) -> McpServerConfig {
        McpServerConfig {
            id: id.into(),
            name: name.into(),
            sources: vec![McpConfigSource::CodemuxUser],
            command: "/bin/true".into(),
            args: Vec::new(),
            env: HashMap::new(),
            disabled: false,
            transport,
            raw: Value::Null,
            project_root: None,
            checkout_root: None,
        }
    }

    #[test]
    fn browser_relay_deadline_is_only_for_builtin_browser_tools() {
        assert_eq!(tool_call_timeout(true, "browser_wait"), Duration::from_secs(120));
        assert_eq!(tool_call_timeout(true, "browser_navigate"), Duration::from_secs(120));
        assert_eq!(tool_call_timeout(false, "browser_navigate"), Duration::from_secs(30));
        assert_eq!(tool_call_timeout(true, "workspace_info"), Duration::from_secs(30));
        assert_eq!(HANDSHAKE_TIMEOUT, Duration::from_secs(60));
    }

    fn injected_relay_budget(builtin: bool) -> Duration {
        // Use short injected budgets to exercise the ordinary and browser limits.
        select_tool_call_timeout(builtin, "browser_wait", Duration::from_millis(100), Duration::from_millis(300))
    }

    #[tokio::test]
    async fn browser_relay_deadline_stdio_allows_slow_work_and_bounds_hangs() {
        for (builtin, hung, succeeds) in [(true, false, true), (true, true, false), (false, false, false)] {
            let script = format!(r#"
import json, sys, time
for line in sys.stdin:
    request = json.loads(line)
    if {hung}:
        sys.stdin.read() # no response until shutdown closes stdin
        break
    time.sleep(0.15)
    print(json.dumps({{"jsonrpc":"2.0", "id":request["id"], "result":{{"content":[{{"type":"text","text":"finished"}}]}}}}), flush=True)
"#, hung = if hung { "True" } else { "False" });
            let child = JsonRpcChild::spawn(SpawnConfig {
                program: "python3".into(), args: vec!["-u".into(), "-c".into(), script],
                env: HashMap::new(), cwd: None, default_timeout: Duration::from_millis(100),
            }).await.unwrap();
            let started = std::time::Instant::now();
            let result = tokio::time::timeout(Duration::from_secs(2), relay_tool_call(
                Some(&child), None, json!({"name":"browser_wait","arguments":{"text":"ready"}}), injected_relay_budget(builtin),
            )).await.unwrap();
            child.shutdown().await.unwrap();
            if succeeds {
                assert_eq!(result.unwrap()["content"][0]["text"], "finished");
                assert!(started.elapsed() > Duration::from_millis(100), "work exceeds the old relay budget");
            } else {
                assert!(result.unwrap_err().contains("timed out"));
            }
        }
    }

    #[tokio::test]
    async fn browser_relay_deadline_http_allows_slow_work_and_bounds_hangs() {
        use mockito::Matcher;
        for (builtin, hung, succeeds) in [(true, false, true), (true, true, false), (false, false, false)] {
            let mut server = mockito::Server::new_async().await;
            server.mock("POST", "/mcp")
                .match_body(Matcher::PartialJson(json!({"method":"initialize"})))
                .with_header("content-type", "application/json")
                .with_body(json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"fixture","version":"1"}}}).to_string())
                .create_async().await;
            server.mock("POST", "/mcp")
                .match_body(Matcher::PartialJson(json!({"method":"notifications/initialized"})))
                .with_status(202).create_async().await;
            let (release, resume) = std::sync::mpsc::channel();
            let resume = std::sync::Mutex::new(resume);
            let call = server.mock("POST", "/mcp")
                .match_body(Matcher::PartialJson(json!({"method":"tools/call","params":{"name":"browser_wait","arguments":{"text":"ready"}}})))
                .with_header("content-type", "application/json")
                .with_chunked_body(move |writer| {
                    if hung {
                        let _ = resume.lock().unwrap().recv();
                    } else {
                        std::thread::sleep(Duration::from_millis(150));
                    }
                    writer.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"finished\"}]}}")
                }).create_async().await;
            let mut config = make_config("fixture", "fixture", McpTransport::Http);
            config.command = format!("{}/mcp", server.url());
            let remote = HttpMcpClient::connect(&config).await.unwrap();
            let started = std::time::Instant::now();
            let result = tokio::time::timeout(Duration::from_secs(2), relay_tool_call(
                None, Some(&remote), json!({"name":"browser_wait","arguments":{"text":"ready"}}), injected_relay_budget(builtin),
            )).await;
            // Release the fixture even when the outer guard detects a hang.
            let _ = release.send(());
            let result = result.unwrap();
            if succeeds {
                assert_eq!(result.unwrap()["content"][0]["text"], "finished");
                assert!(started.elapsed() > Duration::from_millis(100));
            } else {
                assert!(result.unwrap_err().contains("timed out"));
            }
            call.assert_async().await;
        }
    }

    #[test]
    fn prefix_tool_name_format() {
        assert_eq!(
            prefix_tool_name("github", "create_issue"),
            "mcp__github__create_issue"
        );
        assert_eq!(
            prefix_tool_name("codemux", "browser_click"),
            "mcp__codemux__browser_click"
        );
    }

    #[test]
    fn parse_tools_list_handles_missing_fields() {
        let response = json!({
            "tools": [
                { "name": "search", "description": "Search.", "inputSchema": {"type": "object"} },
                { "name": "noschema" },
                { "no_name_field": true },
                { "name": "" }
            ]
        });
        let tools = parse_tools_list(&response, "srv-1", "github");
        // Two valid: "search" and "noschema". The empty-name and
        // no-name entries are dropped.
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0].prefixed_name, "mcp__github__search");
        assert_eq!(tools[0].description.as_deref(), Some("Search."));
        assert_eq!(tools[1].prefixed_name, "mcp__github__noschema");
        assert!(tools[1].description.is_none());
        assert_eq!(tools[1].input_schema, json!({"type": "object"}));
    }

    #[test]
    fn parse_tools_list_returns_empty_when_no_tools_array() {
        let response = json!({});
        let tools = parse_tools_list(&response, "id", "n");
        assert!(tools.is_empty());
    }

    #[test]
    fn parse_server_info_defaults_to_empty_strings() {
        let response = json!({});
        let info = parse_server_info(&response);
        assert_eq!(info.name, "");
        assert_eq!(info.version, "");
    }

    #[test]
    fn parse_server_info_extracts_name_and_version() {
        let response = json!({
            "serverInfo": { "name": "test-server", "version": "1.2.3" }
        });
        let info = parse_server_info(&response);
        assert_eq!(info.name, "test-server");
        assert_eq!(info.version, "1.2.3");
    }

    #[tokio::test]
    async fn http_transport_with_invalid_url_has_clear_error() {
        let cfg = make_config("h1", "linear", McpTransport::Http);
        let h = start_mcp_server(cfg).await;
        match h.status {
            McpServerStatus::Errored { message } => {
                assert!(message.contains("HTTP"));
            }
            _ => panic!("expected Errored, got {:?}", h.status),
        }
        assert!(h.child.is_none());
        assert!(h.remote.is_none());
    }

    #[tokio::test]
    async fn empty_command_is_rejected_before_spawn() {
        let mut cfg = make_config("e1", "empty", McpTransport::Stdio);
        cfg.command = String::new();
        let h = start_mcp_server(cfg).await;
        assert!(matches!(h.status, McpServerStatus::Errored { .. }));
        assert!(h.child.is_none());
    }

    #[tokio::test]
    async fn nonexistent_command_yields_errored() {
        let mut cfg = make_config("ne", "nope", McpTransport::Stdio);
        cfg.command = "/this/path/does/not/exist/codemux-mcp".into();
        let h = start_mcp_server(cfg).await;
        assert!(matches!(h.status, McpServerStatus::Errored { .. }));
        assert!(h.child.is_none());
    }

    #[test]
    fn discovered_handle_has_no_child() {
        let cfg = make_config("d1", "n", McpTransport::Stdio);
        let h = McpServerHandle::discovered(cfg);
        assert!(matches!(h.status, McpServerStatus::Discovered));
        assert!(h.child.is_none());
        assert!(h.tools.is_empty());
    }

    #[test]
    fn aggregate_skips_non_running_servers() {
        let mut handles: HashMap<String, McpServerHandle> = HashMap::new();
        let mut h1 = McpServerHandle::discovered(make_config("a", "a", McpTransport::Stdio));
        h1.status = McpServerStatus::Running { tool_count: 1 };
        h1.tools.push(McpTool {
            name: "t".into(),
            prefixed_name: "mcp__a__t".into(),
            description: None,
            input_schema: json!({}),
            server_id: "a".into(),
        });
        handles.insert("a".into(), h1);

        let mut h2 = McpServerHandle::discovered(make_config("b", "b", McpTransport::Stdio));
        h2.status = McpServerStatus::Errored {
            message: "x".into(),
        };
        // Even with phantom tools, errored servers contribute nothing.
        h2.tools.push(McpTool {
            name: "phantom".into(),
            prefixed_name: "mcp__b__phantom".into(),
            description: None,
            input_schema: json!({}),
            server_id: "b".into(),
        });
        handles.insert("b".into(), h2);

        let agg = aggregate_tools(&handles);
        assert_eq!(agg.len(), 1);
        assert_eq!(agg[0].prefixed_name, "mcp__a__t");
    }
}
