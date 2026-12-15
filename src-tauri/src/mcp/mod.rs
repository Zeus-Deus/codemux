pub mod bridge;
pub mod codemux_self;
pub mod gateway;
pub mod http_client;
pub mod parser;
pub mod paths;
pub mod project_trust;
pub mod protocol;
pub mod registry;
pub mod runtime;
pub(crate) mod thread_gateway;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const WORKSPACE_META_KEY: &str = "codemux/workspace_id";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpConfigSource {
    Codemux,
    Plugin,
    CodemuxUser,
    CodemuxProject,
    ClaudeUser,
    ClaudeLocal,
    ClaudeProject,
    CursorUser,
    CursorProject,
    CodexUser,
    OpenCodeUser,
    OpenCodeProject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    Stdio,
    Http,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub sources: Vec<McpConfigSource>,
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub disabled: bool,
    pub transport: McpTransport,
    pub raw: serde_json::Value,
    #[serde(skip)]
    pub project_root: Option<std::path::PathBuf>,
    #[serde(skip)]
    pub checkout_root: Option<std::path::PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpProjectScope {
    pub checkout: std::path::PathBuf,
    pub approval_root: std::path::PathBuf,
}

impl McpProjectScope {
    pub fn new(path: &std::path::Path) -> Self {
        let checkout = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let approval_root = project_trust::approval_root(&checkout);
        Self { checkout, approval_root }
    }
}

pub fn is_project_source(source: McpConfigSource) -> bool {
    matches!(
        source,
        McpConfigSource::CodemuxProject
            | McpConfigSource::ClaudeProject
            | McpConfigSource::CursorProject
            | McpConfigSource::OpenCodeProject
    )
}

impl McpServerConfig {
    pub(crate) fn is_codemux_entry(&self, own: &std::path::Path) -> bool {
        let args: Vec<&str> = self.args.iter().map(String::as_str).collect();
        self.name == "codemux"
            || (self.transport == McpTransport::Stdio && crate::mcp_server::runs_codemux_mcp(&self.command, &args, own))
    }

    pub fn redacted(mut self) -> Self {
        if !self.args.is_empty() {
            self.args = vec!["…".into()];
        }
        let redact_url = |value: &str| -> String {
            let Ok(mut url) = url::Url::parse(value) else {
                return "[redacted URL]".into();
            };
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        };
        if self.transport == McpTransport::Http {
            self.command = redact_url(&self.command);
        }
        for value in self.env.values_mut() {
            *value = "[redacted]".into();
        }
        if let Some(raw) = self.raw.as_object_mut() {
            raw.remove("pluginRegistrationToken");
            raw.remove("runtimeGeneration");
            if raw
                .get("args")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|args| !args.is_empty())
            {
                raw.insert("args".into(), serde_json::json!(["…"]));
            }
            for key in ["url", "serverUrl"] {
                if let Some(value) = raw.get_mut(key) {
                    if let Some(url) = value.as_str() {
                        *value = serde_json::json!(redact_url(url));
                    }
                }
            }
            if self.transport == McpTransport::Http && raw.contains_key("command") {
                raw.insert("command".into(), serde_json::json!(self.command));
            }
            for key in ["env", "headers", "http_headers"] {
                if let Some(serde_json::Value::Object(values)) = raw.get_mut(key) {
                    for value in values.values_mut() {
                        *value = serde_json::json!("[redacted]");
                    }
                }
            }
            for key in ["bearer_token", "bearerToken"] {
                if let Some(value) = raw.get_mut(key) {
                    *value = serde_json::json!("[redacted]");
                }
            }
        }
        self
    }

    pub fn primary_source(&self) -> McpConfigSource {
        self.sources.first().copied().unwrap_or(McpConfigSource::Codemux)
    }
}

pub fn mcp_server_id(config_path: &str, server_name: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(config_path.as_bytes());
    hasher.update(b"|");
    hasher.update(server_name.as_bytes());
    let digest = hasher.finalize();
    digest.iter().take(8).map(|b| format!("{:02x}", b)).collect()
}

/// Lower number = more canonical. Used both for sort-before-dedupe and for
/// the Settings UI's group ordering. Keep in sync with the TS-side
/// `SOURCE_ORDER` constant in `mcp-section.tsx`.
pub fn source_rank(s: McpConfigSource) -> u8 {
    match s {
        McpConfigSource::Codemux => 0,
        McpConfigSource::Plugin => 11,
        McpConfigSource::CodemuxUser => 1,
        McpConfigSource::CodemuxProject => 2,
        McpConfigSource::ClaudeUser => 3,
        McpConfigSource::ClaudeLocal => 4,
        McpConfigSource::ClaudeProject => 5,
        McpConfigSource::CursorUser => 6,
        McpConfigSource::CursorProject => 7,
        McpConfigSource::CodexUser => 8,
        McpConfigSource::OpenCodeUser => 9,
        McpConfigSource::OpenCodeProject => 10,
    }
}

pub fn dedupe_servers(servers: Vec<McpServerConfig>) -> Vec<McpServerConfig> {
    use std::collections::HashMap as Map;

    type Key = (
        String,
        String,
        Vec<String>,
        Vec<(String, String)>,
        u8,
        Vec<(String, String)>,
        Option<String>,
    );
    let mut by_key: Map<Key, usize> = Map::new();
    let mut out: Vec<McpServerConfig> = Vec::with_capacity(servers.len());

    for srv in servers {
        let primary = srv.primary_source();
        if primary == McpConfigSource::Codemux {
            out.push(srv);
            continue;
        }

        let mut env_pairs: Vec<(String, String)> = srv
            .env
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        env_pairs.sort();
        let mut http_headers = Vec::new();
        for field in ["headers", "http_headers", "env_http_headers"] {
            if let Some(values) = srv.raw.get(field).and_then(serde_json::Value::as_object) {
                for (name, value) in values {
                    http_headers.push((
                        name.to_ascii_lowercase(),
                        value.as_str().unwrap_or_default().to_string(),
                    ));
                }
            }
        }
        if let Some(env_name) = srv
            .raw
            .get("bearer_token_env_var")
            .and_then(serde_json::Value::as_str)
        {
            http_headers.push(("authorization".into(), format!("env:{env_name}")));
        }
        http_headers.sort();
        let transport = match srv.transport {
            McpTransport::Stdio => 0,
            McpTransport::Http => 1,
        };
        let key: Key = (
            srv.name.clone(),
            srv.command.clone(),
            srv.args.clone(),
            env_pairs,
            transport,
            http_headers,
            srv.raw.get("cwd").and_then(serde_json::Value::as_str).map(str::to_string),
        );

        if let Some(&idx) = by_key.get(&key) {
            let global_user_owned = |sources: &[McpConfigSource]| {
                sources.iter().any(|source| {
                    !is_project_source(*source) && *source != McpConfigSource::ClaudeLocal
                })
            };
            let user_owned = |sources: &[McpConfigSource]| {
                sources.iter().any(|source| !is_project_source(*source))
            };
            let mut srv = srv;
            if (global_user_owned(&srv.sources) && !global_user_owned(&out[idx].sources))
                || (user_owned(&srv.sources) && !user_owned(&out[idx].sources))
            {
                std::mem::swap(&mut out[idx], &mut srv);
            }
            for s in &srv.sources {
                if !out[idx].sources.contains(s) {
                    out[idx].sources.push(*s);
                }
            }
        } else {
            let new_idx = out.len();
            by_key.insert(key, new_idx);
            out.push(srv);
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make(name: &str, source: McpConfigSource, command: &str, args: &[&str]) -> McpServerConfig {
        McpServerConfig {
            id: mcp_server_id(&format!("/test/{:?}", source), name),
            name: name.into(),
            sources: vec![source],
            command: command.into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            env: HashMap::new(),
            disabled: false,
            transport: McpTransport::Stdio,
            raw: serde_json::Value::Null,
            project_root: None,
            checkout_root: None,
        }
    }

    #[test]
    fn id_is_stable_and_deterministic() {
        let a = mcp_server_id("/home/u/.codemux/mcp.json", "github");
        let b = mcp_server_id("/home/u/.codemux/mcp.json", "github");
        assert_eq!(a, b);
        assert_eq!(a.len(), 16);
    }

    #[test]
    fn id_differs_per_path_or_name() {
        let a = mcp_server_id("/a", "x");
        let b = mcp_server_id("/b", "x");
        let c = mcp_server_id("/a", "y");
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_ne!(b, c);
    }

    #[test]
    fn source_serializes_camel_case() {
        let v = serde_json::to_value(McpConfigSource::ClaudeUser).unwrap();
        assert_eq!(v, serde_json::Value::String("claudeUser".into()));
        let v = serde_json::to_value(McpConfigSource::ClaudeLocal).unwrap();
        assert_eq!(v, serde_json::Value::String("claudeLocal".into()));
    }

    #[test]
    fn transport_serializes_lowercase() {
        let v = serde_json::to_value(McpTransport::Stdio).unwrap();
        assert_eq!(v, serde_json::Value::String("stdio".into()));
    }

    #[test]
    fn server_serializes_camel_case_keys_with_sources_vec() {
        let cfg = make("github", McpConfigSource::CodemuxUser, "npx", &["-y", "@scope/srv"]);
        let json = serde_json::to_value(&cfg).unwrap();
        assert!(json.get("sources").is_some());
        assert!(json.get("source").is_none(), "old single-source field must not leak");
        assert_eq!(json["sources"][0], serde_json::Value::String("codemuxUser".into()));
    }

    #[test]
    fn dedupe_merges_identical_configs() {
        let a = make("omarchy-kb", McpConfigSource::ClaudeUser, "docker", &["exec", "-i", "x"]);
        let b = make("omarchy-kb", McpConfigSource::CursorUser, "docker", &["exec", "-i", "x"]);
        let result = dedupe_servers(vec![a, b]);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].sources.len(), 2);
        assert_eq!(result[0].sources[0], McpConfigSource::ClaudeUser);
        assert_eq!(result[0].sources[1], McpConfigSource::CursorUser);
    }

    #[test]
    fn identical_claude_local_entry_does_not_shadow_a_global_user_server() {
        let mut local = make("shared", McpConfigSource::ClaudeLocal, "server", &[]);
        local.project_root = Some("/checkout-a".into());
        local.checkout_root = Some("/checkout-a".into());
        let global = make("shared", McpConfigSource::CursorUser, "server", &[]);
        let merged = dedupe_servers(vec![local, global.clone()]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].id, global.id);
        assert_eq!(merged[0].sources, vec![McpConfigSource::CursorUser, McpConfigSource::ClaudeLocal]);
        assert_eq!(merged[0].checkout_root, None);
    }

    #[test]
    fn dedupe_keeps_distinct_configs_separate() {
        let a = make("omarchy-kb", McpConfigSource::ClaudeUser, "docker", &["exec", "-i", "v1"]);
        let b = make("omarchy-kb", McpConfigSource::CursorUser, "docker", &["exec", "-i", "v2"]);
        let result = dedupe_servers(vec![a, b]);
        assert_eq!(result.len(), 2, "different args must not collapse");
    }

    #[test]
    fn dedupe_respects_env_differences() {
        let mut a = make("server", McpConfigSource::ClaudeUser, "x", &[]);
        a.env.insert("KEY".into(), "v1".into());
        let mut b = make("server", McpConfigSource::CursorUser, "x", &[]);
        b.env.insert("KEY".into(), "v2".into());
        let result = dedupe_servers(vec![a, b]);
        assert_eq!(result.len(), 2, "different env values are different configs");
    }

    #[test]
    fn dedupe_merges_when_env_matches_exactly() {
        let mut a = make("server", McpConfigSource::ClaudeUser, "x", &[]);
        a.env.insert("KEY".into(), "v".into());
        let mut b = make("server", McpConfigSource::CursorUser, "x", &[]);
        b.env.insert("KEY".into(), "v".into());
        let result = dedupe_servers(vec![a, b]);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].sources.len(), 2);
    }

    #[test]
    fn codemux_source_never_dedupes() {
        let cdmx = make("codemux", McpConfigSource::Codemux, "/usr/bin/codemux", &["mcp"]);
        let proj = make("codemux", McpConfigSource::ClaudeProject, "/usr/bin/codemux", &["mcp"]);
        let result = dedupe_servers(vec![cdmx, proj]);
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].sources, vec![McpConfigSource::Codemux]);
        assert_eq!(result[1].sources, vec![McpConfigSource::ClaudeProject]);
    }

    #[test]
    fn dedupe_preserves_canonical_order() {
        let claude = make("k", McpConfigSource::ClaudeUser, "x", &[]);
        let cursor = make("k", McpConfigSource::CursorUser, "x", &[]);
        let mut input = vec![cursor, claude];
        input.sort_by_key(|s| source_rank(s.primary_source()));
        let result = dedupe_servers(input);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].primary_source(), McpConfigSource::ClaudeUser);
    }

    #[test]
    fn primary_source_returns_first() {
        let mut srv = make("x", McpConfigSource::ClaudeUser, "y", &[]);
        srv.sources.push(McpConfigSource::CursorUser);
        assert_eq!(srv.primary_source(), McpConfigSource::ClaudeUser);
    }
}
